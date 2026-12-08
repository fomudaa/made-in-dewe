import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { PACKET_TYPE, PLAYER_ROLE, TANK_PACKET_TYPE } from "../src/constants";
import { PlayerDB, SessionDB } from "../src/database/services";
import type { PlayerRecord, SessionRecord } from "../src/database/tables";
import { initItems } from "../src/game/item/item-info";
import { dispatchIncomingPacket } from "../src/game/network/packet-dispatcher";
import { handleTankPacket } from "../src/game/network/tank-handler";
import { encodeTextPacket, payloadToBytes, type OutgoingPayload, type TransportPeer } from "../src/game/network/transport";
import { GameUpdatePacket } from "../src/game/packets/game-packet";
import { Player, PlayerStateFlags } from "../src/game/player";
import { PlayerAuth } from "../src/game/player/auth";
import { serverManager } from "../src/game/server/server-manager";
import { ITEM_ID } from "../src/game/world/constants";
import { generateDefaultWorld } from "../src/game/world/generation/default";
import { World } from "../src/game/world/world";
import { worldManager } from "../src/game/world/world-manager";
import { startWebSocketGateway, type WebSocketGatewayHandle } from "../src/services/ws-gateway";

interface DecodedTank {
  type: number;
  netID: number;
  flags: number;
  itemID: number;
  posX: number;
  posY: number;
  tileX: number;
  tileY: number;
  extraData: Uint8Array;
}

function decodeIncomingPacket(frame: Uint8Array): { kind: "tank"; tank: DecodedTank } | { kind: "other"; type: number } {
  const buf = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
  if (buf.length < 4) return { kind: "other", type: 0 };
  const packetType = buf.readUInt32LE(0);
  if (packetType === PACKET_TYPE.GAME_PACKET && buf.length >= 60) {
    const extLen = buf.readUInt32LE(56);
    const extraData = buf.subarray(60, Math.min(buf.length, 60 + extLen));
    return {
      kind: "tank",
      tank: {
        type: buf[4] ?? 0,
        netID: buf.readInt32LE(8),
        flags: buf.readUInt32LE(16),
        itemID: buf.readInt32LE(24),
        posX: buf.readFloatLE(28),
        posY: buf.readFloatLE(32),
        tileX: buf.readInt32LE(48),
        tileY: buf.readInt32LE(52),
        extraData,
      },
    };
  }
  return { kind: "other", type: packetType };
}

function decodeVariantList(tank: DecodedTank): { name: string; netID: number; args: unknown[] } | null {
  const buf = Buffer.from(tank.extraData.buffer, tank.extraData.byteOffset, tank.extraData.byteLength);
  if (buf.length < 1) return null;
  const count = buf[0] ?? 0;
  let pos = 1;
  const args: unknown[] = [];
  for (let i = 0; i < count; i++) {
    if (pos + 2 > buf.length) return null;
    const type = buf[pos + 1] ?? 0;
    pos += 2;
    if (type === 1) {
      args.push(buf.readFloatLE(pos));
      pos += 4;
    } else if (type === 2) {
      const len = buf.readUInt32LE(pos);
      pos += 4;
      args.push(buf.toString("utf8", pos, pos + len));
      pos += len;
    } else if (type === 3) {
      args.push([buf.readFloatLE(pos), buf.readFloatLE(pos + 4)]);
      pos += 8;
    } else if (type === 4) {
      args.push([buf.readFloatLE(pos), buf.readFloatLE(pos + 4), buf.readFloatLE(pos + 8)]);
      pos += 12;
    } else if (type === 5) {
      args.push(buf.readUInt32LE(pos));
      pos += 4;
    } else if (type === 9) {
      args.push(buf.readInt32LE(pos));
      pos += 4;
    } else if (type === 10) {
      args.push(Number(buf.readBigInt64LE(pos)));
      pos += 8;
    } else {
      return null;
    }
  }
  const name = typeof args[0] === "string" ? args[0] : "";
  return { name, netID: tank.netID, args: args.slice(1) };
}

function encodeTankPacket(fields: {
  type: number;
  netID?: number;
  flags?: number;
  itemID?: number;
  posX?: number;
  posY?: number;
  speedX?: number;
  speedY?: number;
  tileX?: number;
  tileY?: number;
}): Buffer {
  return GameUpdatePacket.create(fields).parse()!;
}

