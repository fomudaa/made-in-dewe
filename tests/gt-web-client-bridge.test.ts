import crypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, inflateSync } from "node:zlib";
import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { ItemsDat } from "grow-items";
import { PACKET_TYPE, PLAYER_ROLE, TANK_PACKET_FLAGS, TANK_PACKET_TYPE } from "../src/constants";
import { AccountDB, PlayerDB } from "../src/database/services";
import type { PlayerRecord } from "../src/database/tables";
import { initItems, itemsModifiedRaw } from "../src/game/item/item-info";
import { encodeTextPacket, payloadToBytes, type OutgoingPayload, type TransportPeer } from "../src/game/network/transport";
import { GameUpdatePacket } from "../src/game/packets/game-packet";
import { int32, int64, Variant } from "../src/game/packets/variants";
import { Player, PlayerStateFlags } from "../src/game/player";
import { serverManager } from "../src/game/server/server-manager";
import { ITEM_ID, TileFlags, WEATHER_CLEAR } from "../src/game/world/constants";
import { generateDefaultWorld } from "../src/game/world/generation/default";
import { World } from "../src/game/world/world";
import { worldManager } from "../src/game/world/world-manager";
import { CLIENT_SHA256, patchClient } from "../src/services/gt-web/client-patcher/patch-client";
import { loadGtWebConfig, resolveGtWebPaths } from "../src/services/gt-web/config";
import { PART_SIZE, resolveDataPackage } from "../src/services/gt-web/data-package";
import {
  ENET_PROTOCOL_COMMAND_ACKNOWLEDGE,
  ENET_PROTOCOL_COMMAND_CONNECT,
  ENET_PROTOCOL_COMMAND_FLAG_ACKNOWLEDGE,
  ENET_PROTOCOL_COMMAND_MASK,
  ENET_PROTOCOL_COMMAND_SEND_FRAGMENT,
  ENET_PROTOCOL_COMMAND_SEND_RELIABLE,
  ENET_PROTOCOL_COMMAND_SEND_UNRELIABLE,
  ENET_PROTOCOL_COMMAND_VERIFY_CONNECT,
  ENET_PROTOCOL_HEADER_FLAG_COMPRESSED,
  ENET_PROTOCOL_HEADER_FLAG_SENT_TIME,
  ENET_PROTOCOL_MAXIMUM_PEER_ID,
  enetCrc32,
  enetRangeCompress,
  enetRangeDecompress,
} from "../src/services/gt-web/enet-peer";
import { convertItemsDatToV18, getActiveItemsV18, resetItemsV18Cache } from "../src/services/gt-web/items-v18";
import {
  adaptOutgoingPacketForV150,
  convertSingleTileV25ToV4,
  convertWorldMapV25ToV4,
  stripInventoryEquippedFlags,
} from "../src/services/gt-web/protocol-adapter";
import { buildGrowServerCacheDirs } from "../src/services/gt-web/routes";
import { createWebApiApp } from "../src/services/web-api";
import { startWebSocketGateway, type WebSocketGatewayHandle } from "../src/services/ws-gateway";
import { protonSDKHash } from "../src/utils/proton";

/** Minimal ENet client helper speaking the exact ReGrowtopia 1.50 ENet-over-WS datagram format. */
class TestEnetClient {
  public ws!: WebSocket;
  public serverPeerId = ENET_PROTOCOL_MAXIMUM_PEER_ID;
  public connectId = 0x12345678;
  public outSeq = 0;
  public packets: Buffer[] = [];
  public verified = false;
  private readonly frags = new Map<string, { total: number; count: number; got: number; data: Buffer; mask: Uint8Array }>();

  async connect(url: string): Promise<void> {
    this.ws = new WebSocket(url, "binary");
    this.ws.binaryType = "arraybuffer";
    await new Promise<void>((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", (e) => reject(e), { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      if (typeof ev.data === "string") return;
      this.handleDatagram(Buffer.from(ev.data as ArrayBuffer));
    });

    // Send ENet CONNECT (48-byte command) with peerId=0xfff
    const cmd = Buffer.alloc(48);
    cmd[0] = ENET_PROTOCOL_COMMAND_CONNECT | ENET_PROTOCOL_COMMAND_FLAG_ACKNOWLEDGE;
    cmd[1] = 0xff;
    cmd.writeUInt16BE(1, 2); // reliableSeq
    cmd.writeUInt16BE(0, 4); // outgoingPeerID = 0
    cmd.writeUInt32BE(1400, 8); // mtu
    cmd.writeUInt32BE(0x8000, 12); // windowSize
    cmd.writeUInt32BE(2, 16); // channelCount
    cmd.writeUInt32LE(this.connectId >>> 0, 40); // connectID
    this.sendDatagram(cmd, ENET_PROTOCOL_MAXIMUM_PEER_ID, 0);
  }

  private sendDatagram(body: Buffer, peerId = this.serverPeerId, crcConnectId = this.connectId): void {
    const hdr = (peerId & ENET_PROTOCOL_MAXIMUM_PEER_ID) | ENET_PROTOCOL_HEADER_FLAG_SENT_TIME;
    const buf = Buffer.allocUnsafe(8 + body.length);
    buf.writeUInt16BE(hdr, 0);
    buf.writeUInt16BE(1, 2);
    buf.writeUInt32LE(crcConnectId >>> 0, 4);
    body.copy(buf, 8);
    const crc = enetCrc32(buf);
    buf.writeUInt32BE(crc, 4);
    this.ws.send(buf);
  }

