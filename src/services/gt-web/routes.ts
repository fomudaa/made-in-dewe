import crypto from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, join, posix, resolve } from "node:path";
import type { Context, Hono } from "hono";
import { playerTributeHash, playerTributeRaw } from "../../game/item/item-info";
import { serverManager } from "../../game/server/server-manager";
import { worldManager } from "../../game/world/world-manager";
import { logger } from "../../utils/logger";
import { CLIENT_SHA256, patchClient } from "./client-patcher/patch-client";
import { loadGtWebConfig, resolveGtWebPaths, type GtWebPaths, type GtWebServerConfig } from "./config";
import { CLIENT_DATA_PATH, handleDataPackageRequest, resolveDataPackage } from "./data-package";
import { GtWebIconRenderer } from "./icon-renderer";
import { getActiveItemsV18 } from "./items-v18";

const routeLogger = logger.child({ service: "GtWebClient" });

function resolveSafeSubpath(baseDir: string, relPosixPath: string): string | null {
  const cleaned = posix.normalize("/" + relPosixPath.replace(/\\/g, "/")).replace(/^\/+/, "");
  if (!cleaned || cleaned.includes("\0")) return null;
  const full = resolve(baseDir, cleaned);
  const baseResolved = resolve(baseDir);
  if (full !== baseResolved && !full.startsWith(baseResolved + "/")) {
    return null;
  }
  return full;
}

function collectFilesRecursive(dir: string, prefix = ""): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(full, rel));
    } else if (entry.isFile() && entry.name !== ".gitkeep" && statSync(full).size > 0) {
      results.push(rel);
    }
  }
  return results;
}

function getGtMimeType(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
    case ".mjs":
      return "application/javascript; charset=utf-8";
    case ".css":
    case ".rcss":
      return "text/css; charset=utf-8";
    case ".rml":
    case ".xml":
      return "application/xml; charset=utf-8";
    case ".wasm":
      return "application/wasm";
    case ".json":
      return "application/json; charset=utf-8";
    case ".txt":
    case ".md":
      return "text/plain; charset=utf-8";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".svg":
      return "image/svg+xml";
    case ".ico":
      return "image/x-icon";
    case ".ttf":
      return "font/ttf";
    case ".woff2":
      return "font/woff2";
    case ".wav":
      return "audio/wav";
    case ".ogg":
      return "audio/ogg";
    case ".mp3":
      return "audio/mpeg";
    case ".rttex":
    case ".dat":
    case ".data":
    default:
      return "application/octet-stream";
  }
}

export interface GtWebRoutesOptions {
  rootDir?: string;
  cdnCacheDir?: string;
  customCdnDir?: string;
}

/**
 * Shared GrowServer cache search path list (`customCdnDirs` -> `growserver-cache/public/growtopia` -> `web/public/cache`).
 */
export function buildGrowServerCacheDirs(paths: GtWebPaths): string[] {
  const unique: string[] = [];
  for (const dir of [...paths.customCdnDirs, paths.cdnCacheDir, paths.publicCacheDir]) {
    const abs = resolve(dir);
    if (!unique.includes(abs)) unique.push(abs);
  }
  return unique;
}

/**
 * Installs all HTTP routes required by the copied `gt-localhost` ReGrowtopia 1.50
 * Emscripten WASM web client onto GrowServer's Hono app (`port 17903`):
 * - Static client assets from `web/public/` (`index.html`, `MagnoliaClient-1.50.js`, `WebLoaderData/*`, `GameData/*`, `branding/*`, `intro-assets/*`)
 * - Audited patched `/client/client.wasm` from `web/data/client/upstream.wasm`
 * - HTTP Range-streamed `/client/client.data` (`web/data/client/parts` -> fallback `gt-localhost/data/client/parts`)
 * - `/cache/items.dat` (compiled v18 from GrowServer's `items.dat` v27 + custom items)
 * - `/cache/*` served straight from **GrowServer's cache** (`growserver-cache/public/growtopia/` + custom compiled items)
 * - `/growtopia/server_data.php`, `/server-config.js`, `/api/client-readiness`, `/api/autofill-items`, `/api/item-icon/:itemSpec`, etc.
 */
