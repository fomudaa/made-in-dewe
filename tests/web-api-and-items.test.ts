import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { ItemsDat } from "grow-items";
import { inflateSync } from "zlib";
import { LOGIN_TYPE, PLAYER_ROLE } from "../src/constants";
import { AccountDB, PlayerDB, SessionDB } from "../src/database/services";
import type { AccountRecord, PlayerRecord, SessionRecord } from "../src/database/tables";
import { auditItemAssets, initItems, items, itemsHash, itemsModifiedHash, itemsModifiedRaw, itemsRaw } from "../src/game/item/item-info";
import { createLoginData } from "../src/services/login-server";
import { createWebApiApp } from "../src/services/web-api";

describe("items.dat v5.62 integration and login-server accountAge", () => {
  beforeAll(async () => {
    await initItems();
  });

  test("loads items-v5.62.dat with expected version, count, names, and raw Proton hash", async () => {
    expect(items.meta.version).toBe(27);
    expect(items.meta.itemCount).toBe(16580);
    expect(itemsHash).toBe(1849942333);
    expect(itemsRaw.byteLength).toBe(5795521);

    expect(items.meta.items.get(2)?.name).toBe("Dirt");
    expect(items.meta.items.get(18)?.name).toBe("Fist");
    expect(items.meta.items.get(32)?.name).toBe("Wrench");
    expect(items.meta.items.get(242)?.name).toBe("World Lock");

    // Re-decode modified items.dat that will be served to browser clients.
    const roundTrip = new ItemsDat(Array.from(itemsModifiedRaw));
    await roundTrip.decode();
    expect(roundTrip.meta.version).toBe(27);
    expect(roundTrip.meta.itemCount).toBe(16580);
  });

  test("audits item assets against growserver-cache without faking missing files", async () => {
    const report = await auditItemAssets("growserver-cache/public/growtopia");
    expect(report.texturesChecked).toBeGreaterThanOrEqual(109);
    // All 109 vanilla item.texture sheets must exist (only custom-item overrides live in resources/cdn-static).
    const vanillaMissing = report.missingTextures.filter((t) => !t.includes("growserver/"));
    expect(vanillaMissing).toEqual([]);
    expect(report.oggFallbacks).toBe(46);
    expect(report.missingExtraFiles.length).toBe(20);
  });

  test("createLoginData aligns accountAge to 2", () => {
    const parsed = JSON.parse(createLoginData("tok", "tankIDName|demo", LOGIN_TYPE.LOGIN, "demo"));
    expect(parsed.status).toBe("success");
    expect(parsed.accountAge).toBe(2);
    expect(typeof parsed.token).toBe("string");
  });
});

