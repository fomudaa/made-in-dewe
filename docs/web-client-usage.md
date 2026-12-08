# GrowServer Web Client — Usage & Deployment Guide

This guide explains how to run, verify, configure, and deploy the browser web client (`web/`) copied directly from `gt-localhost/` (**ReGrowtopia 1.50 Emscripten WASM + WebGL + RmlUi**), wired directly into **GrowServer's authoritative game server** and **GrowServer's cache** (`growserver-cache/` + `items-v5.62.dat`) — completely replacing `gt-localhost`'s built-in server.

All browser features are gated behind `WEB_CLIENT=1`. When unset or `0`, GrowServer runs strictly in native mode with **zero changes** to hosts, Caddy, login portal, CDN, or UDP ENet gameplay.

---

## 1. Architecture Summary

- **Real copied `gt-localhost` WASM client (`web/`)**:
  - `web/public/` — Copied from `gt-localhost/public/` (`index.html`, `MagnoliaClient-1.50.js`, `WebLoaderData/*`, `GameData/*`, `branding/*`, `intro-assets/*`, `manifest.json`, `ui-assets.json`, etc.).
  - `web/data/client/upstream.wasm` — Audited `ReGrowtopia-1.50` binary (`4.6 MiB`, SHA-256 `9e5a82fa90926a8f33f651c672d7eed276538db51b083bfad034d1e7a2cf556d`), patched on startup by the verbatim copied patchers under `src/services/gt-web/client-patcher/`.
  - `web/data/enet_codec.wasm` — Extracted native ENet range coder WASM module.
  - `web/config/server.json` — Branding, splashes, sidebar HUD, health bar, autofill label, and menu button toggles (override server name anytime with `GT_WEB_SERVER_NAME`).
  - `client.data` (`341,708,818` B, split into 17 × 20 MiB parts) — Streamed via HTTP `Range` (`206 Partial Content`) at `/client/client.data` from `web/data/client/parts/` if present, automatically falling back to `gt-localhost/data/client/parts/` (so the 326 MiB binary package is not duplicated in Git). On `localhost`/`127.0.0.1`, local `/client/client.data` is preferred first with CDN fallback; on remote hosts, CDN is tried first with `/client/client.data` fallback.
- **Shared authoritative GrowServer backend (`src/services/ws-gateway.ts` + `src/services/gt-web/`)**:
  - `GET /enet?cid=<deviceId>` (`Sec-WebSocket-Protocol: binary`) — ENet-over-WebSocket (`ENetServerPeer` + `zlib.crc32` + `enet_codec.wasm`) bridged via `GtWasmTransportPeer` implementing `TransportPeer`.
  - Browser WASM players and native APK/PC UDP ENet (`17091`) players share the **exact same `World` instances, SQLite database (`PlayerDB`/`AccountDB`), store, locks, commands, and chat in real time**.
  - **Protocol compatibility adapter (`src/services/gt-web/protocol-adapter.ts`)** transparently adapts outgoing `v5.62` packets for `ReGrowtopia-1.50` (`proto=209`) while leaving native ENet UDP `17091` and raw `/ws` peers untouched:
    - `items.dat` v27 → **v18** (`src/services/gt-web/items-v18.ts`, all 16,580 items + custom items like `#8900 banner.rttex`)
    - `OnSuperMainStartAcceptLogonHrdxs47254722215a` (`itemsV18Hash`, `localhost`, `cache/`, `proto=209|...|reprotocol=3|`)
    - `SEND_MAP_DATA` `v0x19` → `v4` (including Sign `-1` → `0` trailer fix, Lock 8-byte `v0x19` trailer strip, Xenonite `fg 2072` 1-byte extra fix) and matching `SEND_TILE_UPDATE_DATA{,_MULTIPLE}` conversion
    - `SEND_INVENTORY_STATE` clears bit 8 equipped flag so `OnSetClothing` doesn't XOR-unequip on join
    - `OnSetBux` `int64` → `int32`
    - Drops `5.47+`-only `OnSetFeatureEnableFlags` & `OnRequestHoustonPricing`
  - **Authentication (`src/services/gt-web/logon.ts`)**:
    - Registered GrowID (`tankIDName` + `tankIDPass`): verified directly via GrowServer's `PlayerDB` / `AccountDB` (`provider_id = "credential"`) and `Bun.password.verify()`.
    - Guest accounts (`requestedName`): persisted in GrowServer's SQLite database via `AccountDB` (`provider_id = "guest_device"`). Clicking **Get a GrowID** (`action|growid`) in the Pause Menu upgrades the guest account in-place to a password-protected GrowID usable on both Web and Android/PC.