  public sendReliable(payload: Buffer, channel = 0): void {
    this.outSeq = (this.outSeq + 1) & 0xffff;
    const cmd = Buffer.allocUnsafe(6 + payload.length);
    cmd[0] = ENET_PROTOCOL_COMMAND_SEND_RELIABLE | ENET_PROTOCOL_COMMAND_FLAG_ACKNOWLEDGE;
    cmd[1] = channel;
    cmd.writeUInt16BE(this.outSeq, 2);
    cmd.writeUInt16BE(payload.length, 4);
    payload.copy(cmd, 6);
    this.sendDatagram(cmd);
  }

  private handleDatagram(raw: Buffer): void {
    if (raw.length < 8) return;
    const peerAndFlags = raw.readUInt16BE(0);
    const hasSentTime = (peerAndFlags & ENET_PROTOCOL_HEADER_FLAG_SENT_TIME) !== 0;
    const isCompressed = (peerAndFlags & ENET_PROTOCOL_HEADER_FLAG_COMPRESSED) !== 0;
    let off = 2;
    const sentTime = hasSentTime ? raw.readUInt16BE(off) : 0;
    if (hasSentTime) off += 2;
    off += 4; // crc
    let body = raw.subarray(off);
    if (isCompressed) {
      const dec = enetRangeDecompress(body);
      if (!dec) return;
      body = dec;
    }

    let pos = 0;
    while (pos + 4 <= body.length) {
      const cmdByte = body[pos] ?? 0;
      const cmd = cmdByte & ENET_PROTOCOL_COMMAND_MASK;
      const ch = body[pos + 1] ?? 0;
      const seq = body.readUInt16BE(pos + 2);

      if (cmd === ENET_PROTOCOL_COMMAND_VERIFY_CONNECT) {
        this.serverPeerId = body.readUInt16BE(pos + 4);
        this.verified = true;
        const ack = Buffer.allocUnsafe(8);
        ack[0] = ENET_PROTOCOL_COMMAND_ACKNOWLEDGE;
        ack[1] = ch;
        ack.writeUInt16BE(0, 2);
        ack.writeUInt16BE(seq, 4);
        ack.writeUInt16BE(sentTime, 6);
        this.sendDatagram(ack);
        pos += 44;
      } else if (cmd === ENET_PROTOCOL_COMMAND_ACKNOWLEDGE) {
        pos += 8;
      } else if (cmd === ENET_PROTOCOL_COMMAND_SEND_RELIABLE) {
        const len = body.readUInt16BE(pos + 4);
        this.packets.push(Buffer.from(body.subarray(pos + 6, pos + 6 + len)));
        pos += 6 + len;
      } else if (cmd === ENET_PROTOCOL_COMMAND_SEND_UNRELIABLE) {
        const len = body.readUInt16BE(pos + 6);
        this.packets.push(Buffer.from(body.subarray(pos + 8, pos + 8 + len)));
        pos += 8 + len;
      } else if (cmd === ENET_PROTOCOL_COMMAND_SEND_FRAGMENT) {
        const startSeq = body.readUInt16BE(pos + 4);
        const dataLen = body.readUInt16BE(pos + 6);
        const fragCount = body.readUInt32BE(pos + 8);
        const fragNum = body.readUInt32BE(pos + 12);
        const totalLen = body.readUInt32BE(pos + 16);
        const fragOff = body.readUInt32BE(pos + 20);
        const chunk = body.subarray(pos + 24, pos + 24 + dataLen);
        pos += 24 + dataLen;
        const key = `${ch}:${startSeq}`;
        let fb = this.frags.get(key);
        if (!fb) {
          fb = { total: totalLen, count: fragCount, got: 0, data: Buffer.alloc(totalLen), mask: new Uint8Array(fragCount) };
          this.frags.set(key, fb);
        }
        if (!fb.mask[fragNum]) {
          fb.mask[fragNum] = 1;
          fb.got++;
          chunk.copy(fb.data, fragOff);
          if (fb.got === fb.count) {
            this.frags.delete(key);
            this.packets.push(fb.data);
          }
        }
      } else {
        break;
      }
    }
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await Bun.sleep(15);
  }
}

function parseVariantArgs(tank: Buffer): Array<{ type: number; value: unknown }> | null {
  if (tank.length < 61 || tank.readUInt32LE(0) !== PACKET_TYPE.GAME_PACKET || tank[4] !== TANK_PACKET_TYPE.CALL_FUNCTION) {
    return null;
  }
  const extLen = tank.readUInt32LE(56);
  const ext = tank.subarray(60, 60 + extLen);
  const count = ext[0] ?? 0;
  let pos = 1;
  const out: Array<{ type: number; value: unknown }> = [];
  for (let i = 0; i < count; i++) {
    const type = ext[pos + 1] ?? 0;
    pos += 2;
    if (type === 2) {
      const len = ext.readUInt32LE(pos);
      pos += 4;
      out.push({ type, value: ext.toString("utf8", pos, pos + len) });
      pos += len;
    } else if (type === 5) {
      out.push({ type, value: ext.readUInt32LE(pos) });
      pos += 4;
    } else if (type === 9) {
      out.push({ type, value: ext.readInt32LE(pos) });
      pos += 4;
    } else if (type === 10) {
      out.push({ type, value: ext.readBigInt64LE(pos) });
      pos += 8;
    } else if (type === 1) {
      out.push({ type, value: ext.readFloatLE(pos) });
      pos += 4;
    } else if (type === 3) {
      out.push({ type, value: [ext.readFloatLE(pos), ext.readFloatLE(pos + 4)] });
      pos += 8;
    } else if (type === 4) {
      out.push({ type, value: [ext.readFloatLE(pos), ext.readFloatLE(pos + 4), ext.readFloatLE(pos + 8)] });
      pos += 12;
    } else {
      return null;
    }
  }
  return out;
}