describe("browser auth JSON API and CDN asset server", () => {
  let players: PlayerRecord[] = [];
  let accounts: AccountRecord[] = [];
  let sessions: SessionRecord[] = [];
  let nextPlayerId = 1;
  let nextSessionSeq = 1;

  const spies: Array<{ mockRestore(): void }> = [];

  function installInMemoryAuthDb() {
    players = [];
    accounts = [];
    sessions = [];
    nextPlayerId = 1;
    nextSessionSeq = 1;

    spies.push(
      spyOn(PlayerDB, "exists").mockImplementation(async (name: string) =>
        players.some((p) => p.name.toLowerCase() === name.toLowerCase()),
      ),
      spyOn(PlayerDB, "getByName").mockImplementation(async (name: string) =>
        players.find((p) => p.name.toLowerCase() === name.toLowerCase()),
      ),
      spyOn(PlayerDB, "create").mockImplementation(async (input) => {
        const now = new Date().toISOString();
        const rec: PlayerRecord = {
          id: nextPlayerId++,
          mac: input.mac ?? null,
          ip: input.ip ?? "127.0.0.1",
          name: input.name.toLowerCase(),
          display_name: input.display_name ?? input.name,
          email: null,
          email_verified: 0,
          password: input.password ?? null,
          last_seen_time: null,
          rid: input.rid ?? new Uint8Array(16),
          platform_type: input.platform_type ?? 9,
          gid: input.gid ?? new Uint8Array(16),
          inventory: null,
          role_id: PLAYER_ROLE.BASIC,
          vid: input.vid ?? new Uint8Array(16),
          hash: input.hash ?? 0,
          sid: input.sid ?? new Uint8Array(16),
          skin_color: input.skin_color ?? 0x8295c3ff,
          gems: input.gems ?? 0,
          level: input.level ?? 1,
          xp: input.xp ?? 0,
          playtime: 0,
          play_mods: null,
          quest_data: null,
          home_world: null,
          created_at: now,
          updated_at: now,
          deleted_at: null,
        };
        players.push(rec);
        return rec;
      }),
      spyOn(PlayerDB, "updateLastSeen").mockImplementation(async () => {}),
      spyOn(AccountDB, "getByProvider").mockImplementation(async (provider, accountId) =>
        accounts.find((a) => a.provider_id === provider && a.account_id.toLowerCase() === accountId.toLowerCase()),
      ),
      spyOn(AccountDB, "getWithPlayer").mockImplementation(async (provider, accountId) => {
        const account = accounts.find(
          (a) => a.provider_id === provider && a.account_id.toLowerCase() === accountId.toLowerCase(),
        );
        if (!account) return undefined;
        const player = players.find((p) => p.id === account.player_id);
        return player ? { account, player } : undefined;
      }),
      spyOn(AccountDB, "create").mockImplementation(async (input) => {
        const now = new Date().toISOString();
        const rec: AccountRecord = {
          id: `acc-${accounts.length + 1}`,
          player_id: input.player_id,
          provider_id: input.provider_id,
          account_id: input.account_id.toLowerCase(),
          password: input.password ?? null,
          access_token: null,
          refresh_token: null,
          access_token_expires_at: null,
          refresh_token_expires_at: null,
          scope: null,
          id_token: null,
          created_at: now,
          updated_at: now,
        };
        accounts.push(rec);
        return rec;
      }),
      spyOn(SessionDB, "create").mockImplementation(async (playerId, opts) => {
        const now = new Date().toISOString();
        const rec: SessionRecord = {
          id: `sess-${nextSessionSeq}`,
          player_id: playerId,
          token: `opaque-session-token-${nextSessionSeq++}`,
          ip_address: opts?.ipAddress ?? "127.0.0.1",
          user_agent: opts?.userAgent ?? null,
          expires_at: new Date(Date.now() + 86_400_000).toISOString(),
          created_at: now,
          updated_at: now,
        };
        sessions.push(rec);
        return rec;
      }),
      spyOn(SessionDB, "getWithPlayer").mockImplementation(async (token) => {
        const session = sessions.find((s) => s.token === token);
        if (!session) return undefined;
        const player = players.find((p) => p.id === session.player_id);
        return player ? { session, player } : undefined;
      }),
      spyOn(SessionDB, "deleteByToken").mockImplementation(async (token) => {
        sessions = sessions.filter((s) => s.token !== token);
      }),
    );
  }

  afterEach(() => {
    while (spies.length > 0) spies.pop()!.mockRestore();
  });

  test("register, login, session check, logout, and duplicate/invalid rejection", async () => {
    installInMemoryAuthDb();
    const app = createWebApiApp({ allowedOrigins: ["https://play.example"] });

    // Invalid input -> 400
    const badRes = await app.request("/api/web/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://play.example" },
      body: JSON.stringify({ growId: "a", password: "123" }),
    });
    expect(badRes.status).toBe(400);
    expect(badRes.headers.get("access-control-allow-origin")).toBe("https://play.example");

    // Register -> 201
    const regRes = await app.request("/api/web/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://play.example" },
      body: JSON.stringify({ growId: "BuilderOne", password: "secretpassword", confirmPassword: "secretpassword" }),
    });
    expect(regRes.status).toBe(201);
    const regJson = (await regRes.json()) as {
      status: string;
      sessionToken: string;
      wsPath: string;
      player: Record<string, unknown>;
    };
    expect(regJson.status).toBe("ok");
    expect(regJson.wsPath).toBe("/ws");
    expect(regJson.sessionToken).toBe("opaque-session-token-1");
    expect(regJson.player.name).toBe("builderone");
    expect(regJson.player.displayName).toBe("BuilderOne");
    expect(regJson.player.password).toBeUndefined();

    // Duplicate -> 409
    const dupRes = await app.request("/api/web/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ growId: "builderone", password: "secretpassword" }),
    });
    expect(dupRes.status).toBe(409);

    // Wrong password -> 401
    const wrongRes = await app.request("/api/web/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ growId: "BuilderOne", password: "wrongpassword" }),
    });
    expect(wrongRes.status).toBe(401);

    // Valid login -> 200 with fresh opaque token
    const loginRes = await app.request("/api/web/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ growId: "BuilderOne", password: "secretpassword" }),
    });
    expect(loginRes.status).toBe(200);
    const loginJson = (await loginRes.json()) as { sessionToken: string };
    expect(loginJson.sessionToken).toBe("opaque-session-token-2");

    // Session verification -> 200
    const sessRes = await app.request("/api/web/session", {
      headers: { Authorization: `Bearer ${loginJson.sessionToken}` },
    });
    expect(sessRes.status).toBe(200);

    // Logout -> revokes token -> subsequent session returns 401
    const logoutRes = await app.request("/api/web/logout", {
      method: "POST",
      headers: { Authorization: `Bearer ${loginJson.sessionToken}` },
    });
    expect(logoutRes.status).toBe(200);

    const revokedRes = await app.request("/api/web/session", {
      headers: { Authorization: `Bearer ${loginJson.sessionToken}` },
    });
    expect(revokedRes.status).toBe(401);

    // Disallowed CORS origin -> 403
    const evilRes = await app.request("/api/web/meta", {
      headers: { Origin: "https://evil.example" },
    });
    expect(evilRes.status).toBe(403);
  });

  test("rate limits auth bursts with 429", async () => {
    installInMemoryAuthDb();
    const app = createWebApiApp({ authBurst: 2, authRatePerMinute: 1 });

    const req = () =>
      app.request("/api/web/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "203.0.113.10" },
        body: JSON.stringify({ growId: "nobody", password: "password123" }),
      });

    expect((await req()).status).toBe(401);
    expect((await req()).status).toBe(401);
    expect((await req()).status).toBe(429);
  });

  test("serves versioned items.dat, compressed items.dat.z, and real .rttex assets with ETag/304", async () => {
    const app = createWebApiApp();

    const metaRes = await app.request("/api/web/meta");
    expect(metaRes.status).toBe(200);
    const meta = (await metaRes.json()) as {
      items: { version: number; count: number; hash: number; modifiedHash: number; compressedUrl: string };
    };
    expect(meta.items.version).toBe(27);
    expect(meta.items.count).toBe(16580);
    expect(meta.items.hash).toBe(1849942333);
    expect(meta.items.modifiedHash).toBe(itemsModifiedHash);

    const itemsZRes = await app.request(meta.items.compressedUrl);
    expect(itemsZRes.status).toBe(200);
    expect(itemsZRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const etag = itemsZRes.headers.get("etag")!;
    expect(etag).toBeTruthy();
    const inflated = inflateSync(Buffer.from(await itemsZRes.arrayBuffer()));
    expect(inflated.equals(itemsModifiedRaw)).toBe(true);

    const notModRes = await app.request(meta.items.compressedUrl, {
      headers: { "If-None-Match": etag },
    });
    expect(notModRes.status).toBe(304);

    // Real Growtopia v5.62 RTTEX texture sheet from growserver-cache.
    const texRes = await app.request(`/cdn/growtopia/game/tiles_page1.rttex?v=${itemsModifiedHash}`);
    expect(texRes.status).toBe(200);
    expect(texRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const texBytes = new Uint8Array(await texRes.arrayBuffer());
    expect(Buffer.from(texBytes.subarray(0, 6)).toString("ascii")).toBe("RTPACK");

    const tex304 = await app.request(`/cdn/growtopia/game/tiles_page1.rttex?v=${itemsModifiedHash}`, {
      headers: { "If-None-Match": texRes.headers.get("etag")! },
    });
    expect(tex304.status).toBe(304);

    // Traversal blocked
    const travRes = await app.request("/cdn/growtopia/..%2F..%2Fpackage.json");
    expect(travRes.status).toBe(403);

    // Missing asset returns honest 404 JSON
    const missingRes = await app.request("/cdn/growtopia/game/does_not_exist_12345.rttex");
    expect(missingRes.status).toBe(404);
  });
});
