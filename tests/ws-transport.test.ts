import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { PACKET_TYPE, PLAYER_ROLE, TANK_PACKET_TYPE } from "../src/constants";
import { PlayerDB, SessionDB } from "../src/database/services";
import type { PlayerRecord, SessionRecord } from "../src/database/tables";
import { GameMessageMap } from "../src/game/network/game-message-handler";
import { dispatchIncomingPacket } from "../src/game/network/packet-dispatcher";
import { encodeTextPacket, payloadToBytes, type OutgoingPayload, type TransportPeer } from "../src/game/network/transport";
import { WsSessionGuard } from "../src/game/network/ws-guard";
import { GameUpdatePacket } from "../src/game/packets/game-packet";
import { int64, Variant } from "../src/game/packets/variants";
import { Player, PlayerStateFlags } from "../src/game/player";
import { serverManager } from "../src/game/server/server-manager";
import { startWebSocketGateway, type WebSocketGatewayHandle } from "../src/services/ws-gateway";

/** In-memory mock ENet peer for verifying shared handler dispatch against live WebSocket peers. */
function createMockEnetPeer(id: number): { peer: TransportPeer; sent: Uint8Array[]; closed: boolean } {
  const state = { sent: [] as Uint8Array[], closed: false };
  const peer: TransportPeer = {
    id,
    transport: "enet",
    ip: "127.0.0.1",
    send(payload: OutgoingPayload) {
      state.sent.push(Uint8Array.from(payloadToBytes(payload)));
    },
    disconnect() {
      state.closed = true;
    },
    disconnectNow() {
      state.closed = true;
    },
    disconnectLater() {
      state.closed = true;
    },
  };
  return { peer, ...state };
}

/** Opens a WebSocket client and buffers incoming messages in arrival order. */
async function connectWs(url: string, protocols?: string | string[]): Promise<{
  ws: WebSocket;
  nextMessage: (timeoutMs?: number) => Promise<Uint8Array | string>;
  closed: Promise<{ code: number; reason: string }>;
}> {
  const queue: Array<Uint8Array | string> = [];
  const waiters: Array<(msg: Uint8Array | string) => void> = [];

  const ws = protocols ? new WebSocket(url, protocols) : new WebSocket(url);
  ws.binaryType = "arraybuffer";

  const push = (item: Uint8Array | string) => {
    const waiter = waiters.shift();
    if (waiter) waiter(item);
    else queue.push(item);
  };

  ws.addEventListener("message", (event) => {
    if (typeof event.data === "string") {
      push(event.data);
    } else if (event.data instanceof ArrayBuffer) {
      push(new Uint8Array(event.data));
    }
  });

  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason }));
  });

  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", (err) => reject(err), { once: true });
  });

  const nextMessage = (timeoutMs = 3000): Promise<Uint8Array | string> => {
    const queued = queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onMsg);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error("timed out waiting for websocket message"));
      }, timeoutMs);
      const onMsg = (msg: Uint8Array | string) => {
        clearTimeout(timer);
        resolve(msg);
      };
      waiters.push(onMsg);
    });
  };

  return { ws, nextMessage, closed };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await Bun.sleep(10);
  }
}

