import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import zlib from "node:zlib";
import { getItem } from "../../game/item/item-utils";

interface DecodedSheet {
  width: number;
  height: number;
  rgba: Uint8Array;
}

const TILE_PX = 32;
const MAX_CACHED_SHEETS = 24;
const MAX_CACHED_ICONS = 1024;

function makePngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length >>> 0, 0);
  out.write(type, 4, 4, "ascii");
  data.copy(out, 8);
  const crc = zlib.crc32(out.subarray(4, 8 + data.length)) >>> 0;
  out.writeUInt32BE(crc, 8 + data.length);
  return out;
}

/** Encodes raw top-down RGBA pixels into a minimal valid PNG buffer using Node/Bun `zlib`. */
export function encodeRgbaToPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.allocUnsafe(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const dst = y * (1 + stride);
    raw[dst] = 0; // filter None
    const src = y * stride;
    raw.set(rgba.subarray(src, src + stride), dst + 1);
  }
  const idat = zlib.deflateSync(raw, { level: 6 });

  return Buffer.concat([
    sig,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", idat),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Decodes an RTPACK/RTTXTR (`.rttex`) buffer into top-down RGBA pixels. */
function decodeRttex(buf: Buffer): DecodedSheet | null {
  let raw = buf;
  if (raw.length >= 32 && raw.toString("ascii", 0, 6) === "RTPACK") {
    const compType = raw[16] ?? 0;
    const payload = raw.subarray(32);
    raw = compType === 1 ? zlib.inflateSync(payload) : payload;
  }
  if (raw.length < 124 || raw.toString("ascii", 0, 6) !== "RTTXTR") {
    return null;
  }
  const height = raw.readInt32LE(8);
  const width = raw.readInt32LE(12);
  const usesAlpha = raw[28] !== 0;
  if (width <= 0 || height <= 0 || width > 4096 || height > 4096) return null;

  const pixelCount = width * height;
  const data = raw.subarray(124);
  const bpp = usesAlpha ? 4 : data.length >= pixelCount * 4 ? 4 : 3;
  if (data.length < pixelCount * bpp) return null;

  const rgba = new Uint8Array(pixelCount * 4);
  // RTTEX stores rows bottom-up (OpenGL origin); flip vertically to top-down PNG layout.
  for (let y = 0; y < height; y++) {
    const srcRow = (height - 1 - y) * width * bpp;
    const dstRow = y * width * 4;
    if (bpp === 4) {
      rgba.set(data.subarray(srcRow, srcRow + width * 4), dstRow);
    } else {
      for (let x = 0; x < width; x++) {
        const s = srcRow + x * 3;
        const d = dstRow + x * 4;
        rgba[d] = data[s] ?? 0;
        rgba[d + 1] = data[s + 1] ?? 0;
        rgba[d + 2] = data[s + 2] ?? 0;
        rgba[d + 3] = 255;
      }
    }
  }
  return { width, height, rgba };
}

function blendTint(
  dst: Uint8Array,
  sheet: DecodedSheet,
  tx: number,
  ty: number,
  argb: number,
): void {
  const sx0 = tx * TILE_PX;
  const sy0 = ty * TILE_PX;
  if (sx0 < 0 || sy0 < 0 || sx0 + TILE_PX > sheet.width || sy0 + TILE_PX > sheet.height) return;
  const tr = ((argb >>> 8) & 0xff) / 255;
  const tg = ((argb >>> 16) & 0xff) / 255;
  const tb = ((argb >>> 24) & 0xff) / 255;

  for (let y = 0; y < TILE_PX; y++) {
    for (let x = 0; x < TILE_PX; x++) {
      const si = ((sy0 + y) * sheet.width + (sx0 + x)) * 4;
      const sa = (sheet.rgba[si + 3] ?? 0) / 255;
      if (sa <= 0) continue;
      const sr = Math.round((sheet.rgba[si] ?? 0) * tr);
      const sg = Math.round((sheet.rgba[si + 1] ?? 0) * tg);
      const sb = Math.round((sheet.rgba[si + 2] ?? 0) * tb);
      const di = (y * TILE_PX + x) * 4;
      const da = (dst[di + 3] ?? 0) / 255;
      const oa = sa + da * (1 - sa);
      if (oa <= 0) continue;
      dst[di] = Math.round((sr * sa + (dst[di] ?? 0) * da * (1 - sa)) / oa);
      dst[di + 1] = Math.round((sg * sa + (dst[di + 1] ?? 0) * da * (1 - sa)) / oa);
      dst[di + 2] = Math.round((sb * sa + (dst[di + 2] ?? 0) * da * (1 - sa)) / oa);
      dst[di + 3] = Math.round(oa * 255);
    }
  }
}

/**
 * Pure Node/Bun 32x32 PNG item icon renderer backed directly by GrowServer's
 * `itemsModified` metadata and `growserver-cache/public/growtopia/game/*.rttex` sheets.
 */
export class GtWebIconRenderer {
  private readonly cacheDirs: readonly string[];
  private readonly sheets = new Map<string, DecodedSheet | null>();
  private readonly icons = new Map<number, Buffer>();
  private readonly emptyPng: Buffer;

  constructor(cacheDirs: readonly string[]) {
    this.cacheDirs = cacheDirs;
    this.emptyPng = encodeRgbaToPng(TILE_PX, TILE_PX, new Uint8Array(TILE_PX * TILE_PX * 4));
  }

  private loadSheet(relName: string): DecodedSheet | null {
    const clean = relName.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!clean || clean.includes("..")) return null;
    if (this.sheets.has(clean)) return this.sheets.get(clean) ?? null;

    let decoded: DecodedSheet | null = null;
    for (const dir of this.cacheDirs) {
      for (const candidate of [join(dir, "game", clean), join(dir, clean)]) {
        if (!existsSync(candidate)) continue;
        try {
          decoded = decodeRttex(readFileSync(candidate));
          if (decoded) break;
        } catch {
          // try next candidate
        }
      }
      if (decoded) break;
    }

    if (this.sheets.size >= MAX_CACHED_SHEETS) {
      const oldest = this.sheets.keys().next().value;
      if (oldest !== undefined) this.sheets.delete(oldest);
    }
    this.sheets.set(clean, decoded);
    return decoded;
  }

  public getIconPng(itemId: number): Buffer {
    if (!Number.isInteger(itemId) || itemId < 0) return this.emptyPng;
    const cached = this.icons.get(itemId);
    if (cached) return cached;

    const item = getItem(itemId);
    if (!item) return this.emptyPng;

    let png = this.emptyPng;
    const isSeed = itemId > 0 && itemId % 2 === 1 && item.type === 19;
    if (isSeed) {
      const seedSheet = this.loadSheet("seed.rttex");
      if (seedSheet) {
        const out = new Uint8Array(TILE_PX * TILE_PX * 4);
        const base = item.seedBase ?? 0;
        const overlay = item.seedOverlay ?? 0;
        blendTint(out, seedSheet, base % 16, Math.floor(base / 16) * 2, (item.seedColor ?? 0xffffffff) >>> 0);
        blendTint(
          out,
          seedSheet,
          overlay % 16,
          Math.floor(overlay / 16) * 2 + 1,
          (item.seedOverlayColor ?? 0xffffffff) >>> 0,
        );
        png = encodeRgbaToPng(TILE_PX, TILE_PX, out);
      }
    } else if (item.texture) {
      const sheet = this.loadSheet(item.texture);
      if (sheet) {
        const tx = item.textureX ?? 0;
        const ty = item.textureY ?? 0;
        const sx0 = tx * TILE_PX;
        const sy0 = ty * TILE_PX;
        if (sx0 >= 0 && sy0 >= 0 && sx0 + TILE_PX <= sheet.width && sy0 + TILE_PX <= sheet.height) {
          const out = new Uint8Array(TILE_PX * TILE_PX * 4);
          for (let y = 0; y < TILE_PX; y++) {
            const src = ((sy0 + y) * sheet.width + sx0) * 4;
            out.set(sheet.rgba.subarray(src, src + TILE_PX * 4), y * TILE_PX * 4);
          }
          png = encodeRgbaToPng(TILE_PX, TILE_PX, out);
        }
      }
    }

    if (this.icons.size >= MAX_CACHED_ICONS) {
      const oldest = this.icons.keys().next().value;
      if (oldest !== undefined) this.icons.delete(oldest);
    }
    this.icons.set(itemId, png);
    return png;
  }
}
