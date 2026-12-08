import { PACKET_TYPE, TANK_PACKET_FLAGS, TANK_PACKET_TYPE } from "../../constants";
import { payloadToBytes, type OutgoingPayload, type TransportKind, type TransportPeer } from "../../game/network/transport";
import { TileFlags, WEATHER_CLEAR, WORLD_DATA_VERSION } from "../../game/world/constants";
import type { ENetServerPeer } from "./enet-peer";
import type { ItemsV18Bundle } from "./items-v18";

const TANK_TOTAL_HEADER = 60; // 4-byte packetType + 56-byte GameUpdatePacket header
const V150_WORLD_VERSION = 4;
const V150_SETTINGS =
  "proto=209|choosemusic=audio/mp3/about_theme.mp3|activeholiday=0|wing_week_day=0|server_tick=1000|clash_active=0|drop_lavacheck_faster=1|isPayingUser=1|usingStoreNavigation=1|enableInventoryTab=1|bigBackpack=1|reprotocol=3|";
const V150_ANTICHEAT = "cc.cz.madkite.freedom org.aqua.gg";

const CREATIVE_WASM_XOR_KEY = Buffer.from("-_-.PAWG69420.-_-", "ascii");
const VANILLA_GT_XOR_KEY = Buffer.from("PBG892FXX982ABC*\0", "ascii");
const CREATIVE_HDR_MASK = CREATIVE_WASM_XOR_KEY.readUInt32LE(0);
const VANILLA_HDR_MASK = VANILLA_GT_XOR_KEY.readUInt32LE(0);

function isSupportedClientPacketType(t: number): boolean {
  return (
    t === PACKET_TYPE.GENERIC_TEXT ||
    t === PACKET_TYPE.GAME_MESSAGE ||
    t === PACKET_TYPE.GAME_PACKET
  );
}

function xorDecodeWithKey(src: Buffer, key: Buffer): Buffer {
  const out = Buffer.allocUnsafe(src.length);
  const klen = key.length;
  for (let i = 0; i < src.length; i++) {
    out[i] = src[i]! ^ key[i % klen]!;
  }
  return out;
}

/**
 * Decodes an incoming ReGrowtopia 1.50 WASM packet (`SendPacket` / `SendPacketRaw`
 * XOR-encoded with `"-_-.PAWG69420.-_-"`, vanilla `"PBG892FXX982ABC*\0"`, or plaintext)
 * and zeroes the uninitialized trailing byte on text packets (`Func #1769` quirk).
 */
export function decodeGtWasmClientPayload(rawPayload: Uint8Array): Buffer | null {
  const src = Buffer.isBuffer(rawPayload)
    ? rawPayload
    : Buffer.from(rawPayload.buffer, rawPayload.byteOffset, rawPayload.byteLength);
  if (src.length < 4) return null;

  const rawHdr = src.readUInt32LE(0);
  let decoded: Buffer | null = null;
  if (isSupportedClientPacketType(rawHdr)) {
    decoded = Buffer.from(src);
  } else if (isSupportedClientPacketType((rawHdr ^ CREATIVE_HDR_MASK) >>> 0)) {
    decoded = xorDecodeWithKey(src, CREATIVE_WASM_XOR_KEY);
  } else if (isSupportedClientPacketType((rawHdr ^ VANILLA_HDR_MASK) >>> 0)) {
    decoded = xorDecodeWithKey(src, VANILLA_GT_XOR_KEY);
  }

  if (!decoded) return null;
  const msgType = decoded.readUInt32LE(0);
  if (
    (msgType === PACKET_TYPE.GENERIC_TEXT || msgType === PACKET_TYPE.GAME_MESSAGE) &&
    decoded.length >= 5
  ) {
    decoded[decoded.length - 1] = 0;
  }
  return decoded;
}

const I32_MIN = -2147483648n;
const I32_MAX = 2147483647n;

const VAR_FLOAT_1 = 1;
const VAR_STRING = 2;
const VAR_FLOAT_2 = 3;
const VAR_FLOAT_3 = 4;
const VAR_UINT32 = 5;
const VAR_INT32 = 9;
const VAR_INT64 = 10;