describe("transport codecs and session guard", () => {
  test("encodeTextPacket matches Growtopia 4-byte header + newline text + null terminator", () => {
    const buf = encodeTextPacket(PACKET_TYPE.GAME_MESSAGE, "action|play_sfx", "file|audio/beep.wav");
    expect(buf.readUInt32LE(0)).toBe(PACKET_TYPE.GAME_MESSAGE);
    expect(buf.subarray(4, buf.length - 1).toString("utf8")).toBe("action|play_sfx\nfile|audio/beep.wav");
    expect(buf[buf.length - 1]).toBe(0);
  });

  test("Variant.toArray decodes 64-bit signed integers (OnSetBux)", () => {
    const bigGems = 5_000_000_123;
    const raw = Variant.from("OnSetBux", int64(bigGems), 1).parse();
    const parsed = Variant.toArray(raw);
    expect(parsed[0]?.value).toBe("OnSetBux");
    expect(parsed[1]?.value).toBe(bigGems);
    expect(parsed[2]?.value).toBe(1);
  });

  test("WsSessionGuard rejects short frames, oversized frames, and bursts beyond bucket capacity", () => {
    const guard = new WsSessionGuard({ maxFrameBytes: 64, textRate: 1, textBurst: 2, maxViolations: 4 });
    expect(guard.checkFrame(new Uint8Array([1, 2])).ok).toBe(false);
    const big = guard.checkFrame(new Uint8Array(65));
    expect(big.ok).toBe(false);
    if (!big.ok) {
      expect(big.reason).toBe("frame_too_large");
      expect(big.shouldClose).toBe(true);
    }

    const textFrame = encodeTextPacket(PACKET_TYPE.GAME_MESSAGE, "action|input", "text|hi");
    const t0 = 1_000_000;
    expect(guard.checkFrame(textFrame, t0).ok).toBe(true);
    expect(guard.checkFrame(textFrame, t0).ok).toBe(true);
    const third = guard.checkFrame(textFrame, t0);
    expect(third.ok).toBe(false);
    if (!third.ok) expect(third.reason).toBe("rate_limited");
    // After 1 second, one token refills.
    expect(guard.checkFrame(textFrame, t0 + 1000).ok).toBe(true);
  });
});