function parseWorldMapData(ext: Uint8Array): { version: number; name: string; width: number; height: number } {
  const buf = Buffer.from(ext.buffer, ext.byteOffset, ext.byteLength);
  const version = buf.readUInt16LE(0);
  const nameLen = buf.readUInt16LE(6);
  const name = buf.toString("utf8", 8, 8 + nameLen);
  const width = buf.readUInt32LE(8 + nameLen);
  const height = buf.readUInt32LE(12 + nameLen);
  return { version, name, width, height };
}

function makeRecord(id: number, name: string, displayName: string): PlayerRecord {
  const now = new Date().toISOString();
  return {
    id,
    mac: null,
    ip: "127.0.0.1",
    name,
    display_name: displayName,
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
    gems: 50,
    level: 2,
    xp: 0,
    playtime: 0,
    play_mods: null,
    quest_data: null,
    home_world: null,
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };
}

function createMockEnetPeer(id: number): { peer: TransportPeer; frames: Uint8Array[] } {
  const frames: Uint8Array[] = [];
  const peer: TransportPeer = {
    id,
    transport: "enet",
    ip: "127.0.0.1",
    send(payload: OutgoingPayload) {
      frames.push(Uint8Array.from(payloadToBytes(payload)));
    },
    disconnect() {},
    disconnectNow() {},
    disconnectLater() {},
  };
  return { peer, frames };
}

async function openWsRecorder(url: string): Promise<{ ws: WebSocket; frames: Uint8Array[]; closed: Promise<void> }> {
  const frames: Uint8Array[] = [];
  const ws = new WebSocket(url, "binary");
  ws.binaryType = "arraybuffer";
  ws.addEventListener("message", (event) => {
    if (event.data instanceof ArrayBuffer) {
      frames.push(new Uint8Array(event.data));
    }
  });
  const closed = new Promise<void>((resolve) => {
    ws.addEventListener("close", () => resolve());
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", (err) => reject(err), { once: true });
  });
  return { ws, frames, closed };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for cross-play condition");
    await Bun.sleep(10);
  }
}

function findVariant(frames: Uint8Array[], name: string, match?: (args: unknown[], netID: number) => boolean) {
  for (const frame of frames) {
    const dec = decodeIncomingPacket(frame);
    if (dec.kind !== "tank" || dec.tank.type !== TANK_PACKET_TYPE.CALL_FUNCTION) continue;
    const vl = decodeVariantList(dec.tank);
    if (!vl || vl.name !== name) continue;
    if (!match || match(vl.args, vl.netID)) return vl;
  }
  return undefined;
}

