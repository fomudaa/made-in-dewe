import { BinaryReader, decodeUtf8, encodeUtf8 } from "./binary";
import { PACKET_TYPE, TANK_FLAG_EXTENDED, TANK_HEADER_SIZE, VARIANT_TYPE } from "./constants";

/** Decoded 56-byte Growtopia tank packet header plus optional trailing extraData. */
export interface TankPacket {
  type: number;
  objectType: number;
  jumpCount: number;
  buildRange: number;
  netID: number;
  targetNetID: number;
  flags: number;
  floatVar: number;
  itemID: number;
  posX: number;
  posY: number;
  speedX: number;
  speedY: number;
  particleID: number;
  tileX: number;
  tileY: number;
  extraData: Uint8Array;
}

export type VariantValue =
  | number
  | string
  | [number, number]
  | [number, number, number]
  | null;

export interface ParsedVariantList {
  name: string;
  args: VariantValue[];
  netID: number;
  delay: number;
}

export type IncomingPacket =
  | { kind: "hello" }
  | { kind: "text"; packetType: number; raw: string; map: Map<string, string[]> }
  | { kind: "tank"; tank: TankPacket }
  | { kind: "unknown"; packetType: number };

/** Encodes a `GENERIC_TEXT` (2) or `GAME_MESSAGE` (3) frame: `[u32LE type][UTF-8 lines][0x00]`. */
export function encodeTextPacket(packetType: number, ...lines: string[]): Uint8Array {
  const body = encodeUtf8(lines.join("\n"));
  const out = new Uint8Array(4 + body.byteLength + 1);
  const view = new DataView(out.buffer);
  view.setUint32(0, packetType, true);
  out.set(body, 4);
  out[out.byteLength - 1] = 0;
  return out;
}

/** Parses newline-separated `key|val|val2` Growtopia text payloads. */
export function parsePipeText(raw: string): Map<string, string[]> {
  const result = new Map<string, string[]>();
  const normalized = raw.replace(/\r/g, "");
  for (const line of normalized.split("\n")) {
    if (!line) continue;
    const parts = line.split("|");
    const key = parts[0];
    if (!key) continue;
    result.set(key, parts.slice(1));
  }
  return result;
}

/** Encodes a `GAME_PACKET` (4) frame: `[u32LE 4][56B tank header][extraData]`. */
export function encodeTankPacket(partial: Partial<TankPacket> & { type: number }): Uint8Array {
  const extra = partial.extraData ?? new Uint8Array(0);
  const out = new Uint8Array(4 + TANK_HEADER_SIZE + extra.byteLength);
  const view = new DataView(out.buffer);

  view.setUint32(0, PACKET_TYPE.GAME_PACKET, true);
  out[4] = partial.type & 0xff;
  out[5] = (partial.objectType ?? 0) & 0xff;
  out[6] = (partial.jumpCount ?? 0) & 0xff;
  out[7] = (partial.buildRange ?? 0) & 0xff;
  view.setInt32(8, partial.netID ?? 0, true);
  view.setInt32(12, partial.targetNetID ?? 0, true);
  const flags = (partial.flags ?? 0) | (extra.byteLength > 0 ? TANK_FLAG_EXTENDED : 0);
  view.setInt32(16, flags, true);
  view.setFloat32(20, partial.floatVar ?? 0, true);
  view.setInt32(24, partial.itemID ?? 0, true);
  view.setFloat32(28, partial.posX ?? 0, true);
  view.setFloat32(32, partial.posY ?? 0, true);
  view.setFloat32(36, partial.speedX ?? 0, true);
  view.setFloat32(40, partial.speedY ?? 0, true);
  view.setFloat32(44, partial.particleID ?? 0, true);
  view.setInt32(48, partial.tileX ?? 0, true);
  view.setInt32(52, partial.tileY ?? 0, true);
  view.setUint32(56, extra.byteLength, true);

  if (extra.byteLength > 0) {
    out.set(extra, 60);
  }
  return out;
}