describe("WebSocket gateway shared packet pipeline", () => {
  const gateways: WebSocketGatewayHandle[] = [];

  afterEach(async () => {
    while (gateways.length > 0) {
      await gateways.pop()!.stop();
    }
    for (const player of [...serverManager.players.values()]) {
      if (player.serverLabel.startsWith("test-")) {
        serverManager.unregisterPlayer(player);
      }
    }
  });

  test("delivers SERVER_HELLO, handles binary PING_REQUEST and JSON ping, and cleans up on disconnect", async () => {
    const gw = startWebSocketGateway({
      port: 0,
      serverLabel: "test-ws-hello",
      pingIntervalMs: 0,
      authTimeoutMs: 0,
    });
    gateways.push(gw);

    const client = await connectWs(`ws://127.0.0.1:${gw.port}/ws`, "binary");
    expect(client.ws.protocol).toBe("binary");

    const hello = await client.nextMessage();
    expect(hello).toBeInstanceOf(Uint8Array);
    expect(Array.from(hello as Uint8Array)).toEqual([1, 0, 0, 0, 0]);
    expect(gw.connectionCount()).toBe(1);

    const pingPacket = GameUpdatePacket.create({
      type: TANK_PACKET_TYPE.PING_REQUEST,
      itemID: 4242,
    }).parse()!;
    client.ws.send(pingPacket);
    const pongBin = (await client.nextMessage()) as Uint8Array;
    expect(pongBin[0]).toBe(PACKET_TYPE.GAME_PACKET);
    expect(pongBin[4]).toBe(TANK_PACKET_TYPE.PING_REPLY);
    expect(Buffer.from(pongBin).readInt32LE(24)).toBe(4242);

    client.ws.send(JSON.stringify({ type: "ping", t: 999 }));
    const pongText = await client.nextMessage();
    expect(JSON.parse(pongText as string)).toEqual({ type: "pong", t: 999 });

    client.ws.close(1000, "done");
    await client.closed;
    await waitFor(() => gw.connectionCount() === 0);
    expect(serverManager.getPlayersByServer("test-ws-hello").size).toBe(0);
  });

  test("dispatches incoming packets via the exact same GameMessageMap handler as ENet", async () => {
    const fakePlayer: PlayerRecord = {
      id: 701,
      mac: null,
      ip: "127.0.0.1",
      name: "wsuser",
      display_name: "WsUser",
      email: null,
      email_verified: 0,
      password: null,
      last_seen_time: null,
      rid: new Uint8Array(16),
      platform_type: 9,
      gid: new Uint8Array(16),
      inventory: null,
      role_id: PLAYER_ROLE.BASIC,
      vid: new Uint8Array(16),
      hash: 0,
      sid: new Uint8Array(16),
      skin_color: 0x8295c3ff,
      gems: 150,
      level: 3,
      xp: 0,
      playtime: 0,
      play_mods: null,
      quest_data: null,
      home_world: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      deleted_at: null,
    };

    const fakeSession: SessionRecord = {
      id: "sess-701",
      player_id: 701,
      token: "valid-ws-token-abc",
      ip_address: "127.0.0.1",
      user_agent: "bun-test",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const sessionSpy = spyOn(SessionDB, "getWithPlayer").mockImplementation(async (token) =>
      token === "valid-ws-token-abc" ? { session: fakeSession, player: fakePlayer } : undefined,
    );
    const playerSpy = spyOn(PlayerDB, "getById").mockImplementation(async (id) =>
      id === 701 ? fakePlayer : undefined,
    );
    const saveSpy = spyOn(Player.prototype, "saveToDatabase").mockImplementation(async () => {});

    const invocations: Array<{ transport: string; name: string; text: string }> = [];
    const originalInput = GameMessageMap["input"]!;
    GameMessageMap["input"] = (player, action) => {
      invocations.push({
        transport: player.peer.transport,
        name: player.tankIDName,
        text: action.get("text"),
      });
    };

    try {
      const gw = startWebSocketGateway({
        port: 0,
        serverLabel: "test-ws-shared",
        pingIntervalMs: 0,
        authTimeoutMs: 0,
      });
      gateways.push(gw);

      const client = await connectWs(`ws://127.0.0.1:${gw.port}/ws`, "binary");
      await client.nextMessage(); // SERVER_HELLO

      // Unauthenticated action must be blocked on WS.
      client.ws.send(encodeTextPacket(PACKET_TYPE.GAME_MESSAGE, "action|input", "text|should-be-blocked"));
      await Bun.sleep(40);
      expect(invocations).toHaveLength(0);

      // Authenticate using session token.
      client.ws.send(
        encodeTextPacket(
          PACKET_TYPE.GENERIC_TEXT,
          "action|web_auth",
          "token|valid-ws-token-abc",
          "protocol|216",
          "platformID|9",
        ),
      );

      await waitFor(() => {
        const wsPlayer = serverManager.getPlayersByServer("test-ws-shared").first();
        return Boolean(wsPlayer && wsPlayer.hasStateStatus(PlayerStateFlags.IN_GAME));
      });

      // Now send a chat input packet over WebSocket.
      client.ws.send(encodeTextPacket(PACKET_TYPE.GAME_MESSAGE, "action|input", "text|hello-from-ws"));
      await waitFor(() => invocations.length === 1);

      // Send the exact same packet bytes through an ENet TransportPeer.
      const mockEnet = createMockEnetPeer(1);
      const enetPlayer = new Player(mockEnet.peer, "test-enet-shared", 17091);
      enetPlayer.tankIDName = "enetuser";
      enetPlayer.addStateStatus(PlayerStateFlags.IN_GAME);
      serverManager.registerPlayer(enetPlayer);

      await dispatchIncomingPacket(
        enetPlayer,
        encodeTextPacket(PACKET_TYPE.GAME_MESSAGE, "action|input", "text|hello-from-enet"),
        { serverLabel: "test-enet-shared", port: 17091 },
      );

      expect(invocations).toEqual([
        { transport: "ws", name: "wsuser", text: "hello-from-ws" },
        { transport: "enet", name: "enetuser", text: "hello-from-enet" },
      ]);

      client.ws.close(1000);
      await client.closed;
    } finally {
      GameMessageMap["input"] = originalInput;
      sessionSpy.mockRestore();
      playerSpy.mockRestore();
      saveSpy.mockRestore();
    }
  });

  test("closes connection with 1009 when frame exceeds maxFrameBytes and blocks disallowed origin", async () => {
    const gw = startWebSocketGateway({
      port: 0,
      serverLabel: "test-ws-limits",
      pingIntervalMs: 0,
      authTimeoutMs: 0,
      allowedOrigins: ["https://allowed.example"],
      guardLimits: { maxFrameBytes: 128 },
    });
    gateways.push(gw);

    const forbidden = await fetch(`http://127.0.0.1:${gw.port}/ws`, {
      headers: { Origin: "https://evil.example" },
    });
    expect(forbidden.status).toBe(403);

    const client = await connectWs(`ws://127.0.0.1:${gw.port}/ws`);
    await client.nextMessage(); // SERVER_HELLO
    client.ws.send(new Uint8Array(150));
    const closeEvent = await client.closed;
    expect(closeEvent.code).toBe(1009);
  });
});