interface RawVariantArg {
  index: number;
  type: number;
  data: Buffer;
}

export interface V150AdapterContext {
  getItemsV18: () => ItemsV18Bundle | null;
  isGuest: () => boolean;
}

function parseVariantList(ext: Buffer): RawVariantArg[] | null {
  if (ext.length < 1) return null;
  const count = ext[0] ?? 0;
  let pos = 1;
  const args: RawVariantArg[] = [];
  for (let i = 0; i < count; i++) {
    if (pos + 2 > ext.length) return null;
    const index = ext[pos] ?? i;
    const type = ext[pos + 1] ?? 0;
    pos += 2;
    let len = 0;
    switch (type) {
      case VAR_FLOAT_1:
      case VAR_UINT32:
      case VAR_INT32:
        len = 4;
        break;
      case VAR_FLOAT_2:
      case VAR_INT64:
        len = 8;
        break;
      case VAR_FLOAT_3:
        len = 12;
        break;
      case VAR_STRING: {
        if (pos + 4 > ext.length) return null;
        const slen = ext.readUInt32LE(pos);
        len = 4 + slen;
        break;
      }
      default:
        return null;
    }
    if (pos + len > ext.length) return null;
    args.push({ index, type, data: ext.subarray(pos, pos + len) });
    pos += len;
  }
  return args;
}

function encodeVariantList(args: RawVariantArg[]): Buffer {
  let total = 1;
  for (const a of args) total += 2 + a.data.length;
  const out = Buffer.allocUnsafe(total);
  out[0] = args.length & 0xff;
  let pos = 1;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    out[pos] = i & 0xff;
    out[pos + 1] = a.type & 0xff;
    pos += 2;
    a.data.copy(out, pos);
    pos += a.data.length;
  }
  return out;
}

function variantStringArg(index: number, text: string): RawVariantArg {
  const bytes = Buffer.from(text, "utf8");
  const data = Buffer.allocUnsafe(4 + bytes.length);
  data.writeUInt32LE(bytes.length >>> 0, 0);
  bytes.copy(data, 4);
  return { index, type: VAR_STRING, data };
}

function variantU32Arg(index: number, value: number): RawVariantArg {
  const data = Buffer.allocUnsafe(4);
  data.writeUInt32LE(value >>> 0, 0);
  return { index, type: VAR_UINT32, data };
}

function variantI32Arg(index: number, value: number): RawVariantArg {
  const data = Buffer.allocUnsafe(4);
  data.writeInt32LE(value | 0, 0);
  return { index, type: VAR_INT32, data };
}

function rebuildTankWithExtra(tankHeader60: Buffer, extra: Buffer, itemIdOverride?: number): Buffer {
  const out = Buffer.allocUnsafe(TANK_TOTAL_HEADER + extra.length);
  tankHeader60.copy(out, 0, 0, TANK_TOTAL_HEADER);
  out.writeUInt32LE((out.readUInt32LE(16) | TANK_PACKET_FLAGS.EXTENDED_DATA) >>> 0, 16);
  if (itemIdOverride !== undefined) {
    out.writeInt32LE(itemIdOverride | 0, 24);
  }
  out.writeUInt32LE(extra.length >>> 0, 56);
  extra.copy(out, TANK_TOTAL_HEADER);
  return out;
}

