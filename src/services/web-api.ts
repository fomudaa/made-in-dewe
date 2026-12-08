import { Hono, type Context } from "hono";
import { readFile, stat } from "fs/promises";
import { dirname, extname, join, resolve } from "path";
import { z } from "zod";
import { WEB } from "../constants";
import { serverConfig } from "../configs/server-config";
import { AccountDB, PlayerDB, SessionDB } from "../database/services";
import {
  items,
  itemsCompressed,
  itemsHash,
  itemsModifiedCompressed,
  itemsModifiedHash,
  itemsModifiedRaw,
  itemsRaw,
} from "../game/item/item-info";
import { serverManager } from "../game/server/server-manager";
import { Collection } from "../utils/collection";
import { logger } from "../utils/logger";
import { getActiveWebSocketGateway } from "./ws-gateway";
import { registerGtWebRoutes } from "./gt-web/routes";

const webLogger = logger.child({ service: "WebAPI" });

/**
 * Browser GrowID login payload schema (matches native login rules).
 */
const WebLoginSchema = z.object({
  growId: z
    .string()
    .trim()
    .min(3, "GrowID must be at least 3 characters long")
    .max(18, "GrowID must not exceed 18 characters")
    .regex(/^[a-zA-Z0-9_]+$/, "GrowID can only contain letters, numbers, and underscores"),
  password: z.string().min(6, "Password must be at least 6 characters long").max(128, "Password must not exceed 128 characters"),
});

/**
 * Browser GrowID registration payload schema (matches native registration rules).
 */
const WebRegisterSchema = WebLoginSchema.extend({
  confirmPassword: z.string().optional(),
}).refine((val) => val.confirmPassword === undefined || val.confirmPassword === val.password, {
  message: "Passwords do not match",
  path: ["confirmPassword"],
});

/** Configurable options for creating the browser HTTP API / asset app. */
export interface WebApiOptions {
  /** Allowed CORS origins; defaults to `WEB_CORS_ORIGINS` env or `*` when unset. */
  allowedOrigins?: string[];
  /** Directory containing Growtopia client assets (`game/`, `audio/`, `interface/`, etc.). */
  cdnCacheDir?: string;
  /** Directory containing custom-item compiled assets (`resources/cdn-static`). */
  customCdnDir?: string;
  /** Directory containing built static SPA output (`web/dist`). */
  distDir?: string;
  /** Optional auth requests-per-minute limit per IP (default 15, burst 25). */
  authRatePerMinute?: number;
  authBurst?: number;
}

interface AuthBucket {
  tokens: number;
  lastRefill: number;
}

/** Platform identifier recorded in `players.platform_type` for browser registrations. */
const WEB_PLATFORM_TYPE = 9;

/** Parses comma-separated allowed origins from `WEB_CORS_ORIGINS`. */
function parseConfiguredCorsOrigins(): string[] {
  const raw = process.env.WEB_CORS_ORIGINS?.trim();
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/** Maps file extensions to explicit MIME Content-Types for CDN & SPA responses. */
function getMimeType(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case ".rttex":
    case ".dat":
    case ".data":
    case ".z":
      return "application/octet-stream";
    case ".wasm":
      return "application/wasm";
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".css":
    case ".rcss":
      return "text/css; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".ico":
      return "image/x-icon";
    case ".mp3":
      return "audio/mpeg";
    case ".wav":
      return "audio/wav";
    case ".ogg":
      return "audio/ogg";
    case ".json":
      return "application/json; charset=utf-8";
    case ".txt":
    case ".md":
      return "text/plain; charset=utf-8";
    case ".xml":
    case ".rml":
      return "application/xml; charset=utf-8";
    case ".woff2":
      return "font/woff2";
    case ".ttf":
      return "font/ttf";
    default:
      return "application/octet-stream";
  }
}

/** Extracts the requester IP address honoring standard reverse-proxy headers. */
function getClientIp(c: Context): string {
  const forwarded = c.req.header("x-forwarded-for");
  if (forwarded) {
    return forwarded.split(",")[0]?.trim() || "127.0.0.1";
  }
  return c.req.header("cf-connecting-ip") || "127.0.0.1";
}