function makeFakeRecord(id: number, name: string, password = ""): PlayerRecord {
  const now = new Date().toISOString();
  return {
    id,
    mac: null,
    ip: "127.0.0.1",
    name: name.toLowerCase(),
    display_name: name,
    email: null,
    email_verified: 0,
    password,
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
    gems: 1234,
    level: 3,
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

describe("Copied gt-localhost WASM client wired to GrowServer + growserver-cache", () => {
  const gateways: WebSocketGatewayHandle[] = [];
  const spies: Array<{ mockRestore(): void }> = [];

  beforeAll(async () => {
    await initItems();
    resetItemsV18Cache();
  });

  afterEach(async () => {
    while (gateways.length > 0) await gateways.pop()!.stop();
    while (spies.length > 0) spies.pop()!.mockRestore();
    worldManager.worlds.delete("GTWEBTEST");
  });

  test("copied gt-localhost client assets and audited upstream.wasm exist and patch cleanly", () => {
    const paths = resolveGtWebPaths();
    const cfg = loadGtWebConfig(paths.configFile);

    expect(existsSync(join(paths.publicDir, "index.html"))).toBe(true);
    expect(existsSync(join(paths.publicDir, "MagnoliaClient-1.50.js"))).toBe(true);
    expect(existsSync(join(paths.publicDir, "WebLoaderData", "RTLoader.js"))).toBe(true);
    expect(existsSync(join(paths.publicDir, "WebLoaderData", "ModernSidebarHUD.js"))).toBe(true);
    expect(existsSync(join(paths.publicDir, "WebLoaderData", "RmlUiEngine.js"))).toBe(true);
    expect(existsSync(join(paths.publicDir, "GameData", "UI"))).toBe(true);
    expect(existsSync(join(paths.publicDir, "branding", "logo.png"))).toBe(true);
    expect(existsSync(paths.upstreamWasmFile)).toBe(true);
    expect(existsSync(paths.enetCodecWasmFile)).toBe(true);

    const wasmBytes = readFileSync(paths.upstreamWasmFile);
    expect(crypto.createHash("sha256").update(wasmBytes).digest("hex")).toBe(CLIENT_SHA256);

    const patched = patchClient(wasmBytes, cfg.hideLegacyCustomItemWarning, cfg.autofillLabel, cfg.serverName, paths.publicCacheDir);
    expect(patched.subarray(0, 4)).toEqual(Buffer.from([0x00, 0x61, 0x73, 0x6d]));
    expect(patched.length).toBeGreaterThan(wasmBytes.length);
  });

  test("converts GrowServer items.dat v27 (16,580 items) to valid v18 synced with growserver-cache hashes", async () => {
    const paths = resolveGtWebPaths();
    const cacheDirs = buildGrowServerCacheDirs(paths);
    const bundle = convertItemsDatToV18(itemsModifiedRaw, cacheDirs);

    expect(bundle.version).toBe(18);
    expect(bundle.sourceVersion).toBe(27);
    expect(bundle.itemCount).toBe(16580);
    expect(bundle.hash).toBe(protonSDKHash(bundle.raw as unknown as number[]) >>> 0);
    expect(bundle.adaptedTextureHashes).toBeGreaterThan(0);
    expect(inflateSync(bundle.compressed)).toEqual(bundle.raw);
    expect(bundle.autofillText).toContain("Dirt\n");
    expect(bundle.autofillText).toContain("World Lock\n");
    expect(gunzipSync(bundle.autofillGzip).toString("utf8")).toBe(bundle.autofillText);

    // Round-trip decode using grow-items ItemsDat parser
    const decoded = new ItemsDat(Array.from(bundle.raw));
    await decoded.decode();
    expect(decoded.meta.version).toBe(18);
    expect(decoded.meta.itemCount).toBe(16580);
    expect(decoded.meta.items.get(2)?.name).toBe("Dirt");
    expect(decoded.meta.items.get(242)?.name).toBe("World Lock");
    expect(decoded.meta.items.get(16579)?.id).toBe(16579);
  });

  test("adapts outgoing v5.62 packets to ReGrowtopia 1.50 wire format", () => {
    const paths = resolveGtWebPaths();
    const bundle = getActiveItemsV18(buildGrowServerCacheDirs(paths))!;
    const guestCtx = { getItemsV18: () => bundle, isGuest: () => true };

    // 1. OnSuperMainStartAcceptLogonHrdxs47254722215a
    const superMain = Variant.from(
      { netID: -1 },
      "OnSuperMainStartAcceptLogonHrdxs47254722215a",
      841850115,
      "growserver-cache.netlify.app",
      "growtopia/",
      "anticheat",
      "proto=216|",
      1311347013,
    ).parse();
    const adaptedSuper = adaptOutgoingPacketForV150(superMain, guestCtx)!;
    const superArgs = parseVariantArgs(adaptedSuper)!;
    expect(superArgs[0]?.value).toBe("OnSuperMainStartAcceptLogonHrdxs47254722215a");
    expect(superArgs[1]?.value).toBe(bundle.hash >>> 0);
    expect(superArgs[2]?.value).toBe("localhost");
    expect(superArgs[3]?.value).toBe("cache/");
    expect(String(superArgs[5]?.value)).toContain("proto=209|");
    expect(String(superArgs[5]?.value)).toContain("reprotocol=3|");
    expect(superArgs[6]?.value).toBe("");

    // 2. OnSetBux i64 -> i32
    const bux = Variant.from("OnSetBux", int64(50000), int32(1), int32(0), [10, 0, 0]).parse();
    const adaptedBux = adaptOutgoingPacketForV150(bux, guestCtx)!;
    const buxArgs = parseVariantArgs(adaptedBux)!;
    expect(buxArgs[1]?.type).toBe(9);
    expect(buxArgs[1]?.value).toBe(50000);

    // 3. SetHasGrowID preserves guest mode
    const growId = Variant.from("SetHasGrowID", int32(1), "Guest_123", "tok").parse();
    const adaptedGrowId = adaptOutgoingPacketForV150(growId, guestCtx)!;
    const gidArgs = parseVariantArgs(adaptedGrowId)!;
    expect(gidArgs[1]?.value).toBe(0);
    expect(gidArgs[2]?.value).toBe("");

    // 4. Drops 5.47+ feature flags & Houston pricing
    expect(adaptOutgoingPacketForV150(Variant.from("OnSetFeatureEnableFlags", "AA==").parse(), guestCtx)).toBeNull();
    expect(adaptOutgoingPacketForV150(Variant.from("OnRequestHoustonPricing").parse(), guestCtx)).toBeNull();

    // 5. SEND_INVENTORY_STATE clears equipped flag bit 8
    const inv = Buffer.alloc(7 + 8);
    inv[0] = 1;
    inv.writeUInt32LE(20, 1);
    inv.writeUInt16LE(2, 5);
    inv.writeUInt16LE(18, 7);
    inv.writeUInt16LE(1 | (1 << 8), 9); // equipped
    inv.writeUInt16LE(48, 11);
    inv.writeUInt16LE(1 | (1 << 8), 13); // equipped
    const stripped = stripInventoryEquippedFlags(inv);
    expect(stripped[9]).toBe(1);
    expect(stripped[10]).toBe(0);
    expect(stripped[13]).toBe(1);
    expect(stripped[14]).toBe(0);

    // 6. SEND_MAP_DATA v0x19 -> v4 (with Sign -1 -> 0 and Lock 8-byte trailer stripped!)
    const world = new World(generateDefaultWorld("MAPV4TEST"));
    const signTile = world.getTileAt(10, 20)!;
    signTile.fg = 20; // Sign
    signTile.flags = TileFlags.TILEEXTRA;
    signTile.sign = { label: "Hello GrowServer" };

    const lockTile = world.getTileAt(12, 20)!;
    lockTile.fg = ITEM_ID.WORLD_LOCK;
    lockTile.flags = TileFlags.TILEEXTRA;
    lockTile.lock = { ownerPlayerId: 42, adminIds: [7] };
    lockTile.worldLockData = { minLevel: 5, bpm: 120 };

    const v25 = world.serialize();
    const v4 = convertWorldMapV25ToV4(v25);
    expect(v25.readUInt16LE(0)).toBe(0x19);
    expect(v4.readUInt16LE(0)).toBe(4);
    expect(v4.readUInt32LE(2)).toBe(0);
    // Removed: 5B header pad + 8B lock v0x19 tail + 12B pre-drop pad + 6B weather reserved = 31 bytes!
    expect(v25.length - v4.length).toBe(31);

    // Verify Sign single-tile trailer converted from -1 to 0
    const rawSign = Buffer.alloc(8 + 1 + 2 + 2 + 4);
    rawSign.writeUInt16LE(20, 0);
    rawSign.writeUInt16LE(TileFlags.TILEEXTRA, 6);
    rawSign[8] = 2;
    rawSign.writeUInt16LE(2, 9);
    rawSign.write("Hi", 11, "ascii");
    rawSign.writeInt32LE(-1, 13);
    const convSign = convertSingleTileV25ToV4(rawSign, 0, rawSign.length)!;
    expect(convSign.bytes.readUInt32LE(13)).toBe(0);

    // Default generated worlds match normal Growtopia without surface water tiles
    expect(world.data.blocks.some((b) => (b.flags & TileFlags.WATER) !== 0)).toBe(false);

    // v4 weather tail maps WEATHER_CLEAR (41) -> sunny sky (0) so ReGrowtopia 1.50 renders hills/clouds/sun
    expect(v4.readUInt16LE(v4.length - 6)).toBe(0);
    expect(v4.readUInt16LE(v4.length - 2)).toBe(0);

    // OnSetCurrentWeather(41) -> 0, while non-clear weather IDs (e.g. 2 = Night) pass through
    const clearWeatherTank = Variant.from("OnSetCurrentWeather", WEATHER_CLEAR).parse()!;
    const adaptedClearWeather = adaptOutgoingPacketForV150(clearWeatherTank, guestCtx)!;
    const clearArgs = parseVariantArgs(adaptedClearWeather)!;
    expect(clearArgs[0]?.value).toBe("OnSetCurrentWeather");
    expect(clearArgs[1]?.value).toBe(0);

    const nightWeatherTank = Variant.from("OnSetCurrentWeather", 2).parse()!;
    const adaptedNightWeather = adaptOutgoingPacketForV150(nightWeatherTank, guestCtx)!;
    const nightArgs = parseVariantArgs(adaptedNightWeather)!;
    expect(nightArgs[0]?.value).toBe("OnSetCurrentWeather");
    expect(nightArgs[1]?.value).toBe(2);

    // 7. SEND_ITEM_DATABASE_DATA swaps in v18 compressed buffer
    const itemTank = GameUpdatePacket.from({
      type: TANK_PACKET_TYPE.SEND_ITEM_DATABASE_DATA,
      netID: -1,
      flags: TANK_PACKET_FLAGS.EXTENDED_DATA,
      itemID: 123,
      extraDataLength: 3,
      extraData: [1, 2, 3],
    }).parse()!;
    const adaptedItemTank = adaptOutgoingPacketForV150(itemTank, guestCtx)!;
    expect(adaptedItemTank.readInt32LE(24)).toBe(bundle.raw.length);
    expect(adaptedItemTank.readUInt32LE(56)).toBe(bundle.compressed.length);
  });

  test("enet_codec.wasm range coder compresses and decompresses cleanly", () => {
    const sample = Buffer.from("Welcome to GrowServer! ".repeat(40), "utf8");
    const compressed = enetRangeCompress(sample);
    expect(compressed).not.toBeNull();
    expect(compressed!.length).toBeLessThan(sample.length);
    const restored = enetRangeDecompress(compressed!);
    expect(restored).toEqual(sample);
  });

  test("HTTP endpoints serve copied gt-localhost client, patched client.wasm, ranged client.data, and growserver-cache", async () => {
    const app = createWebApiApp();
    const paths = resolveGtWebPaths();
    const bundle = getActiveItemsV18(buildGrowServerCacheDirs(paths))!;

    // / returns copied gt-localhost index.html with COOP/COEP
    const home = await app.request("http://localhost/");
    expect(home.status).toBe(200);
    expect(home.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(home.headers.get("cross-origin-embedder-policy")).toBe("credentialless");
    const html = await home.text();
    expect(html).toContain("/server-config.js");
    expect(html).toContain("ModernSidebarHUD.js");
    expect(html).toContain("RmlUiEngine.js");

    // Iframe preview skips COOP/COEP so embedding works cleanly
    const iframeHome = await app.request("http://localhost/", {
      headers: { "sec-fetch-dest": "iframe" },
    });
    expect(iframeHome.status).toBe(200);
    expect(iframeHome.headers.get("cross-origin-opener-policy")).toBeNull();

    // /server-config.js exposes SERVER_CONFIG + matching SERVER_ITEMS_HASH
    const cfgRes = await app.request("http://localhost/server-config.js");
    expect(cfgRes.status).toBe(200);
    const cfgJs = await cfgRes.text();
    expect(cfgJs).toContain("globalThis.SERVER_CONFIG=");
    expect(cfgJs).toContain(`globalThis.SERVER_ITEMS_HASH=${bundle.hash >>> 0};`);

    // /api/client-readiness
    const readyRes = await app.request("http://localhost/api/client-readiness");
    expect(readyRes.status).toBe(200);
    const readyJson = (await readyRes.json()) as { ready: boolean; backend: string };
    expect(readyJson.ready).toBe(true);
    expect(readyJson.backend).toBe("GrowServer");

    // /growtopia/server_data.php
    const sdRes = await app.request("http://localhost/growtopia/server_data.php", { method: "POST" });
    expect(sdRes.status).toBe(200);
    const sdText = await sdRes.text();
    expect(sdText).toContain("type2|0");
    expect(sdText).toContain("RTENDMARKERBS1001");

    // /reEhtkssvWbhygankja.txt & /splashes.txt
    expect(await (await app.request("http://localhost/reEhtkssvWbhygankja.txt")).text()).toBe("1\n");
    expect(await (await app.request("http://localhost/splashes.txt")).text()).toContain("Welcome to ");

    // /WebLoaderData/enet_codec.wasm
    const codecRes = await app.request("http://localhost/WebLoaderData/enet_codec.wasm");
    expect(codecRes.status).toBe(200);
    expect(codecRes.headers.get("content-type")).toContain("application/wasm");

    // /client/client.wasm
    const wasmRes = await app.request("http://localhost/client/client.wasm");
    expect(wasmRes.status).toBe(200);
    const wasmBuf = new Uint8Array(await wasmRes.arrayBuffer());
    expect(wasmBuf.slice(0, 4)).toEqual(new Uint8Array([0x00, 0x61, 0x73, 0x6d]));

    // /client/client.data (HEAD + single range + cross-part boundary range)
    const pkg = resolveDataPackage(paths.partsDirs);
    if (pkg.mode === "parts") {
      const headRes = await app.request("http://localhost/client/client.data", { method: "HEAD" });
      expect(headRes.status).toBe(200);
      expect(Number(headRes.headers.get("content-length"))).toBe(pkg.size);

      const crossStart = PART_SIZE - 10;
      const crossEnd = PART_SIZE + 9;
      const rangeRes = await app.request("http://localhost/client/client.data", {
        headers: { range: `bytes=${crossStart}-${crossEnd}` },
      });
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get("content-range")).toBe(`bytes ${crossStart}-${crossEnd}/${pkg.size}`);
      expect((await rangeRes.arrayBuffer()).byteLength).toBe(20);
    }

    // /cache/items.dat matches v18 bundle
    const itemsRes = await app.request("http://localhost/cache/items.dat");
    expect(itemsRes.status).toBe(200);
    expect(itemsRes.headers.get("x-items-version")).toBe("18");
    expect(itemsRes.headers.get("x-items-hash")).toBe(String(bundle.hash >>> 0));

    // /cache/game/tiles_page1.rttex comes straight from growserver-cache
    const tileRes = await app.request("http://localhost/cache/game/tiles_page1.rttex");
    expect(tileRes.status).toBe(200);
    const tileDisk = readFileSync(join(paths.cdnCacheDir, "game", "tiles_page1.rttex"));
    expect((await tileRes.arrayBuffer()).byteLength).toBe(tileDisk.byteLength);

    // /cache/audio/mp3/about_theme.mp3 falls back to growserver-cache audio/ogg/about_theme.ogg
    const mp3Res = await app.request("http://localhost/cache/audio/mp3/about_theme.mp3");
    expect(mp3Res.status).toBe(200);
    expect(mp3Res.headers.get("content-type")).toBe("audio/ogg");
    const oggDisk = readFileSync(join(paths.cdnCacheDir, "audio", "ogg", "about_theme.ogg"));
    expect((await mp3Res.arrayBuffer()).byteLength).toBe(oggDisk.byteLength);

    // Path traversal blocked (both URL-normalized and single-encoded)
    const travRes = await app.request("http://localhost/cache/%2e%2e/%2e%2e/package.json");
    expect([400, 403, 404]).toContain(travRes.status);
    expect(await travRes.text()).not.toContain('"dependencies"');

    const travRes2 = await app.request("http://localhost/cache/game/..%5c..%5cpackage.json");
    expect([400, 403, 404]).toContain(travRes2.status);
    expect(await travRes2.text()).not.toContain('"dependencies"');

    // /api/autofill-items & /api/item-icon/2.png (Dirt PNG)
    const afRes = await app.request("http://localhost/api/autofill-items");
    expect(afRes.status).toBe(200);
    expect(await afRes.text()).toContain("World Lock");

    const iconRes = await app.request("http://localhost/api/item-icon/2.png");
    expect(iconRes.status).toBe(200);
    const iconBytes = new Uint8Array(await iconRes.arrayBuffer());
    expect(iconBytes.slice(0, 4)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  });

  test("live /enet guest logon, world join (v4 map), and real-time cross-play with native ENet player", async () => {
    const fakeGuest = makeFakeRecord(9001, "WebHero_482", "");
    spies.push(
      spyOn(AccountDB, "getByProvider").mockResolvedValue(undefined),
      spyOn(AccountDB, "create").mockResolvedValue({
        id: 1,
        player_id: fakeGuest.id,
        provider_id: "guest_device",
        account_id: "dev",
        password: null,
        access_token: null,
        refresh_token: null,
        expires_at: null,
        created_at: fakeGuest.created_at,
        updated_at: fakeGuest.updated_at,
      }),
      spyOn(PlayerDB, "exists").mockResolvedValue(false),
      spyOn(PlayerDB, "create").mockResolvedValue(fakeGuest),
      spyOn(PlayerDB, "getById").mockResolvedValue(fakeGuest),
      spyOn(PlayerDB, "updateLastSeen").mockResolvedValue(undefined),
      spyOn(PlayerDB, "updateById").mockResolvedValue(undefined),
      spyOn(PlayerDB, "saveProgress").mockResolvedValue(undefined),
    );

    const sharedWorld = new World(generateDefaultWorld("GTWEBTEST"));
    worldManager.worlds.set("GTWEBTEST", sharedWorld);
    spies.push(spyOn(worldManager, "save").mockResolvedValue(undefined));

    const gw = startWebSocketGateway({ port: 0, serverLabel: "gtweb-e2e", pingIntervalMs: 0 });
    gateways.push(gw);

    const client = new TestEnetClient();
    await client.connect(`ws://127.0.0.1:${gw.port}/enet?cid=test-device-abcdef123456`);

    try {
      // Wait for ENet VERIFY_CONNECT + Growtopia SERVER_HELLO
      await waitFor(() => client.verified && client.packets.some((p) => p.length >= 4 && p.readUInt32LE(0) === PACKET_TYPE.SERVER_HELLO));

      // Send ReGrowtopia 1.50 Guest logon packet
      client.sendReliable(
        encodeTextPacket(
          PACKET_TYPE.GENERIC_TEXT,
          "requestedName|WebHero",
          "protocol|209",
          "game_version|4.61",
          "fz|7132920",
          "rid|0123456789ABCDEF0123456789ABCDEF",
        ),
      );

      // Expect OnSuperMainStartAcceptLogon with proto=209 & cache/
      await waitFor(() =>
        client.packets.some((p) => parseVariantArgs(p)?.[0]?.value === "OnSuperMainStartAcceptLogonHrdxs47254722215a"),
      );
      const sm = client.packets.find((p) => parseVariantArgs(p)?.[0]?.value === "OnSuperMainStartAcceptLogonHrdxs47254722215a")!;
      const smArgs = parseVariantArgs(sm)!;
      expect(smArgs[2]?.value).toBe("localhost");
      expect(smArgs[3]?.value).toBe("cache/");

      // Send enter_game -> expect OnSetBux with INT32 (type 9) & SetHasGrowID(0)
      client.sendReliable(encodeTextPacket(PACKET_TYPE.GAME_MESSAGE, "action|enter_game"));
      await waitFor(() => client.packets.some((p) => parseVariantArgs(p)?.[0]?.value === "OnSetBux"));
      const buxPkt = client.packets.find((p) => parseVariantArgs(p)?.[0]?.value === "OnSetBux")!;
      const buxArgs = parseVariantArgs(buxPkt)!;
      expect(buxArgs[1]?.type).toBe(9);
      expect(buxArgs[1]?.value).toBe(1234);

      // Join shared world -> expect v4 SEND_MAP_DATA
      client.sendReliable(encodeTextPacket(PACKET_TYPE.GAME_MESSAGE, "action|join_request", "name|GTWEBTEST", "invitedWorld|0"));
      await waitFor(() =>
        client.packets.some((p) => p.length >= 60 && p.readUInt32LE(0) === PACKET_TYPE.GAME_PACKET && p[4] === TANK_PACKET_TYPE.SEND_MAP_DATA),
      );
      const mapPkt = client.packets.find((p) => p.length >= 60 && p.readUInt32LE(0) === PACKET_TYPE.GAME_PACKET && p[4] === TANK_PACKET_TYPE.SEND_MAP_DATA)!;
      const mapExt = mapPkt.subarray(60);
      expect(mapExt.readUInt16LE(0)).toBe(4); // ReGrowtopia 1.50 world v4!

      // Native ENet player joins the EXACT same world -> cross-play visibility!
      const enetFrames: Buffer[] = [];
      const nativePeer: TransportPeer = {
        id: 777,
        transport: "enet",
        ip: "127.0.0.1",
        send(payload: OutgoingPayload) {
          enetFrames.push(Buffer.from(payloadToBytes(payload)));
        },
        disconnect() {},
        disconnectNow() {},
        disconnectLater() {},
      };
      const nativePlayer = new Player(nativePeer, "enet-17091", 17091);
      nativePlayer.playerId = 9002;
      nativePlayer.tankIDName = "apkplayer";
      nativePlayer.displayName = "ApkPlayer";
      nativePlayer.addStateStatus(PlayerStateFlags.IN_GAME);
      nativePlayer.loadFromRecord(makeFakeRecord(9002, "ApkPlayer", "hash"));
      serverManager.registerPlayer(nativePlayer);
      await nativePlayer.enterWorld("GTWEBTEST");

      // Native ENet peer received v0x19 map (untouched!), while WASM peer saw ApkPlayer spawn!
      const nativeMap = enetFrames.find((p) => p.length >= 60 && p.readUInt32LE(0) === PACKET_TYPE.GAME_PACKET && p[4] === TANK_PACKET_TYPE.SEND_MAP_DATA)!;
      expect(nativeMap.subarray(60).readUInt16LE(0)).toBe(0x19);

      await waitFor(() =>
        client.packets.some((p) => {
          const a = parseVariantArgs(p);
          return a?.[0]?.value === "OnSpawn" && String(a[1]?.value ?? "").includes("ApkPlayer");
        }),
      );

      // Click native "Get a GrowID" pause button -> receives registration dialog
      client.sendReliable(encodeTextPacket(PACKET_TYPE.GAME_MESSAGE, "action|growid"));
      await waitFor(() =>
        client.packets.some((p) => {
          const a = parseVariantArgs(p);
          return a?.[0]?.value === "OnDialogRequest" && String(a[1]?.value ?? "").includes("gtweb_create_growid");
        }),
      );

      nativePlayer.leaveWorld(false);
      serverManager.unregisterPlayer(nativePlayer);
    } finally {
      client.close();
    }
  });

  test("live /enet GrowID logon validates password against GrowServer AccountDB/PlayerDB", async () => {
    const hash = await Bun.password.hash("secret123");
    const rec = makeFakeRecord(9100, "GrowHero", hash);
    spies.push(
      spyOn(PlayerDB, "getByName").mockImplementation(async (name) => (name === "growhero" ? rec : undefined)),
      spyOn(PlayerDB, "getById").mockResolvedValue(rec),
      spyOn(PlayerDB, "updateLastSeen").mockResolvedValue(undefined),
      spyOn(PlayerDB, "updateById").mockResolvedValue(undefined),
      spyOn(PlayerDB, "saveProgress").mockResolvedValue(undefined),
      spyOn(AccountDB, "getByProvider").mockResolvedValue({
        id: 2,
        player_id: rec.id,
        provider_id: "credential",
        account_id: "growhero",
        password: hash,
        access_token: null,
        refresh_token: null,
        expires_at: null,
        created_at: rec.created_at,
        updated_at: rec.updated_at,
      }),
    );

    const gw = startWebSocketGateway({ port: 0, serverLabel: "gtweb-auth", pingIntervalMs: 0 });
    gateways.push(gw);

    // 1. Wrong password -> logon_fail
    const bad = new TestEnetClient();
    await bad.connect(`ws://127.0.0.1:${gw.port}/enet?cid=auth-bad-device-1234`);
    try {
      await waitFor(() => bad.verified && bad.packets.some((p) => p.readUInt32LE(0) === PACKET_TYPE.SERVER_HELLO));
      bad.sendReliable(
        encodeTextPacket(PACKET_TYPE.GENERIC_TEXT, "tankIDName|GrowHero", "tankIDPass|wrongpass", "protocol|209"),
      );
      await waitFor(() =>
        bad.packets.some(
          (p) => p.readUInt32LE(0) === PACKET_TYPE.GAME_MESSAGE && p.subarray(4).toString("utf8").includes("action|logon_fail"),
        ),
      );
    } finally {
      bad.close();
    }

    // 2. Correct password -> SetHasGrowID(1, "GrowHero", ...) + OnSuperMainStartAcceptLogon
    const good = new TestEnetClient();
    await good.connect(`ws://127.0.0.1:${gw.port}/enet?cid=auth-good-device-1234`);
    try {
      await waitFor(() => good.verified && good.packets.some((p) => p.readUInt32LE(0) === PACKET_TYPE.SERVER_HELLO));
      good.sendReliable(
        encodeTextPacket(PACKET_TYPE.GENERIC_TEXT, "tankIDName|GrowHero", "tankIDPass|secret123", "protocol|209"),
      );
      await waitFor(() =>
        good.packets.some((p) => parseVariantArgs(p)?.[0]?.value === "OnSuperMainStartAcceptLogonHrdxs47254722215a"),
      );
      const gid = good.packets.find((p) => parseVariantArgs(p)?.[0]?.value === "SetHasGrowID")!;
      const gidArgs = parseVariantArgs(gid)!;
      expect(gidArgs[1]?.value).toBe(1);
      expect(gidArgs[2]?.value).toBe("GrowHero");
    } finally {
      good.close();
    }
  });

  test("live /enet decodes XOR-encoded ReGrowtopia 1.50 WASM logon and enter_game packets", async () => {
    const xorEncode = (plain: Buffer): Buffer => {
      const key = Buffer.from("-_-.PAWG69420.-_-", "ascii");
      const out = Buffer.allocUnsafe(plain.length);
      for (let i = 0; i < plain.length; i++) {
        out[i] = plain[i]! ^ key[i % key.length]!;
      }
      return out;
    };

    const rec = makeFakeRecord(9200, "WasmXor_101", "");
    spies.push(
      spyOn(AccountDB, "getByProvider").mockResolvedValue(undefined),
      spyOn(AccountDB, "create").mockResolvedValue({
        id: 3,
        player_id: rec.id,
        provider_id: "guest_device",
        account_id: "xor-dev",
        password: null,
        access_token: null,
        refresh_token: null,
        expires_at: null,
        created_at: rec.created_at,
        updated_at: rec.updated_at,
      }),
      spyOn(PlayerDB, "exists").mockResolvedValue(false),
      spyOn(PlayerDB, "create").mockResolvedValue(rec),
      spyOn(PlayerDB, "getById").mockResolvedValue(rec),
      spyOn(PlayerDB, "updateLastSeen").mockResolvedValue(undefined),
      spyOn(PlayerDB, "updateById").mockResolvedValue(undefined),
      spyOn(PlayerDB, "saveProgress").mockResolvedValue(undefined),
    );

    const gw = startWebSocketGateway({ port: 0, serverLabel: "gtweb-xor", pingIntervalMs: 0 });
    gateways.push(gw);

    const client = new TestEnetClient();
    await client.connect(`ws://127.0.0.1:${gw.port}/enet?cid=xor-device-987654`);
    try {
      await waitFor(() => client.verified && client.packets.some((p) => p.readUInt32LE(0) === PACKET_TYPE.SERVER_HELLO));

      // Include a non-zero trailing byte like Emscripten SendPacket Func #1769
      const rawLogon = Buffer.from(encodeTextPacket(PACKET_TYPE.GENERIC_TEXT, "requestedName|WasmXor", "protocol|209"));
      rawLogon[rawLogon.length - 1] = 0x7f;
      client.sendReliable(xorEncode(rawLogon));

      await waitFor(() =>
        client.packets.some((p) => parseVariantArgs(p)?.[0]?.value === "OnSuperMainStartAcceptLogonHrdxs47254722215a"),
      );

      const rawEnter = Buffer.from(encodeTextPacket(PACKET_TYPE.GAME_MESSAGE, "action|enter_game"));
      rawEnter[rawEnter.length - 1] = 0x55;
      client.sendReliable(xorEncode(rawEnter));

      await waitFor(() =>
        client.packets.some((p) => parseVariantArgs(p)?.[0]?.value === "OnRequestWorldSelectMenu"),
      );
    } finally {
      client.close();
    }
  });
});
