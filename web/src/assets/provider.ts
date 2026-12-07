import { decodeRttexToTexture, decodeStandardImageToTexture, type DecodedTexture } from "./rttex";

/**
 * Swappable asset source interface.
 *
 * The default `GrowtopiaCdnAssetProvider` fetches real Growtopia v5.62 `.rttex`
 * sprite sheets and `.wav`/`.ogg` audio from the server's versioned `/cdn/growtopia`
 * endpoint. Replace this implementation with a custom PNG/WebP pixel-art pack later
 * without touching renderer, HUD, or gameplay code.
 */
export interface AssetProvider {
  readonly id: string;
  /** Returns a decoded texture asynchronously, or `null` if missing (logged, never faked). */
  getTexture(logicalPath: string): Promise<DecodedTexture | null>;
  /**
   * Returns a cached texture immediately for the 60 Hz render loop, kicking off a
   * deduplicated background load the first time a path is requested.
   */
  getTextureSync(logicalPath: string): DecodedTexture | null;
  /** Builds a versioned URL for an audio asset (resolving mp3 -> ogg fallback paths). */
  getAudioUrl(logicalPath: string): string;
  /** Prefetches a batch of textures concurrently with gentle parallelism. */
  prefetch(logicalPaths: string[]): Promise<void>;
  /** Lists every logical asset path that returned 404 or failed to decode. */
  getMissingAssets(): readonly string[];
  /** Subscribes to texture-loaded notifications so UI icons can refresh. */
  onTextureLoaded(listener: (logicalPath: string) => void): () => void;
}

/** Normalizes Growtopia `item.texture` names (`tiles_page1.rttex`) into CDN paths (`game/tiles_page1.rttex`). */
function normalizeTexturePath(rawPath: string): string {
  const cleaned = rawPath.replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (!cleaned) return "";
  if (
    cleaned.startsWith("game/") ||
    cleaned.startsWith("interface/") ||
    cleaned.startsWith("growserver/") ||
    cleaned.startsWith("GameData/")
  ) {
    return cleaned;
  }
  return `game/${cleaned}`;
}

/**
 * Loads genuine Growtopia v5.62 `.rttex` sheets and `.wav`/`.ogg` audio from
 * the GrowServer HTTP CDN (`/cdn/growtopia/*?v=<itemsHash>`). Missing files are
 * explicitly logged once and NEVER replaced with fake generated textures.
 */
export class GrowtopiaCdnAssetProvider implements AssetProvider {
  public readonly id = "growtopia-v5.62-cdn";

  private readonly cache = new Map<string, DecodedTexture>();
  private readonly pending = new Map<string, Promise<DecodedTexture | null>>();
  private readonly missing = new Set<string>();
  private readonly listeners = new Set<(logicalPath: string) => void>();

  constructor(
    private readonly cdnBase: string,
    private readonly cacheVersion: string | number,
  ) {}

  public onTextureLoaded(listener: (logicalPath: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public getMissingAssets(): readonly string[] {
    return Array.from(this.missing);
  }

  public getTextureSync(logicalPath: string): DecodedTexture | null {
    const key = normalizeTexturePath(logicalPath);
    if (!key) return null;
    const hit = this.cache.get(key);
    if (hit) return hit;
    if (this.missing.has(key)) return null;
    if (!this.pending.has(key)) {
      void this.getTexture(logicalPath);
    }
    return null;
  }

  public async getTexture(logicalPath: string): Promise<DecodedTexture | null> {
    const key = normalizeTexturePath(logicalPath);
    if (!key) return null;

    const hit = this.cache.get(key);
    if (hit) return hit;
    if (this.missing.has(key)) return null;

    const inflight = this.pending.get(key);
    if (inflight) return inflight;

    const promise = this.loadTexture(key, logicalPath).finally(() => {
      this.pending.delete(key);
    });
    this.pending.set(key, promise);
    return promise;
  }

  private async loadTexture(key: string, originalPath: string): Promise<DecodedTexture | null> {
    const encoded = key
      .split("/")
      .map((part) => encodeURIComponent(part))
      .join("/");
    const url = `${this.cdnBase.replace(/\/+$/, "")}/${encoded}?v=${encodeURIComponent(String(this.cacheVersion))}`;

    try {
      const res = await fetch(url, { cache: "force-cache" });
      if (!res.ok) {
        this.recordMissing(key, `http ${res.status}`);
        return null;
      }

      const bytes = new Uint8Array(await res.arrayBuffer());
      const lower = key.toLowerCase();
      const decoded = lower.endsWith(".rttex")
        ? await decodeRttexToTexture(bytes)
        : await decodeStandardImageToTexture(bytes, res.headers.get("content-type") || "image/png");

      this.cache.set(key, decoded);
      for (const listener of this.listeners) {
        listener(originalPath);
      }
      return decoded;
    } catch (err) {
      this.recordMissing(key, err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  private recordMissing(key: string, reason: string): void {
    if (this.missing.has(key)) return;
    this.missing.add(key);
    console.warn(`[AssetProvider:${this.id}] missing or unreadable texture "${key}" (${reason})`);
  }

  public getAudioUrl(logicalPath: string): string {
    let normalized = logicalPath.replace(/\\/g, "/").replace(/^\/+/, "").trim();
    // growserver-cache ships `.ogg` counterparts for the 46 `audio/mp3/*.mp3` references in items.dat.
    if (normalized.startsWith("audio/mp3/") && normalized.endsWith(".mp3")) {
      normalized = `audio/ogg/${normalized.slice("audio/mp3/".length, -4)}.ogg`;
    } else if (!normalized.startsWith("audio/")) {
      normalized = `audio/${normalized}`;
    }
    const encoded = normalized
      .split("/")
      .map((part) => encodeURIComponent(part))
      .join("/");
    return `${this.cdnBase.replace(/\/+$/, "")}/${encoded}?v=${encodeURIComponent(String(this.cacheVersion))}`;
  }

  public async prefetch(logicalPaths: string[]): Promise<void> {
    const unique = Array.from(new Set(logicalPaths.map(normalizeTexturePath).filter(Boolean)));
    const concurrency = 6;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, unique.length) }, async () => {
      while (cursor < unique.length) {
        const next = unique[cursor++]!;
        await this.getTexture(next);
      }
    });
    await Promise.all(workers);
  }
}
