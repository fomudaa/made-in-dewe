import { ItemsDat, type ItemDefinition } from "grow-items";
import { inflateZlib } from "../assets/rttex";
import type { ServerMeta } from "../net/api";

const IDB_NAME = "growserver_web_cache";
const IDB_STORE = "items_dat";
const IDB_VERSION = 1;

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readCachedItems(hashKey: string): Promise<Uint8Array | null> {
  const db = await openCacheDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(hashKey);
      req.onsuccess = () => {
        const val = req.result;
        resolve(val instanceof Uint8Array ? val : val instanceof ArrayBuffer ? new Uint8Array(val) : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function writeCachedItems(hashKey: string, bytes: Uint8Array): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const store = tx.objectStore(IDB_STORE);
      store.clear();
      store.put(bytes, hashKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/** Browser-side item catalog decoded directly from GrowServer's versioned `items.dat`. */
export class ItemDatabase {
  public version = 0;
  public count = 0;
  public hash = 0;
  private readonly map = new Map<number, ItemDefinition>();

  public get(id: number): ItemDefinition | undefined {
    return this.map.get(id);
  }

  public all(): IterableIterator<ItemDefinition> {
    return this.map.values();
  }

  /**
   * Loads `items.dat` using IndexedDB cache keyed by `meta.items.modifiedHash`.
   * On cache miss, fetches the zlib-compressed `/cdn/items.dat.z?v=<hash>` endpoint
   * and inflates with the browser's native `DecompressionStream("deflate")`.
   */
  public async loadFromServer(meta: ServerMeta, onProgress?: (stage: string) => void): Promise<void> {
    const hashKey = `v-${meta.items.modifiedHash}`;
    onProgress?.("Checking local item cache...");
    let rawBytes = await readCachedItems(hashKey);

    if (!rawBytes) {
      onProgress?.("Downloading item database...");
      const res = await fetch(meta.items.compressedUrl, { cache: "force-cache" });
      if (!res.ok) {
        throw new Error(`Failed to fetch items.dat (${res.status})`);
      }
      const compressed = new Uint8Array(await res.arrayBuffer());
      onProgress?.("Decompressing item database...");
      rawBytes = await inflateZlib(compressed);
      void writeCachedItems(hashKey, rawBytes);
    }

    onProgress?.(`Decoding ${meta.items.count.toLocaleString()} items...`);
    const parser = new ItemsDat(Array.from(rawBytes));
    await parser.decode();

    this.map.clear();
    for (const [id, def] of parser.meta.items) {
      this.map.set(id, def);
    }
    this.version = parser.meta.version ?? meta.items.version;
    this.count = this.map.size;
    this.hash = meta.items.modifiedHash;
  }
}
