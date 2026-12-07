/**
 * Standalone ~50 concurrent WebSocket client load benchmark for GrowServer's
 * shared binary WebSocket gateway (`startWebSocketGateway`).
 *
 * Usage:
 *   bun run scripts/loadtest-ws.ts [clientCount=50] [moveTicks=10]
 */
import { PACKET_TYPE, PLAYER_ROLE, TANK_PACKET_TYPE } from "../src/constants";
import { PlayerDB, SessionDB } from "../src/database/services";
import type { PlayerRecord, SessionRecord } from "../src/database/tables";
import { initItems } from "../src/game/item/item-info";
import { encodeTextPacket } from "../src/game/network/transport";
import { Player } from "../src/game/player";
import { generateDefaultWorld } from "../src/game/world/generation/default";
import { World } from "../src/game/world/world";
import { worldManager } from "../src/game/world/world-manager";
import { startWebSocketGateway } from "../src/services/ws-gateway";
import { encodeTankPacket } from "../web/src/protocol/packets";

const clientCount = Math.max(1, Number.parseInt(process.argv[2] ?? "50", 10) || 50);
const moveTicks = Math.max(1, Number.parseInt(process.argv[3] ?? "10", 10) || 10);

function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx]!;
}

await initItems();

// Suppress noisy info logs during benchmark so metrics output stays readable.
const { logger } = await import("../src/utils/logger");
logger.level = "error";

const world = new World(generateDefaultWorld("LOADTEST"));
worldManager.worlds.set("LOADTEST", world);
worldManager.get = async () => world;
worldManager.markDirty = () => {};
worldManager.save = async () => {};

const records = new Map<number, PlayerRecord>();
const sessions = new Map<string, SessionRecord>();
const nowIso = new Date().toISOString();
const expIso = new Date(Date.now() + 3_600_000).toISOString();

for (let i = 1; i <= clientCount; i++) {
  const rec: PlayerRecord = {
    id: 10000 + i,
    mac: null,
    ip: "127.0.0.1",
    name: `bot${i}`,
    display_name: `Bot${i}`,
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
    gems: 0,
    level: 1,
    xp: 0,
    playtime: 0,
    play_mods: null,
    quest_data: null,
    home_world: null,
    created_at: nowIso,
    updated_at: nowIso,
    deleted_at: null,
  };
  records.set(rec.id, rec);
  const tok = `load-token-${i}`;
  sessions.set(tok, {
    id: `ls-${i}`,
    player_id: rec.id,
    token: tok,
    ip_address: "127.0.0.1",
    user_agent: "loadtest",
    expires_at: expIso,
    created_at: nowIso,
    updated_at: nowIso,
  });
}

SessionDB.getWithPlayer = async (tok: string) => {
  const session = sessions.get(tok);
  if (!session) return undefined;
  const player = records.get(session.player_id);
  return player ? { session, player } : undefined;
};
PlayerDB.getById = async (id: number) => records.get(id);
Player.prototype.saveToDatabase = async () => {};

Bun.gc(true);
const memBefore = process.memoryUsage();

const gw = startWebSocketGateway({
  port: 0,
  serverLabel: "loadtest-ws",
  pingIntervalMs: 0,
  authTimeoutMs: 0,
  maxConnections: clientCount + 32,
});

interface Bot {
  id: number;
  ws: WebSocket;
  rxFrames: number;
  rxBytes: number;
  pendingPings: Map<number, number>;
  joined: Promise<void>;
  markJoined: () => void;
}

const rttSamples: number[] = [];
let errors = 0;
let seq = 1;
const tConnectStart = performance.now();

