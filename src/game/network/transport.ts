import { Packet, PacketKind, type Peer } from "growtopia.wasm";
import type { ServerWebSocket } from "bun";
import type { PACKET_TYPE } from "../../constants";

/** Supported transport backends for connected game peers. */
export type TransportKind = "enet" | "ws" | "mock";

/** Outgoing payload accepted by `TransportPeer.send()`. */
export type OutgoingPayload = Uint8Array | Buffer | Packet;

/**
 * Transport-agnostic connection contract implemented by both ENet and WebSocket peers.
 * Game handlers, `Player`, `VariantHandler`, and `ActionsHandler` target this interface
 * so ENet and browser clients share the exact same packet logic.
 */
export interface TransportPeer {
  /** Monotonic numeric peer identifier scoped to its server/gateway instance. */
  readonly id: number;
  /** Underlying transport kind. */
  readonly transport: TransportKind;
  /** Best-effort remote IP address. */
  readonly ip?: string;
  /** Round-trip time in milliseconds, when available. */
  rtt?: number;
  /** Timestamp (ms) of the last received keepalive pong or packet. */
  lastPongAt?: number;
  /** Sends a binary game packet to the peer. */
  send(payload: OutgoingPayload, channel?: number, reliable?: boolean): void;
  /** Requests a graceful disconnect. */
  disconnect(data?: number): void;
  /** Forces an immediate disconnect without waiting for queued frames. */
  disconnectNow(data?: number): void;
  /** Disconnects once queued outgoing packets have flushed. */
  disconnectLater(data?: number): void;
}

/** Per-socket metadata attached to Bun `ServerWebSocket` instances. */
export interface WsSocketData {
  peerId: number;
  ip: string;
  connectedAt: number;
  origin?: string;
  /** `"raw"` for `/ws` Growtopia binary framing, `"enet"` for `/enet` ReGrowtopia 1.50 ENet-over-WS. */
  mode?: "raw" | "enet";
  /** Persistent browser device identifier passed via `/enet?cid=...`. */
  clientDeviceId?: string;
}

/** Type guard distinguishing a `TransportPeer` from a raw `growtopia.wasm` `Peer`. */
export function isTransportPeer(peer: TransportPeer | Peer): peer is TransportPeer {
  return "transport" in peer && typeof peer.transport === "string";
}

/** Normalizes any `OutgoingPayload` into a raw `Uint8Array` view or buffer. */
export function payloadToBytes(payload: OutgoingPayload): Uint8Array {
  if (payload instanceof Uint8Array) return payload;
  return payload.data();
}

/**
 * Encodes a Growtopia text packet (`[u32LE type][UTF-8 lines separated by '\n'][0x00]`)
 * without requiring WebAssembly `TextPacket` allocation.
 */
export function encodeTextPacket(type: PACKET_TYPE, ...lines: string[]): Buffer {
  const text = lines.join("\n");
  const textBytes = Buffer.from(text, "utf8");
  const out = Buffer.allocUnsafe(4 + textBytes.length + 1);
  out.writeUInt32LE(type >>> 0, 0);
  textBytes.copy(out, 4);
  out[4 + textBytes.length] = 0;
  return out;
}

/** Wraps a `growtopia.wasm` ENet `Peer` behind `TransportPeer`. */
export class ENetPeerAdapter implements TransportPeer {
  public readonly transport: TransportKind = "enet";
  public lastPongAt: number = Date.now();

  constructor(private readonly raw: Peer) {}

  public get id(): number {
    return this.raw.id;
  }

  public get ip(): string {
    try {
      return this.raw.ip;
    } catch {
      return "";
    }
  }

  public get rtt(): number {
    try {
      return this.raw.rtt;
    } catch {
      return 0;
    }
  }

  public send(payload: OutgoingPayload, channel = 0, reliable = true): void {
    const packet =
      payload instanceof Uint8Array
        ? new Packet(payload, reliable ? PacketKind.Reliable : PacketKind.Unreliable)
        : payload;
    this.raw.send(packet, channel);
  }

  public disconnect(data?: number): void {
    this.raw.disconnect(data);
  }

  public disconnectNow(data?: number): void {
    this.raw.disconnectNow(data);
  }

  public disconnectLater(data?: number): void {
    this.raw.disconnectLater(data);
  }
}

/** Ensures a peer value implements `TransportPeer`, wrapping raw ENet peers automatically. */
export function ensureTransportPeer(peer: TransportPeer | Peer): TransportPeer {
  return isTransportPeer(peer) ? peer : new ENetPeerAdapter(peer);
}

/** Delay used by `WebSocketPeerAdapter.disconnectLater()` to allow queued frames to flush. */
const WS_DISCONNECT_LATER_MS = 80;

/** Wraps a Bun `ServerWebSocket` behind `TransportPeer` using raw binary frames. */
export class WebSocketPeerAdapter implements TransportPeer {
  public readonly id: number;
  public readonly transport: TransportKind = "ws";
  public readonly ip: string;
  public rtt = 0;
  public lastPongAt: number = Date.now();
  private closing = false;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly ws: ServerWebSocket<WsSocketData>,
    private readonly maxBufferedBytes: number,
  ) {
    this.id = ws.data.peerId;
    this.ip = ws.data.ip;
  }

  /** Whether the underlying socket is still open and not scheduled to close. */
  public get isOpen(): boolean {
    return !this.closing && this.ws.readyState === WebSocket.OPEN;
  }

  public send(payload: OutgoingPayload): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;

    const bytes = payloadToBytes(payload);
    if (this.ws.getBufferedAmount() + bytes.byteLength > this.maxBufferedBytes) {
      this.closing = true;
      this.clearDisconnectTimer();
      try {
        this.ws.close(1013, "slow connection");
      } catch {
        // socket already gone
      }
      return;
    }

    try {
      this.ws.sendBinary(bytes);
    } catch {
      // socket already gone
    }
  }

  public disconnect(data?: number): void {
    if (this.closing) return;
    this.closing = true;
    this.clearDisconnectTimer();
    try {
      if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
        this.ws.close(1000, data !== undefined ? `disconnect:${data}` : "disconnect");
      }
    } catch {
      // ignore close errors on already-closed sockets
    }
  }

  public disconnectNow(): void {
    this.closing = true;
    this.clearDisconnectTimer();
    try {
      this.ws.terminate();
    } catch {
      // ignore terminate errors
    }
  }

  public disconnectLater(data?: number): void {
    if (this.closing || this.disconnectTimer) return;
    this.closing = true;
    this.disconnectTimer = setTimeout(() => {
      this.disconnectTimer = null;
      try {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.ws.close(1000, data !== undefined ? `disconnect:${data}` : "disconnect");
        }
      } catch {
        // ignore close errors
      }
    }, WS_DISCONNECT_LATER_MS);
  }

  /** Clears any pending deferred close timer when the socket closes early. */
  public dispose(): void {
    this.closing = true;
    this.clearDisconnectTimer();
  }

  private clearDisconnectTimer(): void {
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
  }
}