/** Measures the byte length of a GrowServer v0x19 tile extra payload starting at `offset` (inclusive of type byte). */
function measureTileExtraV25(buf: Buffer, offset: number): number | null {
  if (offset >= buf.length) return null;
  const type = buf[offset] ?? 0;
  let pos = offset + 1;

  const skipStr = (): boolean => {
    if (pos + 2 > buf.length) return false;
    const len = buf.readUInt16LE(pos);
    pos += 2 + len;
    return pos <= buf.length;
  };
  const skip = (n: number): boolean => {
    pos += n;
    return pos <= buf.length;
  };

  switch (type) {
    case 0: // none
      return 1;
    case 1: // door: str + u8
      return skipStr() && skip(1) ? pos - offset : null;
    case 2: // sign / mailbox / bulletin / donation / camera: str + i32
      return skipStr() && skip(4) ? pos - offset : null;
    case 3: { // lock: u8 settings + u32 owner + u32 count + count*u32 + v0x19 8B tail
      if (!skip(5)) return null;
      if (pos + 4 > buf.length) return null;
      const count = buf.readUInt32LE(pos);
      pos += 4;
      const tailLen = WORLD_DATA_VERSION >= 0x19 ? 8 : (WORLD_DATA_VERSION > 12 ? 8 : WORLD_DATA_VERSION > 11 ? 4 : 0);
      return skip(count * 4 + tailLen) ? pos - offset : null;
    }
    case 4: // seed: u32 age + u8 fruit
      return skip(5) ? pos - offset : null;
    case 8: // dice: u8 symbol
      return skip(1) ? pos - offset : null;
    case 9: // provider: u32 age
      return skip(4) ? pos - offset : null;
    case 10: // achievement: u32 owner + u8 achievement
      return skip(5) ? pos - offset : null;
    case 11: // heart monitor: u32 playerId + str ownerName
      return skip(4) && skipStr() ? pos - offset : null;
    case 14: // mannequin: str + u8 + u32 + 9*u16
      return skipStr() && skip(1 + 4 + 18) ? pos - offset : null;
    case 15: // magic egg: u32
      return skip(4) ? pos - offset : null;
    case 16: // game block / crystal / misc: u8
      return skip(1) ? pos - offset : null;
    case 18: // xenonite: u8 + u32
      return skip(5) ? pos - offset : null;
    case 19: // dressup: 9*u16
      return skip(18) ? pos - offset : null;
    case 20: // crystal: str
      return skipStr() ? pos - offset : null;
    case 21: // burglar: str + u32 + u8
      return skipStr() && skip(5) ? pos - offset : null;
    case 22: // spotlight: 0
      return 1;
    case 23: // display block: u32
      return skip(4) ? pos - offset : null;
    case 24: // vending: u32 itemId + i32 price
      return skip(8) ? pos - offset : null;
    case 25: { // fishtank: u8 flags + u32 count + count*u32
      if (!skip(1) || pos + 4 > buf.length) return null;
      const count = buf.readUInt32LE(pos);
      pos += 4;
      return skip(count * 4) ? pos - offset : null;
    }
    case 26: // solar: u8 + u32
      return skip(5) ? pos - offset : null;
    case 27: // forge: u32
      return skip(4) ? pos - offset : null;
    case 28: // giving tree: u16 + u32
      return skip(6) ? pos - offset : null;
    case 30: // steam organ: u8 + u32
      return skip(5) ? pos - offset : null;
    case 31: // tamagotchi: u8 + str + 12 + u8 + 16
      return skip(1) && skipStr() && skip(29) ? pos - offset : null;
    case 33: // flag: str
      return skipStr() ? pos - offset : null;
    case 34: // lobster trap: 0
      return 1;
    case 35: // art canvas: u32 + str
      return skip(4) && skipStr() ? pos - offset : null;
    case 36: // battle cage: str + 12
      return skipStr() && skip(12) ? pos - offset : null;
    case 37: // pet trainer: str + 8
      return skipStr() && skip(8) ? pos - offset : null;
    case 38: // steam engine: u32
      return skip(4) ? pos - offset : null;
    case 39: // lockbot: u32
      return skip(4) ? pos - offset : null;
    case 40: // weather special: u32
      return skip(4) ? pos - offset : null;
    case 41: // spirit storage: u32
      return skip(4) ? pos - offset : null;
    case 42: // data bedrock: 21 bytes
      return skip(21) ? pos - offset : null;
    case 43: // display shelf: 16 bytes
      return skip(16) ? pos - offset : null;
    case 44: { // vip entrance: u8 + u32 owner + u32 count + count*u32
      if (!skip(5) || pos + 4 > buf.length) return null;
      const count = buf.readUInt32LE(pos);
      pos += 4;
      return skip(count * 4) ? pos - offset : null;
    }
    case 45: // challenge timer: 0
      return 1;
    case 47: // fish mount: str + 5
      return skipStr() && skip(5) ? pos - offset : null;
    case 49: // weather special 2: u32 + u32 + u8
      return skip(9) ? pos - offset : null;
    case 50: // fossil prep: u32
      return skip(4) ? pos - offset : null;
    case 51: // dna machine: 0
      return 1;
    case 52: // blaster: 0
      return 1;
    case 53: // chemtank: 8
      return skip(8) ? pos - offset : null;
    case 54: { // storage: u16 byteLen + payload
      if (pos + 2 > buf.length) return null;
      const byteLen = buf.readUInt16LE(pos);
      pos += 2;
      return skip(byteLen) ? pos - offset : null;
    }
    case 55: { // oven: u32 temp + u32 count + count*u32 + 12
      if (!skip(4) || pos + 4 > buf.length) return null;
      const count = buf.readUInt32LE(pos);
      pos += 4;
      return skip(count * 4 + 12) ? pos - offset : null;
    }
    case 56: // super music: str + 4
      return skipStr() && skip(4) ? pos - offset : null;
    case 57: // geiger charger: u32
      return skip(4) ? pos - offset : null;
    case 58: // adventure reset: 0
      return 1;
    case 59: // tomb robber: 0
      return 1;
    case 60: // faction: 5
      return skip(5) ? pos - offset : null;
    case 61: // training port / fishgotchi: 35
      return skip(35) ? pos - offset : null;
    case 62: // magplant / item sucker: 14
      return skip(14) ? pos - offset : null;
    case 63: // robot: 12
      return skip(12) ? pos - offset : null;
    case 66: // growscan / stats block: u8
      return skip(1) ? pos - offset : null;
    case 67: // field node: 8
      return skip(8) ? pos - offset : null;
    case 68: // ouija board: 12
      return skip(12) ? pos - offset : null;
    case 72: // lightning if on: 12
      return skip(12) ? pos - offset : null;
    case 73: // phased block: 4
      return skip(4) ? pos - offset : null;
    case 74: // password storage: 0
      return 1;
    case 77: { // weather infinity: u32 cycle + u32 count + count*u32
      if (!skip(4) || pos + 4 > buf.length) return null;
      const count = buf.readUInt32LE(pos);
      pos += 4;
      return skip(count * 4) ? pos - offset : null;
    }
    case 80: // krankens block: 8
      return skip(8) ? pos - offset : null;
    case 81: { // friends entrance: u32 owner + u16 + u16 count + count*u32
      if (!skip(6) || pos + 2 > buf.length) return null;
      const count = buf.readUInt16LE(pos);
      pos += 2;
      return skip(count * 4) ? pos - offset : null;
    }
    default:
      return null;
  }
}

