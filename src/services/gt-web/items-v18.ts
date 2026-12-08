import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync, gzipSync } from "node:zlib";
import { itemsModifiedRaw, itemsRaw } from "../../game/item/item-info";
import { protonSDKHash } from "../../utils/proton";
import { logger } from "../../utils/logger";

const ITEM_NAME_KEY = "PBG892FXX982ABC*";
const TARGET_VERSION = 18;

export interface ItemsV18Bundle {
  readonly version: 18;
  readonly sourceVersion: number;
  readonly itemCount: number;
  readonly raw: Buffer;
  readonly compressed: Buffer;
  /** Unsigned 32-bit Proton SDK hash of `raw`. */
  readonly hash: number;
  readonly adaptedTextureHashes: number;
  readonly adaptedExtraFileHashes: number;
  readonly adaptedRendererHashes: number;
  readonly autofillText: string;
  readonly autofillGzip: Buffer;
}

function decodeItemName(buf: Buffer, offset: number, len: number, itemId: number): string {
  const chars = new Array<string>(len);
  for (let i = 0; i < len; i++) {
    const b = buf[offset + i] ?? 0;
    chars[i] = String.fromCharCode(b ^ ITEM_NAME_KEY.charCodeAt((itemId + i) % ITEM_NAME_KEY.length));
  }
  return chars.join("");
}

/**
 * Down-converts GrowServer's `items.dat` (e.g. v27, 16,580 items + custom items)
 * into the `items.dat` v18 wire format expected by ReGrowtopia 1.50 WASM.
 *
 * Keeps every item ID, name, flag, texture path, seed/tree metadata, chair layout,
 * and renderer reference byte-for-byte identical, and reconciles `textureHash`,
 * `extraFileHash`, and `itemRendererHash` against GrowServer's cache directories
 * so the WASM client pulls matching assets straight from `/cache/*`.
 */