/** Decodes one raw binary WebSocket frame from GrowServer. */
export function decodeIncomingPacket(bytes: Uint8Array): IncomingPacket {
  if (bytes.byteLength < 4) {
    return { kind: "unknown", packetType: -1 };
  }
  const reader = new BinaryReader(bytes);
  const packetType = reader.readI32();

  if (packetType === PACKET_TYPE.SERVER_HELLO) {
    return { kind: "hello" };
  }

  if (packetType === PACKET_TYPE.GENERIC_TEXT || packetType === PACKET_TYPE.GAME_MESSAGE) {
    let end = bytes.byteLength;
    const nulIdx = bytes.indexOf(0, 4);
    if (nulIdx !== -1) end = nulIdx;
    const raw = decodeUtf8(bytes.subarray(4, end));
    return { kind: "text", packetType, raw, map: parsePipeText(raw) };
  }

  if (packetType === PACKET_TYPE.GAME_PACKET && bytes.byteLength >= 4 + TANK_HEADER_SIZE) {
    const type = reader.readU8();
    const objectType = reader.readU8();
    const jumpCount = reader.readU8();
    const buildRange = reader.readU8();
    const netID = reader.readI32();
    const targetNetID = reader.readI32();
    const flags = reader.readI32();
    const floatVar = reader.readF32();
    const itemID = reader.readI32();
    const posX = reader.readF32();
    const posY = reader.readF32();
    const speedX = reader.readF32();
    const speedY = reader.readF32();
    const particleID = reader.readF32();
    const tileX = reader.readI32();
    const tileY = reader.readI32();
    const extraLen = reader.readU32();
    const safeLen = Math.min(extraLen, reader.remaining);
    const extraData = safeLen > 0 ? reader.readBytes(safeLen) : new Uint8Array(0);

    return {
      kind: "tank",
      tank: {
        type,
        objectType,
        jumpCount,
        buildRange,
        netID,
        targetNetID,
        flags,
        floatVar,
        itemID,
        posX,
        posY,
        speedX,
        speedY,
        particleID,
        tileX,
        tileY,
        extraData,
      },
    };
  }

  return { kind: "unknown", packetType };
}

/** Decodes a `CALL_FUNCTION` (type 1) tank packet's `extraData` into a typed VariantList. */
export function decodeVariantList(tank: TankPacket): ParsedVariantList | null {
  if (tank.extraData.byteLength < 1) return null;
  const reader = new BinaryReader(tank.extraData);
  const count = reader.readU8();
  const values: VariantValue[] = new Array<VariantValue>(count).fill(null);

  for (let i = 0; i < count; i++) {
    if (reader.remaining < 2) break;
    const index = reader.readU8();
    const vType = reader.readU8();
    let val: VariantValue = null;

    switch (vType) {
      case VARIANT_TYPE.FLOAT:
        val = reader.readF32();
        break;
      case VARIANT_TYPE.STRING:
        val = reader.readStringU32();
        break;
      case VARIANT_TYPE.VECTOR_2:
        val = [reader.readF32(), reader.readF32()];
        break;
      case VARIANT_TYPE.VECTOR_3:
        val = [reader.readF32(), reader.readF32(), reader.readF32()];
        break;
      case VARIANT_TYPE.UNSIGNED_INT:
        val = reader.readU32();
        break;
      case VARIANT_TYPE.SIGNED_INT:
        val = reader.readI32();
        break;
      case VARIANT_TYPE.SIGNED_INT64:
        val = reader.readI64AsNumber();
        break;
      default:
        return null;
    }

    if (index < values.length) {
      values[index] = val;
    } else {
      values.push(val);
    }
  }

  const name = typeof values[0] === "string" ? values[0] : "";
  return {
    name,
    args: values.slice(1),
    netID: tank.netID,
    delay: tank.itemID,
  };
}