/**
 * Converts one serialized GrowServer v0x19 tile into ReGrowtopia 1.50 (world v4) layout:
 * - Sign (extraType 2): zeros the 4-byte `-1` trailer (`upstream.wasm` traps on `-1`).
 * - Lock (extraType 3): strips the 8 trailing v0x19 bytes (`minLevel` + pad + `bpm`) and clears `LOCKED` self-bit.
 * - Xenonite (`fg === 2072`, extraType 18): clears `TILEEXTRA` and writes the single `0x00` byte expected by Func #2458.
 */
export function convertSingleTileV25ToV4(
  buf: Buffer,
  offset: number,
  explicitEnd?: number,
): { bytes: Buffer; nextOffset: number } | null {
  if (offset + 8 > buf.length) return null;
  const fg = buf.readUInt16LE(offset);
  const bg = buf.readUInt16LE(offset + 2);
  const parentIndex = buf.readUInt16LE(offset + 4);
  const flags = buf.readUInt16LE(offset + 6);
  const hasChildLock = (flags & TileFlags.LOCKED) !== 0;
  const hdrLen = hasChildLock ? 10 : 8;
  if (offset + hdrLen > buf.length) return null;

  const hasExtra = (flags & TileFlags.TILEEXTRA) !== 0;
  if (!hasExtra) {
    // ReGrowtopia 1.50 reads 1 zero byte for Xenonite even without TILEEXTRA
    if (fg === 2072) {
      const out = Buffer.allocUnsafe(hdrLen + 1);
      buf.copy(out, 0, offset, offset + hdrLen);
      out[hdrLen] = 0;
      return { bytes: out, nextOffset: offset + hdrLen };
    }
    return {
      bytes: buf.subarray(offset, offset + hdrLen),
      nextOffset: offset + hdrLen,
    };
  }

  const extraStart = offset + hdrLen;
  const measured =
    explicitEnd !== undefined
      ? explicitEnd - extraStart
      : measureTileExtraV25(buf, extraStart);
  if (measured === null || measured <= 0 || extraStart + measured > buf.length) {
    return null;
  }

  const nextOffset = extraStart + measured;
  const extraType = buf[extraStart] ?? 0;

  if (extraType === 2 && measured >= 7) {
    // Sign-like: zero the trailing 4-byte sign ID (`-1` causes OOB trap in 1.50 WASM)
    const out = Buffer.from(buf.subarray(offset, nextOffset));
    const labelLen = out.readUInt16LE(hdrLen + 1);
    const trailerOff = hdrLen + 3 + labelLen;
    if (trailerOff + 4 <= out.length) {
      out.writeUInt32LE(0, trailerOff);
    }
    return { bytes: out, nextOffset };
  }

  if (extraType === 3 && measured >= 10) {
    // Lock: drop v0x19 8-byte trailer and ensure lock tile does not carry self-LOCKED header extra
    const accessCount = buf.readUInt32LE(extraStart + 6);
    const v4ExtraLen = 10 + accessCount * 4;
    if (v4ExtraLen <= measured) {
      const cleanFlags = (flags & ~TileFlags.LOCKED) | TileFlags.TILEEXTRA;
      const out = Buffer.allocUnsafe(8 + v4ExtraLen);
      out.writeUInt16LE(fg, 0);
      out.writeUInt16LE(bg, 2);
      out.writeUInt16LE(parentIndex, 4);
      out.writeUInt16LE(cleanFlags, 6);
      buf.copy(out, 8, extraStart, extraStart + v4ExtraLen);
      return { bytes: out, nextOffset };
    }
  }

  if (fg === 2072 && extraType === 18) {
    const cleanFlags = flags & ~TileFlags.TILEEXTRA;
    const out = Buffer.allocUnsafe(hdrLen + 1);
    buf.copy(out, 0, offset, offset + hdrLen);
    out.writeUInt16LE(cleanFlags, 6);
    out[hdrLen] = 0;
    return { bytes: out, nextOffset };
  }

  return {
    bytes: buf.subarray(offset, nextOffset),
    nextOffset,
  };
}