describe("ENet + WebSocket real-time cross-play in the same world", () => {
  const gateways: WebSocketGatewayHandle[] = [];
  const spies: Array<{ mockRestore(): void }> = [];

  beforeAll(async () => {
    await initItems();
  });

  afterEach(async () => {
    while (gateways.length > 0) await gateways.pop()!.stop();
    for (const p of [...serverManager.players.values()]) {
      if (p.serverLabel.startsWith("xplay-")) {
        p.leaveWorld(false);
        serverManager.unregisterPlayer(p);
      }
    }
    worldManager.worlds.delete("CROSSPLAY");
    while (spies.length > 0) spies.pop()!.mockRestore();
  });

  test("browser WS player and native ENet player see each other move, chat, place, break, and leave", async () => {
    const wsRec = makeRecord(9001, "webplayer", "WebPlayer");
    const enetRec = makeRecord(9002, "apkplayer", "ApkPlayer");
    const wsSess: SessionRecord = {
      id: "sess-xplay",
      player_id: wsRec.id,
      token: "xplay-session-token",
      ip_address: "127.0.0.1",
      user_agent: "bun-test",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const sharedWorld = new World(generateDefaultWorld("CROSSPLAY"));
    worldManager.worlds.set("CROSSPLAY", sharedWorld);

    spies.push(
      spyOn(SessionDB, "getWithPlayer").mockImplementation(async (tok) =>
        tok === wsSess.token ? { session: wsSess, player: wsRec } : undefined,
      ),
      spyOn(PlayerDB, "getById").mockImplementation(async (id) =>
        id === wsRec.id ? wsRec : id === enetRec.id ? enetRec : undefined,
      ),
      spyOn(Player.prototype, "saveToDatabase").mockImplementation(async () => {}),
      spyOn(worldManager, "get").mockImplementation(async (name) => {
        if (name.toUpperCase() === "CROSSPLAY") return sharedWorld;
        return new World(generateDefaultWorld(name.toUpperCase()));
      }),
      spyOn(worldManager, "markDirty").mockImplementation(() => {}),
      spyOn(worldManager, "save").mockImplementation(async () => {}),
    );

    const gw = startWebSocketGateway({
      port: 0,
      serverLabel: "xplay-ws",
      pingIntervalMs: 0,
      authTimeoutMs: 0,
    });
    gateways.push(gw);

    // 1. Browser WS player connects, authenticates, enters game, joins CROSSPLAY.
    const browser = await openWsRecorder(`ws://127.0.0.1:${gw.port}/ws`);
    await waitFor(() => browser.frames.length >= 1); // SERVER_HELLO

    browser.ws.send(
      encodeTextPacket(PACKET_TYPE.GENERIC_TEXT, "action|web_auth", `token|${wsSess.token}`, "protocol|216", "platformID|9"),
    );
    await waitFor(() => Boolean(findVariant(browser.frames, "OnSuperMainStartAcceptLogonHrdxs47254722215a")));

    browser.ws.send(encodeTextPacket(PACKET_TYPE.GENERIC_TEXT, "action|enter_game"));
    browser.ws.send(encodeTextPacket(PACKET_TYPE.GAME_MESSAGE, "action|join_request", "name|CROSSPLAY", "invitedWorld|0"));

    await waitFor(() =>
      browser.frames.some((f) => {
        const d = decodeIncomingPacket(f);
        return d.kind === "tank" && d.tank.type === TANK_PACKET_TYPE.SEND_MAP_DATA;
      }),
    );

    // Validate the browser client's SEND_MAP_DATA parser succeeds on the live WS frame.
    const mapFrame = browser.frames.find((f) => {
      const d = decodeIncomingPacket(f);
      return d.kind === "tank" && d.tank.type === TANK_PACKET_TYPE.SEND_MAP_DATA;
    })!;
    const mapTank = decodeIncomingPacket(mapFrame);
    expect(mapTank.kind).toBe("tank");
    if (mapTank.kind === "tank") {
      const parsedWorld = parseWorldMapData(mapTank.tank.extraData);
      expect(parsedWorld.name).toBe("CROSSPLAY");
      expect(parsedWorld.width).toBe(100);
    }

    const wsPlayer = serverManager.getPlayersByServer("xplay-ws").first()!;
    expect(wsPlayer.world?.name).toBe("CROSSPLAY");
    wsPlayer.addItemInven(ITEM_ID.DIRT, 10, true);

    // 2. Native ENet player joins the exact same world via the shared dispatcher.
    const mockEnet = createMockEnetPeer(55);
    const enetPlayer = new Player(mockEnet.peer, "xplay-enet", 17091);
    enetPlayer.playerId = enetRec.id;
    enetPlayer.loadFromRecord(enetRec);
    enetPlayer.addStateStatus(PlayerStateFlags.IN_GAME);
    serverManager.registerPlayer(enetPlayer);

    await dispatchIncomingPacket(
      enetPlayer,
      encodeTextPacket(PACKET_TYPE.GAME_MESSAGE, "action|join_request", "name|CROSSPLAY"),
      { serverLabel: "xplay-enet", port: 17091 },
    );

    expect(sharedWorld.players.length).toBe(2);

    // Both receive OnSpawn for each other.
    await waitFor(() =>
      Boolean(findVariant(browser.frames, "OnSpawn", (args) => String(args[0]).includes("ApkPlayer"))),
    );
    expect(findVariant(mockEnet.frames, "OnSpawn", (args) => String(args[0]).includes("WebPlayer"))).toBeDefined();

    // Clear recorded buffers for clean event assertions.
    browser.frames.length = 0;
    mockEnet.frames.length = 0;

    // 3. Movement cross-play (Web -> ENet and ENet -> Web).
    const spawnX = wsPlayer.state.x;
    const spawnY = wsPlayer.state.y;
    browser.ws.send(
      encodeTankPacket({
        type: TANK_PACKET_TYPE.STATE,
        posX: spawnX + 32,
        posY: spawnY,
        flags: 0x20,
        tileX: -1,
        tileY: -1,
      }),
    );
    await waitFor(() =>
      mockEnet.frames.some((f) => {
        const d = decodeIncomingPacket(f);
        return d.kind === "tank" && d.tank.type === TANK_PACKET_TYPE.STATE && d.tank.netID === wsPlayer.netID && d.tank.posX === spawnX + 32;
      }),
    );

    await dispatchIncomingPacket(
      enetPlayer,
      encodeTankPacket({
        type: TANK_PACKET_TYPE.STATE,
        posX: spawnX + 48,
        posY: spawnY,
        flags: 0x30,
        tileX: -1,
        tileY: -1,
      }),
      { serverLabel: "xplay-enet", port: 17091 },
    );
    await waitFor(() =>
      browser.frames.some((f) => {
        const d = decodeIncomingPacket(f);
        return d.kind === "tank" && d.tank.type === TANK_PACKET_TYPE.STATE && d.tank.netID === enetPlayer.netID && d.tank.posX === spawnX + 48;
      }),
    );

    // 4. Chat cross-play (Web -> ENet and ENet -> Web).
    browser.ws.send(encodeTextPacket(PACKET_TYPE.GAME_MESSAGE, "action|input", "text|halo apk from web"));
    await waitFor(() =>
      Boolean(findVariant(mockEnet.frames, "OnTalkBubble", (args) => String(args[1]).includes("halo apk from web"))),
    );

    await dispatchIncomingPacket(
      enetPlayer,
      encodeTextPacket(PACKET_TYPE.GAME_MESSAGE, "action|input", "text|halo web from apk"),
      { serverLabel: "xplay-enet", port: 17091 },
    );
    await waitFor(() =>
      Boolean(findVariant(browser.frames, "OnTalkBubble", (args) => String(args[1]).includes("halo web from apk"))),
    );

    // 5. Place block (Web) -> world updates & ENet observes -> Break block (ENet) -> Web observes.
    const targetTx = Math.floor(wsPlayer.state.x / 32) + 1;
    const targetTy = Math.floor(wsPlayer.state.y / 32) - 1;
    sharedWorld.getTileAt(targetTx, targetTy)!.fg = 0;

    browser.ws.send(
      encodeTankPacket({
        type: TANK_PACKET_TYPE.TILE_CHANGE_REQUEST,
        itemID: ITEM_ID.DIRT,
        tileX: targetTx,
        tileY: targetTy,
        posX: wsPlayer.state.x,
        posY: wsPlayer.state.y,
      }),
    );
    await waitFor(() => sharedWorld.getTileAt(targetTx, targetTy)?.fg === ITEM_ID.DIRT);
    expect(wsPlayer.inventory.getAmount(ITEM_ID.DIRT)).toBe(9);
    expect(
      mockEnet.frames.some((f) => {
        const d = decodeIncomingPacket(f);
        return (
          d.kind === "tank" &&
          d.tank.type === TANK_PACKET_TYPE.TILE_CHANGE_REQUEST &&
          d.tank.itemID === ITEM_ID.DIRT &&
          d.tank.tileX === targetTx &&
          d.tank.tileY === targetTy
        );
      }),
    ).toBe(true);

    // ENet punches Dirt (breakHits = 3) until destroyed.
    browser.frames.length = 0;
    for (let hit = 0; hit < 6 && sharedWorld.getTileAt(targetTx, targetTy)?.fg === ITEM_ID.DIRT; hit++) {
      await dispatchIncomingPacket(
        enetPlayer,
        encodeTankPacket({
          type: TANK_PACKET_TYPE.TILE_CHANGE_REQUEST,
          itemID: ITEM_ID.FIST,
          tileX: targetTx,
          tileY: targetTy,
          posX: enetPlayer.state.x,
          posY: enetPlayer.state.y,
        }),
        { serverLabel: "xplay-enet", port: 17091 },
      );
    }
    expect(sharedWorld.getTileAt(targetTx, targetTy)?.fg).toBe(0);
    await waitFor(() =>
      browser.frames.some((f) => {
        const d = decodeIncomingPacket(f);
        return (
          d.kind === "tank" &&
          d.tank.type === TANK_PACKET_TYPE.TILE_CHANGE_REQUEST &&
          d.tank.itemID === ITEM_ID.FIST &&
          d.tank.tileX === targetTx &&
          d.tank.tileY === targetTy
        );
      }),
    );

    // 6. Clean disconnect sends OnRemove to ENet player and empties WS player slot.
    mockEnet.frames.length = 0;
    browser.ws.close(1000, "bye");
    await browser.closed;
    await waitFor(() => sharedWorld.players.length === 1);
    expect(findVariant(mockEnet.frames, "OnRemove")).toBeDefined();
    expect(gw.connectionCount()).toBe(0);
  });
});

describe("security and anti-cheat hardening", () => {
  beforeAll(async () => {
    await initItems();
  });

  test("validateSubServerTransfer rejects empty, '0', and 'undefined' bypass tokens", () => {
    const auth = new PlayerAuth();
    auth.parseRaw("tankIDName|admin\ntoken|0\nuser|1");
    expect(auth.validateSubServerTransfer("0", "1")).toBe(false);
    expect(auth.validateSubServerTransfer("", "1")).toBe(false);
    expect(auth.validateSubServerTransfer("undefined", "1")).toBe(false);
    expect(auth.isAuthenticated).toBe(false);

    // Valid single-use transfer token still succeeds once and cannot be replayed.
    const transfer = auth.prepareTransfer({
      playerId: 42,
      sourceServer: "main",
      targetServer: "main",
      sessionToken: "sess-xyz",
    });
    const auth2 = new PlayerAuth();
    expect(auth2.validateSubServerTransfer(transfer.token, "42")).toBe(true);
    expect(auth2.validateSubServerTransfer(transfer.token, "42")).toBe(false);
  });

  test("rejects NaN movement, cross-map teleports, out-of-reach tile edits, and drop vacuuming", async () => {
    const world = new World(generateDefaultWorld("ANTICHEAT"));
    const mock = createMockEnetPeer(88);
    const player = new Player(mock.peer, "ac-test", 17091);
    player.loadFromRecord(makeRecord(8801, "normaluser", "NormalUser"));
    player.world = world;
    player.netID = 1;
    player.state.x = 10 * 32;
    player.state.y = 20 * 32;
    player.addItemInven(ITEM_ID.DIRT, 5, false);

    // NaN movement ignored
    await handleTankPacket(
      player,
      GameUpdatePacket.create({ type: TANK_PACKET_TYPE.STATE, posX: Number.NaN, posY: 640 }),
    );
    expect(player.state.x).toBe(320);

    // Impossible cross-map teleport rejected & snapped back with OnSetPos
    mock.frames.length = 0;
    await handleTankPacket(
      player,
      GameUpdatePacket.create({ type: TANK_PACKET_TYPE.STATE, posX: 2800, posY: 640 }),
    );
    expect(player.state.x).toBe(320);
    expect(findVariant(mock.frames, "OnSetPos")).toBeDefined();

    // Out-of-reach tile placement (40 tiles away) rejected
    const farTile = world.getTileAt(50, 20)!;
    farTile.fg = 0;
    await handleTankPacket(
      player,
      GameUpdatePacket.create({
        type: TANK_PACKET_TYPE.TILE_CHANGE_REQUEST,
        itemID: ITEM_ID.DIRT,
        tileX: 50,
        tileY: 20,
      }),
    );
    expect(farTile.fg).toBe(0);
    expect(player.inventory.getAmount(ITEM_ID.DIRT)).toBe(5);

    // Out-of-range drop pickup rejected
    world.data.dropped.uid = 1;
    world.data.dropped.items.push({
      id: ITEM_ID.DIRT,
      x: 50 * 32,
      y: 20 * 32,
      amount: 3,
      uid: 1,
      block: { x: 50, y: 20 },
    });
    await handleTankPacket(
      player,
      GameUpdatePacket.create({ type: TANK_PACKET_TYPE.ITEM_ACTIVATE_OBJECT_REQUEST, itemID: 1 }),
    );
    expect(world.data.dropped.items.length).toBe(1);
    expect(player.inventory.getAmount(ITEM_ID.DIRT)).toBe(5);
  });
});