- **GrowServer cache serving (`src/services/gt-web/routes.ts`)**:
  - `GET /cache/items.dat` — v18 `items.dat` compiled live from GrowServer's `itemsModifiedRaw` (`items-v5.62.dat` + custom items), with `textureHash`, `extraFileHash`, and `itemRendererHash` synced against `growserver-cache/`.
  - `GET /cache/player_tribute.dat` — GrowServer's compiled `.cache/player-tribute.dat`.
  - `GET /cache/overrides.json` — Preload list including compiled GrowServer custom items (e.g. `growserver/interface/banner.rttex`) and `game/discord_logo.rttex`.
  - `GET /cache/*` — Resolves in order: `web/public/cache/` (owner overrides) → `resources/cdn-static/` & `src/resources/custom-items/` (GrowServer custom items) → **`growserver-cache/public/growtopia/`** (`.rttex`, `.wav` with `.ogg` fallback, `GameData/ItemRenderers/*.xml`).
  - Also exposes `/server-config.js`, `/api/client-readiness`, `/api/status`, `/api/autofill-items`, `/api/item-icon/:id.png` (rendered live from `growserver-cache` `.rttex` sheets), `/api/player-head`, `/api/client-error`, `/growtopia/server_data.php`, `/reEhtkssvWbhygankja.txt`, `/splashes.txt`, plus legacy `/ws`, `/api/web/*`, and `/cdn/*`.
  - Sends `COOP: same-origin` / `COEP: credentialless` on top-level document loads and automatically skips them when `Sec-Fetch-Dest: iframe` so embedded previews work cleanly.

---

## 2. Prerequisites

- [Bun](https://bun.sh) `>= 1.3` (tested on `bun 1.4.5`)
- Install dependencies:
  ```bash
  bun install --frozen-lockfile
  ```
- First-time server setup (skip wiki if offline):
  ```bash
  bun run src/index.ts setup --skip-wiki
  ```
- GrowServer `items.dat` (`itemsdat-archive/items-v5.62.dat`, auto-copied to `.cache/items.dat`) and `growserver-cache/public/growtopia/`.

---

## 3. Running Locally

Verify copied client files, `upstream.wasm` SHA-256 patching, `client.data` parts, and GrowServer cache:

```bash
bun run build:web
```

Start GrowServer with the web client enabled (single port `17903` + native UDP ENet `17091`):

```bash
WEB_CLIENT=1 bun run start
# or
bun run start:web
```

Open **`http://localhost:17903`** in Chrome/Edge/Firefox/Safari with WebGL enabled. Native APK/PC clients can join UDP port `17091` at the same time and play in the same worlds.

---

## 4. Configuration & Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `WEB_CLIENT` | `0` | Set to `1` to enable the web gateway on `WEB_PORT` |
| `WEB_PORT` / `WEB_WS_PORT` | `17903` | Single HTTP + `/enet` + `/ws` port |
| `WEB_CDN_CACHE_DIR` | `growserver-cache/public/growtopia` | GrowServer cache root served on `/cache/*` and `/cdn/growtopia/*` |
| `WEB_DIST_DIR` | `web/public` | Static web client directory |
| `GT_WEB_SERVER_NAME` | `web/config/server.json` (`MagnoliaPS`) | Override displayed server name (printable ASCII, max 18 chars for WASM patch) |
| `WEB_CLIENT_ORIGIN` | `*` | Optional comma-separated WebSocket `Origin` allowlist |
| `WEB_CORS_ORIGINS` | `*` | Optional comma-separated HTTP CORS allowlist |
| `WEB_MAX_CONNECTIONS` | `1024` | Max concurrent browser WebSocket connections |

---

## 5. Production Deployment with Caddy

See `src/resources/caddy/Caddyfile.web` for a single-domain HTTPS/WSS reverse proxy configuration forwarding `/enet`, `/ws`, `/api/web/*`, `/cdn/*`, `/cache/*`, `/client/*`, and static files to `localhost:17903`.

> **Note before deleting `gt-localhost/`**: Move `gt-localhost/data/client/parts/` into `web/data/client/parts/` first if you want offline/local `/client/client.data` streaming to remain available without relying on the CDN fallback.