/**
 * Rewrites a GrowServer `SEND_MAP_DATA` extended payload (`WORLD_DATA_VERSION = 0x19`)
 * into ReGrowtopia 1.50's world v4 wire layout:
 * - `version = 4`, `flags = 0`
 * - removes the 5-byte padding after `tileCount`
 * - converts each tile's extra data (signs, locks, xenonite)
 * - removes the 12-byte padding before `dropped.count`
 * - trims the 6 reserved trailing weather bytes (`u16 weather, u16 0, u16 weather`)
 */
export function convertWorldMapV25ToV4(ext: Buffer): Buffer {
  if (ext.length < 22) return ext;
  const srcVersion = ext.readUInt16LE(0);
  if (srcVersion <= V150_WORLD_VERSION) return ext;

  const nameLen = ext.readUInt16LE(6);
  const dimsOff = 8 + nameLen;
  if (dimsOff + 17 > ext.length) return ext;

  const width = ext.readUInt32LE(dimsOff);
  const height = ext.readUInt32LE(dimsOff + 4);
  const tileCount = ext.readUInt32LE(dimsOff + 8);
  const tilesStart = dimsOff + 12 + 5; // skip 5-byte v0x19 header padding

  const outHeader = Buffer.allocUnsafe(dimsOff + 12);
  outHeader.writeUInt16LE(V150_WORLD_VERSION, 0);
  outHeader.writeUInt32LE(0, 2);
  outHeader.writeUInt16LE(nameLen, 6);
  ext.copy(outHeader, 8, 8, 8 + nameLen);
  outHeader.writeUInt32LE(width, dimsOff);
  outHeader.writeUInt32LE(height, dimsOff + 4);
  outHeader.writeUInt32LE(tileCount, dimsOff + 8);

  const chunks: Buffer[] = [outHeader];
  let pos = tilesStart;
  for (let i = 0; i < tileCount; i++) {
    const converted = convertSingleTileV25ToV4(ext, pos);
    if (!converted) {
      // Bail safely rather than emitting corrupted map bounds
      return ext;
    }
    chunks.push(converted.bytes);
    pos = converted.nextOffset;
  }

  // Skip GrowServer's 12-byte pre-drop zero padding
  if (pos + 12 + 8 > ext.length) return ext;
  pos += 12;

  const dropCount = ext.readUInt32LE(pos);
  const dropsBytes = 8 + dropCount * 16;
  if (pos + dropsBytes > ext.length) return ext;
  chunks.push(ext.subarray(pos, pos + dropsBytes));
  pos += dropsBytes;

  // Weather tail: v4 expects 6 bytes (baseWeather u16, 0 u16, activeWeather u16)
  const weatherTail = Buffer.alloc(6);
  if (pos + 6 <= ext.length) {
    weatherTail.writeUInt16LE(mapWeatherIdForV150(ext.readUInt16LE(pos)) & 0xffff, 0);
    weatherTail.writeUInt16LE(0, 2);
    weatherTail.writeUInt16LE(mapWeatherIdForV150(ext.readUInt16LE(pos + 4)) & 0xffff, 4);
  }
  chunks.push(weatherTail);

  return Buffer.concat(chunks);
}