/** Extracts a bearer token from `Authorization: Bearer <token>` or `?token=`. */
function extractBearerToken(c: Context): string {
  const auth = c.req.header("authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return (c.req.query("token") || "").trim();
}

/** Checks whether a path resolves strictly inside `resolvedBase` and points to a regular file. */
async function resolveSafeFile(baseDir: string, relativePath: string): Promise<{ path: string; size: number; mtimeMs: number } | null> {
  if (!relativePath || relativePath.includes("\0") || relativePath.includes("..")) {
    return null;
  }
  const cleanRel = relativePath.replace(/^\/+/, "");
  if (!cleanRel) return null;

  const resolvedBase = resolve(baseDir);
  const candidate = resolve(resolvedBase, cleanRel);
  if (candidate !== resolvedBase && !candidate.startsWith(`${resolvedBase}/`) && !candidate.startsWith(`${resolvedBase}\\`)) {
    return null;
  }

  try {
    const info = await stat(candidate);
    if (!info.isFile()) return null;
    return { path: candidate, size: info.size, mtimeMs: Math.trunc(info.mtimeMs) };
  } catch {
    return null;
  }
}

/**
 * Formats safe player profile fields exposed to browser clients (never includes password hashes or raw RID/MAC).
 */
function formatPublicPlayer(record: {
  id: number;
  name: string;
  display_name: string | null;
  gems: number;
  level: number;
  role_id: number | null;
  skin_color: number;
}) {
  return {
    id: record.id,
    name: record.name,
    displayName: record.display_name || record.name,
    gems: record.gems,
    level: record.level,
    roleId: record.role_id ?? 0,
    skinColor: record.skin_color,
  };
}

/**
 * Creates the Hono HTTP application serving browser auth JSON routes, versioned `items.dat`,
 * local `growserver-cache` static assets, health/meta endpoints, and built `web/dist` files.
 */
export function createWebApiApp(options: WebApiOptions = {}): Hono {
  const app = new Hono();
  const allowedOrigins = options.allowedOrigins ?? parseConfiguredCorsOrigins();
  const cdnCacheDir = options.cdnCacheDir ?? WEB.CDN_CACHE_DIR;
  const customCdnDir = options.customCdnDir ?? join(process.cwd(), "resources", "cdn-static");
  const distDir = options.distDir ?? WEB.DIST_DIR;
  const authRatePerSec = (options.authRatePerMinute ?? 15) / 60;
  const authBurst = options.authBurst ?? 25;

  const authBuckets = new Collection<string, AuthBucket>();
  const loggedMissingAssets = new Set<string>();

  const checkAuthRateLimit = (ip: string): boolean => {
    const now = Date.now();
    let bucket = authBuckets.get(ip);
    if (!bucket) {
      if (authBuckets.size > 4096) {
        authBuckets.clear();
      }
      bucket = { tokens: authBurst, lastRefill: now };
      authBuckets.set(ip, bucket);
    } else {
      const elapsedSec = Math.max(0, (now - bucket.lastRefill) / 1000);
      bucket.tokens = Math.min(authBurst, bucket.tokens + elapsedSec * authRatePerSec);
      bucket.lastRefill = now;
    }

    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  };

  const applyCorsHeaders = (c: Context): boolean => {
    const origin = c.req.header("origin");
    if (allowedOrigins.length === 0) {
      c.header("Access-Control-Allow-Origin", origin || "*");
    } else if (!origin || allowedOrigins.includes(origin) || allowedOrigins.includes("*")) {
      if (origin) {
        c.header("Access-Control-Allow-Origin", origin);
        c.header("Vary", "Origin");
      }
    } else {
      return false;
    }

    c.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    c.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
    c.header("Access-Control-Max-Age", "86400");
    return true;
  };

  app.use("/api/web/*", async (c, next) => {
    const allowed = applyCorsHeaders(c);
    if (c.req.method === "OPTIONS") {
      return allowed ? c.body(null, 204) : c.json({ status: "error", message: "Origin not allowed." }, 403);
    }
    if (!allowed) {
      return c.json({ status: "error", message: "Origin not allowed." }, 403);
    }
    await next();
  });

  app.use("/cdn/*", async (c, next) => {
    const allowed = applyCorsHeaders(c);
    c.header("Cross-Origin-Resource-Policy", "cross-origin");
    if (c.req.method === "OPTIONS") {
      return allowed ? c.body(null, 204) : c.text("Forbidden", 403);
    }
    if (!allowed) {
      return c.text("Forbidden", 403);
    }
    await next();
  });

  app.get("/api/web/health", (c) => {
    const gw = getActiveWebSocketGateway();
    return c.json({
      status: "ok",
      itemsLoaded: Boolean(itemsRaw && items?.meta),
      onlinePlayers: serverManager.players.size,
      wsConnections: gw ? gw.connectionCount() : 0,
    });
  });

  app.get("/api/web/meta", (c) => {
    const activeHash = itemsModifiedHash ?? itemsHash ?? 0;
    const rawHash = itemsHash ?? 0;
    const version = items?.meta?.version ?? 0;
    const count = items?.meta?.itemCount ?? 0;
    return c.json({
      status: "ok",
      serverName: serverConfig?.server?.host || "GrowServer",
      wsPath: WEB.WS_PATH,
      protocol: 216,
      cdnBase: "/cdn/growtopia",
      onlinePlayers: serverManager.players.size,
      items: {
        loaded: Boolean(itemsModifiedRaw || itemsRaw),
        version,
        count,
        hash: rawHash,
        modifiedHash: activeHash,
        url: `/cdn/items.dat?v=${activeHash}`,
        compressedUrl: `/cdn/items.dat.z?v=${activeHash}`,
        byteLength: (itemsModifiedRaw ?? itemsRaw)?.byteLength ?? 0,
        compressedByteLength: (itemsModifiedCompressed ?? itemsCompressed)?.byteLength ?? 0,
      },
    });
  });

  app.post("/api/web/register", async (c) => {
    const ip = getClientIp(c);
    if (!checkAuthRateLimit(ip)) {
      webLogger.warn({ ip }, "web register rate limit exceeded");
      return c.json({ status: "error", message: "Too many attempts. Please wait a moment and try again." }, 429);
    }

    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json({ status: "error", message: "Invalid JSON body." }, 400);
    }

    const parsed = WebRegisterSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ status: "error", message: parsed.error.issues[0]?.message || "Invalid registration input." }, 400);
    }

    const { growId, password } = parsed.data;
    const normalizedName = growId.toLowerCase();

    const [existingPlayer, existingAccount] = await Promise.all([
      PlayerDB.exists(normalizedName),
      AccountDB.getByProvider("credential", normalizedName),
    ]);
    if (existingPlayer || existingAccount) {
      return c.json({ status: "error", message: `GrowID '${growId}' is already registered.` }, 409);
    }

    const hashedPassword = await Bun.password.hash(password);
    const userAgent = c.req.header("user-agent") || null;

    const newPlayer = await PlayerDB.create({
      name: normalizedName,
      display_name: growId,
      password: hashedPassword,
      mac: null,
      ip,
      rid: new Uint8Array(16),
      gid: new Uint8Array(16),
      vid: new Uint8Array(16),
      sid: new Uint8Array(16),
      platform_type: WEB_PLATFORM_TYPE,
      hash: 0,
      gems: 0,
      level: 1,
      xp: 0,
      skin_color: 0x8295c3ff,
    });

    await AccountDB.create({
      player_id: newPlayer.id,
      provider_id: "credential",
      account_id: newPlayer.name,
      password: hashedPassword,
    });

    const session = await SessionDB.create(newPlayer.id, { ipAddress: ip, userAgent, ttlDays: 30 });
    webLogger.info({ playerId: newPlayer.id, name: newPlayer.name, ip }, "web player registered");

    return c.json(
      {
        status: "ok",
        sessionToken: session.token,
        expiresAt: session.expires_at,
        wsPath: WEB.WS_PATH,
        player: formatPublicPlayer(newPlayer),
      },
      201,
    );
  });

  app.post("/api/web/login", async (c) => {
    const ip = getClientIp(c);
    if (!checkAuthRateLimit(ip)) {
      webLogger.warn({ ip }, "web login rate limit exceeded");
      return c.json({ status: "error", message: "Too many login attempts. Please wait a moment and try again." }, 429);
    }

    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json({ status: "error", message: "Invalid JSON body." }, 400);
    }

    const parsed = WebLoginSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ status: "error", message: parsed.error.issues[0]?.message || "Invalid login input." }, 400);
    }

    const { growId, password } = parsed.data;
    const normalizedName = growId.toLowerCase();

    const accountWithPlayer = await AccountDB.getWithPlayer("credential", normalizedName);
    let player = accountWithPlayer?.player;
    let storedHash = accountWithPlayer?.account.password;

    if (!player) {
      const legacy = await PlayerDB.getByName(normalizedName);
      if (legacy && legacy.password) {
        player = legacy;
        storedHash = legacy.password;
        await AccountDB.create({
          player_id: legacy.id,
          provider_id: "credential",
          account_id: legacy.name,
          password: legacy.password,
        }).catch(() => {});
      }
    }

    if (!player || !storedHash) {
      return c.json({ status: "error", message: "Invalid GrowID or password." }, 401);
    }

    const valid = await Bun.password.verify(password, storedHash);
    if (!valid) {
      return c.json({ status: "error", message: "Invalid GrowID or password." }, 401);
    }

    const userAgent = c.req.header("user-agent") || null;
    const session = await SessionDB.create(player.id, { ipAddress: ip, userAgent, ttlDays: 30 });
    await PlayerDB.updateLastSeen(player.id, ip);

    webLogger.info({ playerId: player.id, name: player.name, ip }, "web player logged in");

    return c.json({
      status: "ok",
      sessionToken: session.token,
      expiresAt: session.expires_at,
      wsPath: WEB.WS_PATH,
      player: formatPublicPlayer(player),
    });
  });

  app.get("/api/web/session", async (c) => {
    const token = extractBearerToken(c);
    if (!token) {
      return c.json({ status: "error", message: "Missing session token." }, 401);
    }

    const active = await SessionDB.getWithPlayer(token);
    if (!active) {
      return c.json({ status: "error", message: "Invalid or expired session token." }, 401);
    }

    return c.json({
      status: "ok",
      expiresAt: active.session.expires_at,
      wsPath: WEB.WS_PATH,
      player: formatPublicPlayer(active.player),
    });
  });

  app.post("/api/web/logout", async (c) => {
    const token = extractBearerToken(c);
    if (token) {
      await SessionDB.deleteByToken(token).catch((err) => {
        webLogger.warn({ err }, "failed to revoke web session token");
      });
    }
    return c.json({ status: "ok" });
  });

  const serveItemsDat = (c: Context, compressed: boolean) => {
    const buf = compressed ? (itemsModifiedCompressed ?? itemsCompressed) : (itemsModifiedRaw ?? itemsRaw);
    const activeHash = itemsModifiedHash ?? itemsHash;
    if (!buf || activeHash === undefined) {
      return c.json({ status: "error", message: "items.dat not loaded yet." }, 503);
    }

    const etag = `"items-${activeHash}${compressed ? "-z" : ""}"`;
    if (c.req.header("if-none-match") === etag) {
      return c.body(null, 304, { ETag: etag });
    }

    const versionQuery = c.req.query("v");
    const isImmutable = versionQuery === String(activeHash);
    const headers: Record<string, string> = {
      "Content-Type": "application/octet-stream",
      ETag: etag,
      "X-Items-Hash": String(activeHash),
      "X-Items-Version": String(items?.meta?.version ?? 0),
      "X-Items-Count": String(items?.meta?.itemCount ?? 0),
      "Cache-Control": isImmutable ? "public, max-age=31536000, immutable" : "public, max-age=300, must-revalidate",
    };

    return c.body(new Uint8Array(buf), 200, headers);
  };

  app.get("/cdn/items.dat", (c) => serveItemsDat(c, false));
  app.get("/cdn/items.dat.z", (c) => serveItemsDat(c, true));

  const serveCdnAsset = async (c: Context, relPath: string) => {
    const baseDirs = [
      customCdnDir,
      join(dirname(process.execPath), "resources", "cdn-static"),
      cdnCacheDir,
      join(process.cwd(), cdnCacheDir),
    ];

    const seen = new Set<string>();
    for (const dir of baseDirs) {
      const resolvedDir = resolve(dir);
      if (seen.has(resolvedDir)) continue;
      seen.add(resolvedDir);

      const hit = await resolveSafeFile(resolvedDir, relPath);
      if (!hit) continue;

      const etag = `W/"${hit.size}-${hit.mtimeMs}"`;
      if (c.req.header("if-none-match") === etag) {
        return c.body(null, 304, { ETag: etag });
      }

      const data = await readFile(hit.path);
      const hasVersion = Boolean(c.req.query("v"));
      return c.body(new Uint8Array(data), 200, {
        "Content-Type": getMimeType(hit.path),
        "Content-Length": String(data.byteLength),
        "Accept-Ranges": "bytes",
        ETag: etag,
        "Cache-Control": hasVersion ? "public, max-age=31536000, immutable" : "public, max-age=86400",
      });
    }

    if (!loggedMissingAssets.has(relPath)) {
      loggedMissingAssets.add(relPath);
      webLogger.warn({ path: relPath }, "web cdn asset missing");
    }
    return c.json({ status: "error", message: "Asset not found.", path: relPath }, 404);
  };

  app.get("/cdn/growtopia/*", async (c) => {
    const rawRel = c.req.path.slice("/cdn/growtopia/".length);
    let rel = rawRel;
    try {
      rel = decodeURIComponent(rawRel);
    } catch {
      return c.text("Bad Request", 400);
    }
    if (rel.includes("..") || rel.includes("\0")) {
      return c.text("Forbidden", 403);
    }
    return await serveCdnAsset(c, rel);
  });

  // Mount copied gt-localhost ReGrowtopia 1.50 WASM client routes backed by GrowServer & growserver-cache.
  registerGtWebRoutes(app, {
    cdnCacheDir,
    customCdnDir,
  });

  // Serve static web client files from web/public (copied gt-localhost client) when available.
  app.get("/*", async (c) => {
    const reqPath = c.req.path;
    if (reqPath.startsWith("/api/") || reqPath.startsWith("/cdn/") || reqPath === WEB.WS_PATH || reqPath === WEB.ENET_PATH) {
      return c.text("Not Found", 404);
    }

    const decoded = (() => {
      try {
        return decodeURIComponent(reqPath);
      } catch {
        return "";
      }
    })();

    if (decoded.includes("..") || decoded.includes("\0")) {
      return c.text("Forbidden", 403);
    }

    const rel = decoded === "/" || decoded === "" ? "index.html" : decoded.slice(1);
    const direct = await resolveSafeFile(distDir, rel);
    if (direct) {
      const data = await readFile(direct.path);
      const isHashedAsset = rel.startsWith("assets/");
      return c.body(new Uint8Array(data), 200, {
        "Content-Type": getMimeType(direct.path),
        "Cache-Control": isHashedAsset ? "public, max-age=31536000, immutable" : "no-cache",
      });
    }

    // SPA client-side route fallback (only when index.html exists and request has no file extension).
    if (!extname(rel)) {
      const indexFile = await resolveSafeFile(distDir, "index.html");
      if (indexFile) {
        const html = await readFile(indexFile.path);
        return c.body(new Uint8Array(html), 200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache",
        });
      }
      return c.json(
        {
          status: "ok",
          service: "growserver-web-gateway",
          wsPath: WEB.WS_PATH,
          enetPath: WEB.ENET_PATH,
          hint: "Web client files not found in web/public.",
        },
        200,
      );
    }

    return c.text("Not Found", 404);
  });

  return app;
}