export function registerGtWebRoutes(app: Hono, options: GtWebRoutesOptions = {}): {
  paths: GtWebPaths;
  config: GtWebServerConfig;
  cacheDirs: string[];
} {
  const paths = resolveGtWebPaths(options);
  const config = loadGtWebConfig(paths.configFile);
  const cacheDirs = buildGrowServerCacheDirs(paths);
  const dataPackage = resolveDataPackage(paths.partsDirs);
  const iconRenderer = new GtWebIconRenderer(cacheDirs);

  // In-memory store for uploaded player head thumbnails (from NativeChatHeads.js)
  const playerHeads = new Map<string, Buffer>();
  let patchedWasmPromise: Promise<Buffer> | null = null;
  let cachedBannerBytes: Buffer | null = null;

  // Cross-origin isolation headers matching gt-localhost/server/https/routes.ts.
  // Skips COOP inside an iframe while keeping COEP credentialless so SharedArrayBuffer works when permitted.
  app.use("*", async (c, next) => {
    await next();
    const fetchDest = c.req.header("sec-fetch-dest");
    if (fetchDest !== "iframe") {
      c.header("Cross-Origin-Opener-Policy", "same-origin");
    }
    c.header("Cross-Origin-Embedder-Policy", "credentialless");
    c.header("Cross-Origin-Resource-Policy", "cross-origin");
  });

  // Dynamic client config + live v18 items.dat hash from GrowServer's catalog
  app.get("/server-config.js", (c) => {
    const itemsV18 = getActiveItemsV18(cacheDirs);
    const itemsHash = itemsV18 ? itemsV18.hash >>> 0 : 0;
    const payload =
      "globalThis.SERVER_CONFIG=" +
      JSON.stringify(config).replace(/</g, "\\u003c") +
      ";globalThis.SERVER_ITEMS_HASH=" +
      itemsHash +
      ";globalThis.LOCAL_CLIENT_DATA_AVAILABLE=" +
      (dataPackage.mode !== "missing" ? "true" : "false") +
      ";";
    return c.body(payload, 200, {
      "Content-Type": "application/javascript; charset=utf-8",
      "Cache-Control": "no-store",
    });
  });

  // Pre-boot client readiness check
  app.get("/api/client-readiness", (c) => {
    const issues: string[] = [];
    const loaderFile = join(paths.publicDir, "MagnoliaClient-1.50.js");
    if (!existsSync(loaderFile)) {
      issues.push("Missing web/public/MagnoliaClient-1.50.js.");
    }
    if (!existsSync(paths.upstreamWasmFile)) {
      issues.push("Missing web/data/client/upstream.wasm.");
    } else {
      const digest = crypto.createHash("sha256").update(readFileSync(paths.upstreamWasmFile)).digest("hex");
      if (digest !== CLIENT_SHA256) {
        issues.push("web/data/client/upstream.wasm SHA-256 does not match the audited client revision.");
      }
    }
    if (!existsSync(paths.enetCodecWasmFile)) {
      issues.push("Missing web/data/enet_codec.wasm.");
    }
    return c.json(
      {
        ready: issues.length === 0,
        issues,
        backend: "GrowServer",
        cacheDir: paths.cdnCacheDir,
        localDataPackage: dataPackage.mode !== "missing",
        dataPackageSize: dataPackage.size,
      },
      issues.length > 0 ? 503 : 200,
      { "Cache-Control": "no-store" },
    );
  });

  // Patched ReGrowtopia 1.50 WASM client binary
  app.get("/client/client.wasm", async (c) => {
    try {
      if (!patchedWasmPromise) {
        patchedWasmPromise = (async () => {
          if (!existsSync(paths.upstreamWasmFile)) {
            throw new Error(`Missing upstream.wasm at ${paths.upstreamWasmFile}`);
          }
          const bytes = readFileSync(paths.upstreamWasmFile);
          return patchClient(
            bytes,
            config.hideLegacyCustomItemWarning,
            config.autofillLabel,
            config.serverName,
            paths.publicCacheDir,
          );
        })().catch((err) => {
          patchedWasmPromise = null;
          throw err;
        });
      }
      const patched = await patchedWasmPromise;
      return c.body(new Uint8Array(patched), 200, {
        "Content-Type": "application/wasm",
        "Content-Length": String(patched.byteLength),
        "Cache-Control": "no-store, max-age=0",
        Pragma: "no-cache",
        Expires: "0",
      });
    } catch (err) {
      routeLogger.error({ err }, "failed to prepare patched client.wasm");
      return c.text("Client preparation failed. Check GrowServer logs.", 503);
    }
  });

  // Split 341 MiB client.data range streamer (`web/data/client/parts` -> fallback `gt-localhost/data/client/parts`)
  app.on(["GET", "HEAD"], CLIENT_DATA_PATH, (c) => handleDataPackageRequest(c.req.raw, dataPackage));

  // Native WASM ENet range coder
  app.get("/WebLoaderData/enet_codec.wasm", async (c) => {
    if (!existsSync(paths.enetCodecWasmFile)) return c.text("Not Found", 404);
    const data = await readFile(paths.enetCodecWasmFile);
    return c.body(new Uint8Array(data), 200, {
      "Content-Type": "application/wasm",
      "Content-Length": String(data.byteLength),
      "Cache-Control": "public, max-age=86400",
    });
  });

  // Liveness flag fetched by ReGrowtopia 1.50 during boot
  app.all("/reEhtkssvWbhygankja.txt", (c) =>
    c.body("1\n", 200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    }),
  );

  // Loading splash lines
  app.get("/splashes.txt", (c) => {
    const body = config.splashes.map((line) => line.replaceAll("{serverName}", config.serverName)).join("\n") + "\n";
    return c.body(body, 200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store, max-age=0",
    });
  });

  // Coordinator response intercepted by RTLoader.js -> connects WebSocket to `/enet?cid=...`
  app.all("/growtopia/server_data.php", (c) => {
    const body = [
      "server|ws.creativeps.eu",
      "port|2053",
      "type|1",
      "#maint|Maintenance",
      "beta_server|ws.creativeps.eu",
      "beta_port|2053",
      "beta_type|1",
      "type2|0",
      "meta|localhost",
      "RTENDMARKERBS1001",
      "",
    ].join("\n");
    return c.body(body, 200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    });
  });

  // Browser error telemetry hook (logs/client.err.log)
  app.post("/api/client-error", async (c) => {
    try {
      const raw = (await c.req.text()).slice(0, 4000).replace(/\s+/g, " ");
      mkdirSync(paths.logsDir, { recursive: true });
      const file = join(paths.logsDir, "client.err.log");
      if (existsSync(file) && statSync(file).size > 4 * 1024 * 1024) {
        writeFileSync(file, "");
      }
      appendFileSync(file, `${new Date().toISOString()} ${raw}\n`);
    } catch {
      // ignore disk errors for telemetry
    }
    return c.body(null, 204);
  });

  // Native console autofill item names derived from GrowServer's items.dat
  app.get("/api/autofill-items", (c) => {
    const itemsV18 = getActiveItemsV18(cacheDirs);
    if (!itemsV18) {
      return c.body("", 200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
    }
    const acceptEncoding = c.req.header("accept-encoding") ?? "";
    if (/\bgzip\b/i.test(acceptEncoding)) {
      return c.body(new Uint8Array(itemsV18.autofillGzip), 200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Encoding": "gzip",
        "Cache-Control": "public, max-age=3600",
      });
    }
    return c.body(itemsV18.autofillText, 200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    });
  });

  // 32x32 PNG item icons rendered straight from GrowServer's growserver-cache/*.rttex
  app.get("/api/item-icon/:itemSpec", (c) => {
    const rawSpec = (c.req.param("itemSpec") || "").replace(/\.png$/i, "");
    const itemId = Number(rawSpec);
    const png = iconRenderer.getIconPng(itemId);
    return c.body(new Uint8Array(png), 200, {
      "Content-Type": "image/png",
      "Content-Length": String(png.byteLength),
      "Cache-Control": "public, max-age=86400",
    });
  });

  // Lightweight player head portrait upload/fetch used by NativeChatHeads.js
  app.post("/api/player-head", async (c) => {
    try {
      const cid = (c.req.query("cid") || c.req.header("x-client-id") || "").replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 64);
      if (!cid) return c.body(null, 400);
      const body = new Uint8Array(await c.req.arrayBuffer());
      if (body.byteLength === 0 || body.byteLength > 256 * 1024) return c.body(null, 413);
      if (playerHeads.size >= 512) {
        const oldest = playerHeads.keys().next().value;
        if (oldest !== undefined) playerHeads.delete(oldest);
      }
      playerHeads.set(cid, Buffer.from(body));
      return c.body(null, 204);
    } catch {
      return c.body(null, 400);
    }
  });

  app.get("/api/player-head", (c) => {
    const cid = (c.req.query("cid") || "").replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 64);
    const png = cid ? playerHeads.get(cid) : undefined;
    if (!png) return c.text("Not Found", 404);
    return c.body(new Uint8Array(png), 200, {
      "Content-Type": "image/png",
      "Cache-Control": "public, max-age=30",
    });
  });

  // Discord / status / renderworld preview endpoints queried by copied UI scripts
  app.get("/api/discord/status", (c) =>
    c.json({ configured: false }, 200, { "Cache-Control": "no-store" }),
  );

  app.get("/api/status", (c) => {
    const itemsV18 = getActiveItemsV18(cacheDirs);
    return c.json({
      ok: true,
      architecture: "GrowServer",
      engine: "ReGrowtopia 1.50 WASM (copied from gt-localhost)",
      assetMode: "growserver-cache",
      serverName: config.serverName,
      onlinePlayers: serverManager.getTotalPlayersCount(),
      loadedWorlds: worldManager.worlds.size,
      itemsVersion: itemsV18?.version ?? 0,
      itemsSourceVersion: itemsV18?.sourceVersion ?? 0,
      itemsCount: itemsV18?.itemCount ?? 0,
      itemsHash: itemsV18?.hash ?? 0,
      playerTributeHash: playerTributeHash ?? 0,
    });
  });

  app.get("/api/renderworld/worlds", (c) => {
    const names = Array.from(worldManager.worlds.keys()).sort();
    return c.json(names, 200, { "Cache-Control": "no-store" });
  });

  // VFS override manifest: GrowServer custom compiled assets + owner overrides + discord_logo.rttex
  app.get("/cache/overrides.json", (c) => {
    const set = new Set<string>();
    for (const rel of collectFilesRecursive(paths.publicCacheDir)) {
      set.add(rel);
    }
    for (const customDir of paths.customCdnDirs) {
      for (const rel of collectFilesRecursive(customDir)) {
        if (rel.endsWith(".rttex") || rel.endsWith(".xml") || rel.endsWith(".wav") || rel.endsWith(".ogg")) {
          set.add(rel);
        }
      }
    }
    if (existsSync(join(paths.publicDir, "GameData", "discord_logo.rttex"))) {
      set.add("game/discord_logo.rttex");
    }
    return c.json(Array.from(set).sort(), 200, { "Cache-Control": "no-cache" });
  });

  // Custom Discord icon texture tracked in web/public/GameData/
  const serveDiscordLogo = async (c: Context) => {
    const logoPath = join(paths.publicDir, "GameData", "discord_logo.rttex");
    if (!existsSync(logoPath)) return c.text("Not Found", 404);
    const data = await readFile(logoPath);
    return c.body(new Uint8Array(data), 200, {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "no-cache",
    });
  };
  app.get("/cache/game/discord_logo.rttex", serveDiscordLogo);
  app.get("/cache/discord_logo.rttex", serveDiscordLogo);

  // /cache/* — serves GrowServer's compiled v18 items.dat, player_tribute.dat, custom items, and growserver-cache/!
  app.get("/cache/*", async (c) => {
    const rawRel = c.req.path.slice("/cache/".length);
    let decodedRel = rawRel;
    try {
      decodedRel = decodeURIComponent(rawRel);
    } catch {
      return c.text("Bad Request", 400);
    }
    const relPosix = decodedRel.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!relPosix || relPosix.includes("..") || relPosix.includes("\0")) {
      return c.text("Bad Request", 400);
    }

    if (relPosix === "items.dat") {
      const itemsV18 = getActiveItemsV18(cacheDirs);
      if (!itemsV18) return c.text("items.dat not loaded yet", 503);
      return c.body(new Uint8Array(itemsV18.raw), 200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(itemsV18.raw.byteLength),
        "X-Items-Version": String(itemsV18.version),
        "X-Items-Source-Version": String(itemsV18.sourceVersion),
        "X-Items-Hash": String(itemsV18.hash),
        "Cache-Control": "no-store",
      });
    }

    if (relPosix === "player_tribute.dat" && playerTributeRaw) {
      return c.body(new Uint8Array(playerTributeRaw), 200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(playerTributeRaw.byteLength),
        "Cache-Control": "no-store",
      });
    }

    // 1. Owner overrides in web/public/cache/
    const ownerPath = resolveSafeSubpath(paths.publicCacheDir, relPosix);
    if (ownerPath && existsSync(ownerPath)) {
      const st = await stat(ownerPath);
      if (st.isFile() && st.size > 0) {
        const data = await readFile(ownerPath);
        return c.body(new Uint8Array(data), 200, {
          "Content-Type": getGtMimeType(ownerPath),
          "Content-Length": String(data.byteLength),
          "Cache-Control": "no-cache",
        });
      }
    }

    // 2. GrowServer custom compiled item assets (resources/cdn-static & src/resources/custom-items)
    for (const customDir of paths.customCdnDirs) {
      const hit = resolveSafeSubpath(customDir, relPosix);
      if (!hit || !existsSync(hit)) continue;
      const st = await stat(hit);
      if (st.isFile() && st.size > 0) {
        const data = await readFile(hit);
        return c.body(new Uint8Array(data), 200, {
          "Content-Type": getGtMimeType(hit),
          "Content-Length": String(data.byteLength),
          "Cache-Control": "public, max-age=3600",
        });
      }
    }

    // 3. GrowServer's v5.62 cache (`growserver-cache/public/growtopia/*`) with audio `.wav`/`.mp3` -> `.ogg` & XML renderer fallback
    const candidates = [relPosix];
    if (relPosix.endsWith(".mp3")) {
      const baseNoExt = posix.basename(relPosix, ".mp3");
      candidates.push(`audio/ogg/${baseNoExt}.ogg`);
      candidates.push(relPosix.slice(0, -4) + ".ogg");
    } else if (relPosix.endsWith(".wav")) {
      candidates.push(relPosix.slice(0, -4) + ".ogg");
    } else if (relPosix.endsWith(".xml") && !relPosix.startsWith("GameData/")) {
      const baseName = posix.basename(relPosix);
      candidates.push(`GameData/ItemRenderers/${baseName}`);
    }
    for (const candidate of candidates) {
      const cacheHit = resolveSafeSubpath(paths.cdnCacheDir, candidate);
      if (!cacheHit || !existsSync(cacheHit)) continue;
      const st = await stat(cacheHit);
      if (!st.isFile() || st.size <= 0) continue;
      const etag = `W/"${st.size}-${Math.floor(st.mtimeMs)}"`;
      if (c.req.header("if-none-match") === etag) {
        return c.body(null, 304, { ETag: etag });
      }
      const data = await readFile(cacheHit);
      return c.body(new Uint8Array(data), 200, {
        "Content-Type": getGtMimeType(cacheHit),
        "Content-Length": String(data.byteLength),
        ETag: etag,
        "Cache-Control": "public, max-age=3600",
      });
    }

    // 4. Branded banner fallback from BrandingAssets.js (if news_banner*.rttex requested)
    if (
      relPosix === "interface/large/news_banner.rttex" ||
      relPosix === "interface/large/news_banner_hd.rttex" ||
      relPosix === "interface/large/news_banner_split.rttex"
    ) {
      if (!cachedBannerBytes) {
        const assetJsPath = join(paths.publicDir, "WebLoaderData", "BrandingAssets.js");
        if (existsSync(assetJsPath)) {
          const assetJs = readFileSync(assetJsPath, "utf8");
          const match = assetJs.match(/^[^=]+=\s*(\{[\s\S]*\});?\s*$/);
          if (match?.[1]) {
            const parsed = JSON.parse(match[1]) as { banner?: string };
            if (parsed.banner) {
              cachedBannerBytes = Buffer.from(parsed.banner, "base64");
            }
          }
        }
      }
      if (cachedBannerBytes) {
        return c.body(new Uint8Array(cachedBannerBytes), 200, {
          "Content-Type": "application/octet-stream",
          "Cache-Control": "public, max-age=3600",
        });
      }
    }

    return c.text("Not Found", 404);
  });

  // Also allow `/growtopia/*` fallback to GrowServer's cache (in case any direct reference isn't rewritten)
  app.get("/growtopia/*", async (c) => {
    const rawRel = c.req.path.slice("/growtopia/".length);
    if (rawRel === "server_data.php") return c.text("Not Found", 404);
    let decodedRel = rawRel;
    try {
      decodedRel = decodeURIComponent(rawRel);
    } catch {
      return c.text("Bad Request", 400);
    }
    const gtCandidates = [decodedRel];
    if (decodedRel.endsWith(".mp3")) {
      const baseNoExt = posix.basename(decodedRel, ".mp3");
      gtCandidates.push(`audio/ogg/${baseNoExt}.ogg`);
      gtCandidates.push(decodedRel.slice(0, -4) + ".ogg");
    } else if (decodedRel.endsWith(".wav")) {
      gtCandidates.push(decodedRel.slice(0, -4) + ".ogg");
    }
    for (const candidate of gtCandidates) {
      const cacheHit = resolveSafeSubpath(paths.cdnCacheDir, candidate);
      if (cacheHit && existsSync(cacheHit)) {
        const st = await stat(cacheHit);
        if (st.isFile() && st.size > 0) {
          const data = await readFile(cacheHit);
          return c.body(new Uint8Array(data), 200, {
            "Content-Type": getGtMimeType(cacheHit),
            "Content-Length": String(data.byteLength),
            "Cache-Control": "public, max-age=3600",
          });
        }
      }
    }
    return c.text("Not Found", 404);
  });

  return { paths, config, cacheDirs };
}