/**
 * ReGrowtopia 1.50 (proto=209) renders GrowServer's `WEATHER_CLEAR` (41) as a
 * blank cyan sky with falling dirt blocks; classic sunny sky is weather `0`.
 */
export function mapWeatherIdForV150(weatherId: number): number {
  return weatherId === WEATHER_CLEAR ? 0 : weatherId;
}

/** Converts a `SEND_TILE_UPDATE_DATA_MULTIPLE` extended payload from v0x19 to v4 tiles. */
export function convertTileUpdateMultipleV25ToV4(ext: Buffer): Buffer {
  const chunks: Buffer[] = [];
  let pos = 0;
  while (pos + 4 <= ext.length) {
    const x = ext.readUInt32LE(pos);
    if (x === 0xffffffff) {
      chunks.push(ext.subarray(pos, pos + 4));
      return Buffer.concat(chunks);
    }
    if (pos + 8 > ext.length) return ext;
    chunks.push(ext.subarray(pos, pos + 8));
    pos += 8;
    const converted = convertSingleTileV25ToV4(ext, pos);
    if (!converted) return ext;
    chunks.push(converted.bytes);
    pos = converted.nextOffset;
  }
  return Buffer.concat(chunks);
}

/**
 * Clears the equipped flag byte (`ext[off + 3] = 0`) in `SEND_INVENTORY_STATE`.
 * ReGrowtopia 1.50's `OnSetClothing` XOR-toggles `invSlot->flags ^= 1` right after,
 * so sending bit 0 already set causes worn clothes to unequip themselves on join.
 */
export function stripInventoryEquippedFlags(ext: Buffer): Buffer {
  if (ext.length < 7) return ext;
  const count = ext.readUInt16LE(5);
  if (7 + count * 4 > ext.length) return ext;
  const out = Buffer.from(ext);
  for (let i = 0; i < count; i++) {
    out[7 + i * 4 + 3] = 0;
  }
  return out;
}

