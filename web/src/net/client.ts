import { PACKET_TYPE, TANK_PACKET_TYPE } from "../protocol/constants";
import {
  decodeIncomingPacket,
  encodeTankPacket,
  encodeTextPacket,
  type IncomingPacket,
  type TankPacket,
} from "../protocol/packets";

export type ConnectionStatus = "disconnected" | "connecting" | "authenticating" | "connected" | "reconnecting";

export interface WebSocketClientHooks {
  onStatus: (status: ConnectionStatus, detail?: string) => void;
  onPacket: (packet: IncomingPacket) => void;
  onRtt: (rttMs: number) => void;
  onAuthFailed: (reason: string) => void;
}

/**
 * Direct binary WebSocket client speaking Growtopia's exact wire packets with
 * automatic `SERVER_HELLO` -> `action|web_auth` handshake, binary `PING_REQUEST`
 * RTT measurements, and exponential-backoff auto-reconnect.
 */
export class GrowWebSocketClient {
  private ws: WebSocket | null = null;
  private status: ConnectionStatus = "disconnected";
  private manualClose = false;
  private reconnectAttempts = 0;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private sessionToken = "";
  private wsPath = "/ws";
  private protocol = 216;
  private lastPingStamp = 0;
  private authenticated = false;

  constructor(private readonly hooks: WebSocketClientHooks) {}

  public isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  public markAuthenticated(): void {
    this.authenticated = true;
    this.reconnectAttempts = 0;
    this.setStatus("connected");
  }

  public connect(sessionToken: string, wsPath = "/ws", protocol = 216): void {
    this.sessionToken = sessionToken;
    this.wsPath = wsPath;
    this.protocol = protocol;
    this.manualClose = false;
    this.reconnectAttempts = 0;
    this.clearTimers();
    this.openSocket();
  }

  public disconnect(): void {
    this.manualClose = true;
    this.authenticated = false;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.close(1000, "client logout");
      } catch {
        // ignore close errors
      }
      this.ws = null;
    }
    this.setStatus("disconnected");
  }

  public sendRaw(bytes: Uint8Array): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(bytes);
      return true;
    } catch {
      return false;
    }
  }

  public sendText(packetType: number, ...lines: string[]): boolean {
    return this.sendRaw(encodeTextPacket(packetType, ...lines));
  }

  public sendAction(...lines: string[]): boolean {
    return this.sendText(PACKET_TYPE.GAME_MESSAGE, ...lines);
  }

  public sendTank(partial: Partial<TankPacket> & { type: number }): boolean {
    return this.sendRaw(encodeTankPacket(partial));
  }

  private buildWsUrl(): string {
    const scheme = window.location.protocol === "https:" ? "wss:" : "ws:";
    const path = this.wsPath.startsWith("/") ? this.wsPath : `/${this.wsPath}`;
    return `${scheme}//${window.location.host}${path}`;
  }

  private setStatus(status: ConnectionStatus, detail?: string): void {
    this.status = status;
    this.hooks.onStatus(status, detail);
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private openSocket(): void {
    this.authenticated = false;
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }

    this.setStatus(this.reconnectAttempts > 0 ? "reconnecting" : "connecting");
    const ws = new WebSocket(this.buildWsUrl(), "binary");
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.addEventListener("open", () => {
      if (this.ws !== ws) return;
      this.setStatus("authenticating");
      this.startPingLoop();
    });

    ws.addEventListener("message", (event) => {
      if (this.ws !== ws) return;
      if (typeof event.data === "string") {
        // Ignore lightweight JSON pong keepalives.
        return;
      }
      if (!(event.data instanceof ArrayBuffer)) return;

      const packet = decodeIncomingPacket(new Uint8Array(event.data));
      if (packet.kind === "hello") {
        this.sendText(
          PACKET_TYPE.GENERIC_TEXT,
          "action|web_auth",
          `token|${this.sessionToken}`,
          `protocol|${this.protocol}`,
          "platformID|9",
        );
        return;
      }

      if (packet.kind === "tank" && packet.tank.type === TANK_PACKET_TYPE.PING_REQUEST) {
        this.sendTank({
          type: TANK_PACKET_TYPE.PING_REPLY,
          itemID: packet.tank.itemID,
          targetNetID: packet.tank.itemID,
          posX: 64,
          posY: 64,
        });
        return;
      }

      if (packet.kind === "tank" && packet.tank.type === TANK_PACKET_TYPE.PING_REPLY) {
        if (this.lastPingStamp > 0 && packet.tank.itemID === this.lastPingStamp) {
          const nowStamp = Math.trunc(performance.now()) & 0x7fffffff;
          const rtt = Math.max(0, nowStamp - this.lastPingStamp);
          if (rtt < 30_000) {
            this.hooks.onRtt(rtt);
          }
        }
        return;
      }

      this.hooks.onPacket(packet);
    });

    ws.addEventListener("close", (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.pingTimer !== null) {
        window.clearInterval(this.pingTimer);
        this.pingTimer = null;
      }

      if (this.manualClose) {
        this.setStatus("disconnected");
        return;
      }

      if (event.code === 4001 || (!this.authenticated && event.code === 1008)) {
        this.setStatus("disconnected", event.reason || "Session rejected");
        this.hooks.onAuthFailed(event.reason || "Session expired or rejected. Please log in again.");
        return;
      }

      this.scheduleReconnect(event.code, event.reason);
    });

    ws.addEventListener("error", () => {
      // Browser fires `close` right after `error`; reconnect runs there.
    });
  }

  private startPingLoop(): void {
    if (this.pingTimer !== null) window.clearInterval(this.pingTimer);
    const sendPing = () => {
      if (!this.isConnected()) return;
      const stamp = Math.max(1, Math.trunc(performance.now()) & 0x7fffffff);
      this.lastPingStamp = stamp;
      this.sendTank({
        type: TANK_PACKET_TYPE.PING_REQUEST,
        itemID: stamp,
      });
    };
    window.setTimeout(sendPing, 600);
    this.pingTimer = window.setInterval(sendPing, 5000);
  }

  private scheduleReconnect(code: number, reason: string): void {
    this.reconnectAttempts++;
    const delayMs = Math.min(15_000, 1000 * Math.pow(1.6, Math.min(this.reconnectAttempts - 1, 6)));
    const secs = (delayMs / 1000).toFixed(1);
    const note = reason ? `${reason} (${code})` : `code ${code}`;
    this.setStatus("reconnecting", `Reconnecting in ${secs}s — ${note}`);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manualClose && this.status === "reconnecting") {
        this.openSocket();
      }
    }, delayMs);
  }
}