const bots: Bot[] = await Promise.all(
  Array.from({ length: clientCount }, (_, idx) => {
    const id = idx + 1;
    let markJoined = () => {};
    const joined = new Promise<void>((res) => {
      markJoined = res;
    });
    const ws = new WebSocket(`ws://127.0.0.1:${gw.port}/ws`, "binary");
    ws.binaryType = "arraybuffer";
    const bot: Bot = { id, ws, rxFrames: 0, rxBytes: 0, pendingPings: new Map(), joined, markJoined };

    ws.addEventListener("error", () => {
      errors++;
    });

    ws.addEventListener("message", (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      const bytes = new Uint8Array(ev.data);
      bot.rxFrames++;
      bot.rxBytes += bytes.byteLength;
      if (bytes.byteLength < 4) return;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const pType = view.getInt32(0, true);
      if (pType === PACKET_TYPE.SERVER_HELLO) {
        ws.send(
          encodeTextPacket(
            PACKET_TYPE.GENERIC_TEXT,
            "action|web_auth",
            `token|load-token-${id}`,
            "protocol|216",
            "platformID|9",
          ),
        );
        setTimeout(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(encodeTextPacket(PACKET_TYPE.GENERIC_TEXT, "action|enter_game"));
            ws.send(
              encodeTextPacket(PACKET_TYPE.GAME_MESSAGE, "action|join_request", "name|LOADTEST", "invitedWorld|0"),
            );
          }
        }, 20);
      } else if (pType === PACKET_TYPE.GAME_PACKET && bytes.byteLength >= 60) {
        const tankType = bytes[4]!;
        if (tankType === TANK_PACKET_TYPE.SEND_MAP_DATA) {
          bot.markJoined();
        } else if (tankType === TANK_PACKET_TYPE.PING_REPLY) {
          const stamp = view.getInt32(24, true);
          const sentAt = bot.pendingPings.get(stamp);
          if (sentAt !== undefined) {
            bot.pendingPings.delete(stamp);
            rttSamples.push(performance.now() - sentAt);
          }
        }
      }
    });

    return new Promise<Bot>((resolve) => {
      ws.addEventListener("open", () => resolve(bot), { once: true });
    });
  }),
);

await Promise.all(bots.map((b) => b.joined));
const tJoinDone = performance.now();

const door = world.mainDoor;
const baseX = (door?.x ?? 20) * 32;
const baseY = (door?.y ?? 20) * 32;

const tMoveStart = performance.now();
for (let tick = 0; tick < moveTicks; tick++) {
  for (const bot of bots) {
    bot.ws.send(
      encodeTankPacket({
        type: TANK_PACKET_TYPE.STATE,
        posX: baseX + ((tick * 16 + bot.id * 4) % 240),
        posY: baseY,
        flags: 0x20,
        tileX: -1,
        tileY: -1,
      }),
    );
    const stamp = seq++;
    bot.pendingPings.set(stamp, performance.now());
    bot.ws.send(encodeTankPacket({ type: TANK_PACKET_TYPE.PING_REQUEST, itemID: stamp }));
  }
  await Bun.sleep(60);
}

// Wait briefly for in-flight ping replies and movement broadcasts.
await Bun.sleep(250);
const tMoveDone = performance.now();
const memPeak = process.memoryUsage();

const totalRxFrames = bots.reduce((sum, b) => sum + b.rxFrames, 0);
const totalRxBytes = bots.reduce((sum, b) => sum + b.rxBytes, 0);
const inWorldPeak = world.players.length;

await Promise.all(
  bots.map(
    (b) =>
      new Promise<void>((resolve) => {
        if (b.ws.readyState === WebSocket.CLOSED) return resolve();
        b.ws.addEventListener("close", () => resolve(), { once: true });
        b.ws.close(1000, "done");
      }),
  ),
);
await Bun.sleep(150);
const remainingPlayers = world.players.length;
const remainingConns = gw.connectionCount();
await gw.stop();

Bun.gc(true);
const memAfter = process.memoryUsage();

rttSamples.sort((a, b) => a - b);
const avgRtt = rttSamples.length > 0 ? rttSamples.reduce((a, b) => a + b, 0) / rttSamples.length : 0;

const summary = {
  clients: clientCount,
  inWorldPeak,
  moveTicks,
  connectAndJoinMs: Number((tJoinDone - tConnectStart).toFixed(1)),
  simDurationMs: Number((tMoveDone - tMoveStart).toFixed(1)),
  pingSamples: rttSamples.length,
  rttMs: {
    min: Number((rttSamples[0] ?? 0).toFixed(2)),
    avg: Number(avgRtt.toFixed(2)),
    p50: Number(percentile(rttSamples, 50).toFixed(2)),
    p95: Number(percentile(rttSamples, 95).toFixed(2)),
    p99: Number(percentile(rttSamples, 99).toFixed(2)),
    max: Number((rttSamples[rttSamples.length - 1] ?? 0).toFixed(2)),
  },
  totalRxFrames,
  totalRxMB: Number((totalRxBytes / (1024 * 1024)).toFixed(2)),
  errors,
  remainingPlayers,
  remainingConns,
  memory: {
    beforeRss: mb(memBefore.rss),
    peakRss: mb(memPeak.rss),
    afterRss: mb(memAfter.rss),
    rssDeltaPeak: mb(memPeak.rss - memBefore.rss),
    beforeHeap: mb(memBefore.heapUsed),
    peakHeap: mb(memPeak.heapUsed),
    afterHeap: mb(memAfter.heapUsed),
  },
};

process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
process.exit(0);