function adaptVariantCallForV150(tank: Buffer, ctx: V150AdapterContext): Buffer | null {
  const extLen = tank.readUInt32LE(56);
  if (TANK_TOTAL_HEADER + extLen > tank.length) return tank;
  const ext = tank.subarray(TANK_TOTAL_HEADER, TANK_TOTAL_HEADER + extLen);
  const args = parseVariantList(ext);
  if (!args || args.length === 0) return tank;

  const first = args[0]!;
  if (first.type !== VAR_STRING || first.data.length < 4) return tank;
  const nameLen = first.data.readUInt32LE(0);
  const fnName = first.data.toString("utf8", 4, 4 + nameLen);

  switch (fnName) {
    case "OnSuperMainStartAcceptLogonHrdxs47254722215a": {
      const itemsV18 = ctx.getItemsV18();
      const v18Hash = itemsV18 ? itemsV18.hash >>> 0 : (args[1]?.data.length === 4 ? args[1].data.readUInt32LE(0) : 0);
      const rebuilt = encodeVariantList([
        variantStringArg(0, "OnSuperMainStartAcceptLogonHrdxs47254722215a"),
        variantU32Arg(1, v18Hash),
        variantStringArg(2, "localhost"),
        variantStringArg(3, "cache/"),
        variantStringArg(4, V150_ANTICHEAT),
        variantStringArg(5, V150_SETTINGS),
        variantStringArg(6, ""),
      ]);
      return rebuildTankWithExtra(tank, rebuilt);
    }

    case "OnSetBux": {
      const gemsArg = args[1];
      if (!gemsArg) return tank;
      if (gemsArg.type === VAR_INT64 && gemsArg.data.length === 8) {
        let val = gemsArg.data.readBigInt64LE(0);
        if (val < I32_MIN) val = I32_MIN;
        if (val > I32_MAX) val = I32_MAX;
        const patchedArgs = [...args];
        patchedArgs[1] = variantI32Arg(1, Number(val));
        return rebuildTankWithExtra(tank, encodeVariantList(patchedArgs));
      }
      return tank;
    }

    case "SetHasGrowID": {
      if (ctx.isGuest()) {
        const patched = encodeVariantList([
          variantStringArg(0, "SetHasGrowID"),
          variantI32Arg(1, 0),
          variantStringArg(2, ""),
          variantStringArg(3, ""),
        ]);
        return rebuildTankWithExtra(tank, patched);
      }
      return tank;
    }

    case "OnSetCurrentWeather": {
      const wArg = args[1];
      if (wArg && (wArg.type === VAR_INT32 || wArg.type === VAR_UINT32) && wArg.data.length === 4) {
        const rawId = wArg.type === VAR_UINT32 ? wArg.data.readUInt32LE(0) : wArg.data.readInt32LE(0);
        const mappedId = mapWeatherIdForV150(rawId);
        if (mappedId !== rawId) {
          const patchedArgs = [...args];
          patchedArgs[1] = variantI32Arg(1, mappedId);
          return rebuildTankWithExtra(tank, encodeVariantList(patchedArgs));
        }
      }
      return tank;
    }

    case "OnSetFeatureEnableFlags":
    case "OnRequestHoustonPricing":
      // 5.47+ variants absent from proto 209 (ReGrowtopia 1.50)
      return null;

    default:
      return tank;
  }
}

/**
 * Adapts a single outgoing GrowServer packet (`v5.62`) into the exact wire format
 * expected by `ReGrowtopia-1.50.wasm` (`proto=209`, `items.dat v18`, world `v4`).
 * Returns `null` when a 5.47+ packet should be omitted for 1.50 clients.
 */