export function convertItemsDatToV18(
  source: Buffer,
  cacheDirs: readonly string[] = [],
): ItemsV18Bundle {
  if (source.length < 6) {
    throw new Error("items.dat source buffer is truncated");
  }
  const sourceVersion = source.readUInt16LE(0);
  const itemCount = source.readInt32LE(2);
  if (sourceVersion < TARGET_VERSION) {
    throw new Error(`items.dat version ${sourceVersion} is older than v${TARGET_VERSION}`);
  }
  if (itemCount < 0 || itemCount > 200_000) {
    throw new Error(`items.dat has invalid itemCount=${itemCount}`);
  }

  const fileHashCache = new Map<string, number | null>();
  const lookupCacheFileHash = (relCandidates: string[]): number | null => {
    for (const rel of relCandidates) {
      if (!rel || rel.includes("..") || rel.includes("\0")) continue;
      const clean = rel.replace(/\\/g, "/").replace(/^\/+/, "");
      const cached = fileHashCache.get(clean);
      if (cached !== undefined) {
        if (cached !== null) return cached;
        continue;
      }
      let found: number | null = null;
      for (const dir of cacheDirs) {
        const full = join(dir, clean);
        if (existsSync(full)) {
          try {
            found = protonSDKHash(readFileSync(full) as unknown as number[]) | 0;
            break;
          } catch {
            // try next directory
          }
        }
      }
      fileHashCache.set(clean, found);
      if (found !== null) return found;
    }
    return null;
  };

  const chunks: Buffer[] = [];
  const header = Buffer.allocUnsafe(6);
  header.writeUInt16LE(TARGET_VERSION, 0);
  header.writeInt32LE(itemCount, 2);
  chunks.push(header);

  const autofillSeen = new Set<string>();
  const autofillNames: string[] = [];

  let adaptedTextureHashes = 0;
  let adaptedExtraFileHashes = 0;
  let adaptedRendererHashes = 0;
  let pos = 6;

  const readStrSlice = (): { start: number; len: number; text: string } => {
    const len = source.readUInt16LE(pos);
    pos += 2;
    const start = pos;
    pos += len;
    return { start, len, text: source.toString("latin1", start, start + len) };
  };

  for (let i = 0; i < itemCount; i++) {
    const recStart = pos;
    const itemId = source.readInt32LE(pos);
    pos += 4; // id
    pos += 2; // flags
    pos += 1; // type
    pos += 1; // materialType

    const nameLen = source.readUInt16LE(pos);
    pos += 2;
    const nameStr = decodeItemName(source, pos, nameLen, itemId);
    pos += nameLen;

    const cleanName = nameStr.replace(/`./g, "").trim();
    if (cleanName && !cleanName.startsWith("null_") && !/REVOKED/i.test(cleanName)) {
      const lower = cleanName.toLowerCase();
      if (!autofillSeen.has(lower)) {
        autofillSeen.add(lower);
        autofillNames.push(cleanName);
      }
    }

    const texture = readStrSlice();
    const textureHashPos = pos;
    pos += 4; // textureHash

    pos += 1; // visualEffectType
    pos += 4; // cookingTime
    pos += 1; // textureX
    pos += 1; // textureY
    pos += 1; // storageType
    pos += 1; // isStripeyWallpaper
    pos += 1; // collisionType
    pos += 1; // breakHits
    pos += 4; // resetStateAfter
    pos += 1; // bodyPartType
    pos += 2; // rarity
    pos += 1; // maxAmount

    const extraFile = readStrSlice();
    const extraFileHashPos = pos;
    pos += 4; // extraFileHash
    pos += 4; // audioVolume

    readStrSlice(); // petName
    readStrSlice(); // petPrefix
    readStrSlice(); // petSuffix
    readStrSlice(); // petAbility

    pos += 4; // seedBase, seedOverlay, treeBase, treeLeaves
    pos += 4; // seedColor
    pos += 4; // seedOverlayColor
    pos += 4; // ingredient
    pos += 4; // growTime
    pos += 4; // fxFlags

    readStrSlice(); // extraOptions
    readStrSlice(); // texture2
    readStrSlice(); // extraOptions2

    pos += 4; // unknownInt1
    pos += 4; // unknownInt2
    pos += 4; // flags2
    pos += 60; // extraBytes
    pos += 4; // tileRange
    pos += 4; // vaultCapacity

    // v11..v18
    readStrSlice(); // punchOptions (v11)
    pos += 4 + 9; // flags3 + bodyPart (v12)
    pos += 4; // lightRange (v13)
    pos += 4; // unknownInt3 (v14)
    pos += 1 + 24; // canSit + 6 x i32 chair offsets (v15)
    readStrSlice(); // chairTexture (v15)
    const itemRenderer = readStrSlice(); // itemRenderer (v16)
    pos += 4; // extraFlags1 (v17)
    const itemRendererHashPos = pos;
    pos += 4; // itemRendererHash (v18)

    const v18End = pos;

    // Skip v19..v27 trailing fields
    if (sourceVersion >= 19) pos += 9; // unknownBytes2
    if (sourceVersion >= 21) pos += 2; // unknownShort1
    if (sourceVersion >= 22) readStrSlice(); // info
    if (sourceVersion >= 23) pos += 4; // recipe[2] (2 x u16)
    if (sourceVersion >= 24) pos += 1; // unknownByte1
    if (sourceVersion >= 25) {
      readStrSlice(); // hitSoundFX
      pos += 4; // hitSoundFXHash
    }
    if (sourceVersion >= 26) pos += 1; // unknownByte2
    if (sourceVersion >= 27) readStrSlice(); // unknownStrV27

    const rec = Buffer.from(source.subarray(recStart, v18End));

    if (cacheDirs.length > 0) {
      if (texture.len > 0) {
        const diskHash = lookupCacheFileHash([`game/${texture.text}`, texture.text]);
        if (diskHash !== null) {
          const cur = rec.readInt32LE(textureHashPos - recStart);
          if (cur !== diskHash) {
            rec.writeInt32LE(diskHash, textureHashPos - recStart);
            adaptedTextureHashes++;
          }
        }
      }
      if (extraFile.len > 0) {
        const diskHash = lookupCacheFileHash([extraFile.text, `game/${extraFile.text}`]);
        if (diskHash !== null) {
          const cur = rec.readInt32LE(extraFileHashPos - recStart);
          if (cur !== diskHash) {
            rec.writeInt32LE(diskHash, extraFileHashPos - recStart);
            adaptedExtraFileHashes++;
          }
        }
      }
      if (itemRenderer.len > 0) {
        const diskHash = lookupCacheFileHash([
          `GameData/ItemRenderers/${itemRenderer.text}`,
          itemRenderer.text,
        ]);
        if (diskHash !== null) {
          const cur = rec.readInt32LE(itemRendererHashPos - recStart);
          if (cur !== diskHash) {
            rec.writeInt32LE(diskHash, itemRendererHashPos - recStart);
            adaptedRendererHashes++;
          }
        }
      }
    }

    chunks.push(rec);
  }

  if (pos !== source.length) {
    logger.warn(
      { sourceVersion, itemCount, consumed: pos, total: source.length },
      "gt-web items.dat v18 converter left trailing bytes",
    );
  }

  const raw = Buffer.concat(chunks);
  const compressed = deflateSync(raw);
  const hash = protonSDKHash(raw as unknown as number[]) >>> 0;
  const autofillText = autofillNames.join("\n") + "\n";
  const autofillGzip = gzipSync(Buffer.from(autofillText, "utf8"), { level: 9 });

  return {
    version: TARGET_VERSION,
    sourceVersion,
    itemCount,
    raw,
    compressed,
    hash,
    adaptedTextureHashes,
    adaptedExtraFileHashes,
    adaptedRendererHashes,
    autofillText,
    autofillGzip,
  };
}

let cachedSourceRef: Buffer | null = null;
let cachedCacheKey = "";
let cachedBundle: ItemsV18Bundle | null = null;

/**
 * Returns the memoized v18 `items.dat` derived from GrowServer's live `itemsModifiedRaw`
 * (or `itemsRaw` fallback) with asset hashes synced against GrowServer's cache directories.
 */
export function getActiveItemsV18(cacheDirs: readonly string[]): ItemsV18Bundle | null {
  const source = itemsModifiedRaw ?? itemsRaw;
  if (!source || source.length < 6) return null;

  const key = cacheDirs.join("\0");
  if (cachedBundle && cachedSourceRef === source && cachedCacheKey === key) {
    return cachedBundle;
  }

  const started = Date.now();
  const bundle = convertItemsDatToV18(source, cacheDirs);
  cachedSourceRef = source;
  cachedCacheKey = key;
  cachedBundle = bundle;

  logger.info(
    {
      sourceVersion: bundle.sourceVersion,
      targetVersion: bundle.version,
      itemCount: bundle.itemCount,
      rawBytes: bundle.raw.length,
      compressedBytes: bundle.compressed.length,
      hash: bundle.hash,
      adaptedTextureHashes: bundle.adaptedTextureHashes,
      adaptedExtraFileHashes: bundle.adaptedExtraFileHashes,
      adaptedRendererHashes: bundle.adaptedRendererHashes,
      ms: Date.now() - started,
    },
    "compiled items.dat v18 from GrowServer catalog & cache",
  );
  return bundle;
}

/** Clears the cached v18 bundle (used in tests or after items.dat hot reload). */
export function resetItemsV18Cache(): void {
  cachedSourceRef = null;
  cachedCacheKey = "";
  cachedBundle = null;
}