export function adaptOutgoingPacketForV150(raw: Uint8Array, ctx: V150AdapterContext): Buffer | null {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (buf.length < 4) return buf;

  const packetType = buf.readUInt32LE(0);
  if (packetType !== PACKET_TYPE.GAME_PACKET || buf.length < TANK_TOTAL_HEADER) {
    return buf;
  }

  const tankType = buf[4] ?? 0;
  const extLen = buf.readUInt32LE(56);

  switch (tankType) {
    case TANK_PACKET_TYPE.CALL_FUNCTION:
      return adaptVariantCallForV150(buf, ctx);

    case TANK_PACKET_TYPE.SEND_ITEM_DATABASE_DATA: {
      const itemsV18 = ctx.getItemsV18();
      if (!itemsV18) return buf;
      return rebuildTankWithExtra(buf, itemsV18.compressed, itemsV18.raw.length);
    }

    case TANK_PACKET_TYPE.SEND_INVENTORY_STATE: {
      if (TANK_TOTAL_HEADER + extLen > buf.length) return buf;
      const ext = buf.subarray(TANK_TOTAL_HEADER, TANK_TOTAL_HEADER + extLen);
      return rebuildTankWithExtra(buf, stripInventoryEquippedFlags(ext));
    }

    case TANK_PACKET_TYPE.SEND_MAP_DATA: {
      if (TANK_TOTAL_HEADER + extLen > buf.length) return buf;
      const ext = buf.subarray(TANK_TOTAL_HEADER, TANK_TOTAL_HEADER + extLen);
      return rebuildTankWithExtra(buf, convertWorldMapV25ToV4(ext));
    }

    case TANK_PACKET_TYPE.SEND_TILE_UPDATE_DATA: {
      if (TANK_TOTAL_HEADER + extLen > buf.length || extLen < 8) return buf;
      const ext = buf.subarray(TANK_TOTAL_HEADER, TANK_TOTAL_HEADER + extLen);
      const converted = convertSingleTileV25ToV4(ext, 0, ext.length);
      if (!converted) return buf;
      return rebuildTankWithExtra(buf, converted.bytes);
    }

    case TANK_PACKET_TYPE.SEND_TILE_UPDATE_DATA_MULTIPLE: {
      if (TANK_TOTAL_HEADER + extLen > buf.length || extLen < 4) return buf;
      const ext = buf.subarray(TANK_TOTAL_HEADER, TANK_TOTAL_HEADER + extLen);
      return rebuildTankWithExtra(buf, convertTileUpdateMultipleV25ToV4(ext));
    }

    default:
      return buf;
  }
}

/**
 * GrowServer `TransportPeer` backed by `ENetServerPeer` (ENet-over-WebSocket `/enet`)
 * with automatic v5.62 -> ReGrowtopia 1.50 wire adaptation.
 * Native UDP ENet peers (`17091`) and raw `/ws` peers are unaffected.
 */
export class GtWasmTransportPeer implements TransportPeer {
  public readonly transport: TransportKind = "ws";
  public readonly id: number;
  public readonly ip: string;
  public rtt = 0;
  public lastPongAt = Date.now();
  public guestAccount = false;

  private closed = false;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly adapterCtx: V150AdapterContext;

  constructor(
    id: number,
    ip: string,
    public readonly enetPeer: ENetServerPeer,
    getItemsV18: () => ItemsV18Bundle | null,
    private readonly maxBufferedBytes: number = 2 * 1024 * 1024,
  ) {
    this.id = id;
    this.ip = ip;
    this.adapterCtx = {
      getItemsV18,
      isGuest: () => this.guestAccount,
    };
  }

  public send(payload: OutgoingPayload, channel = 0, reliable = true): void {
    if (this.closed || !this.enetPeer.sink.isOpen()) return;

    const raw = payloadToBytes(payload);
    const adapted = adaptOutgoingPacketForV150(raw, this.adapterCtx);
    if (!adapted) return;

    // Drop unreliable movement frames when client socket is backpressured.
    const isStatePacket =
      adapted.length === TANK_TOTAL_HEADER &&
      adapted.readUInt32LE(0) === PACKET_TYPE.GAME_PACKET &&
      adapted[4] === TANK_PACKET_TYPE.STATE;

    if (isStatePacket && !reliable) {
      if (this.enetPeer.sink.getBufferedAmount() > this.maxBufferedBytes / 2) return;
      this.enetPeer.sendUnreliableBatched(channel, adapted);
      return;
    }

    if (this.enetPeer.sink.getBufferedAmount() > this.maxBufferedBytes) {
      this.disconnectNow();
      return;
    }

    this.enetPeer.sendPacket(channel, adapted, reliable, true);
  }

  public disconnect(_data?: number): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.enetPeer.sendDisconnect();
    } catch {
      // ignore
    }
    try {
      this.enetPeer.sink.close(1000, "disconnect");
    } catch {
      // ignore
    }
  }

  public disconnectNow(_data?: number): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.enetPeer.sink.close(1000, "disconnect");
    } catch {
      // ignore
    }
  }

  public disconnectLater(_data?: number): void {
    if (this.closed || this.disconnectTimer) return;
    this.disconnectTimer = setTimeout(() => {
      this.disconnectTimer = null;
      this.disconnect();
    }, 150);
    this.disconnectTimer.unref?.();
  }

  public dispose(): void {
    this.closed = true;
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
    this.enetPeer.destroy();
  }
}
