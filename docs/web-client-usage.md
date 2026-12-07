# GrowServer Web Client — Usage & Deployment Guide

This guide explains how to run, build, configure, and deploy the optional browser client (`web/`) alongside GrowServer's existing native ENet/UDP server (`APK` / `PC`).

All browser features are gated behind `WEB_CLIENT=1`. When unset or `0`, GrowServer runs strictly in native mode with **zero changes** to hosts, Caddy, login portal, CDN, or UDP ENet gameplay.

---

## 1. Architecture Summary

- **Shared authoritative server**: Browser clients connect via direct binary WebSocket frames (`/ws`, subprotocol `binary`) carrying standard Growtopia wire packets (`SERVER_HELLO`, `GENERIC_TEXT`, `GAME_MESSAGE`, `GAME_PACKET` / Tank + VariantList). Both ENet and WebSocket peers implement `TransportPeer` (`src/game/network/transport.ts`) and dispatch into the exact same handlers (`src/game/network/packet-dispatcher.ts`, `GameMessageMap`, `handleTankPacket`).
- **Single-port browser gateway** (default `0.0.0.0:17903`):
  - `GET /ws` — Binary WebSocket game gateway (`src/services/ws-gateway.ts`)
  - `POST /api/web/register`, `POST /api/web/login`, `GET /api/web/session`, `POST /api/web/logout` — JSON auth issuing opaque `SessionDB` tokens (no plaintext passwords stored in tokens)
  - `GET /api/web/meta`, `GET /api/web/health` — Server status & versioned `items.dat` cache-busting metadata
  - `GET /cdn/items.dat?v=<hash>` & `GET /cdn/items.dat.z?v=<hash>` — `items.dat` (raw or zlib-deflated) with `ETag` / `304` and immutable cache headers when `?v=` matches
  - `GET /cdn/growtopia/*?v=<hash>` — Static `.rttex` / `.wav` / `.ogg` assets served from `resources/cdn-static/` (custom items first) then `growserver-cache/public/growtopia/` (missing assets are logged and return `404`, never faked)
  - `GET /*` — Built Vite SPA from `web/dist` (when built)
- **Swappable `AssetProvider`**: The browser client decodes genuine Growtopia v5.62 `.rttex` sheets (with power-of-two stride padding support for non-PoT textures) and plays `.wav`/`.ogg` audio behind the `AssetProvider` interface (`web/src/assets/provider.ts`).

---

## 2. Prerequisites

- [Bun](https://bun.sh) `>= 1.3` (tested on `bun 1.4.5`)
- Dependencies installed:
  ```bash
  bun install --frozen-lockfile
  bun install --cwd web
  ```
- `items.dat` (auto-copied from `itemsdat-archive/items-v5.62.dat` into `.cache/items.dat` on first startup if absent)
- Static game assets under `growserver-cache/public/growtopia/` (or set `WEB_CDN_CACHE_DIR`)

---

## 3. Running Locally

### Option A — Single-Port Production-Style Run (Recommended)

Build the web client once, then start GrowServer with `WEB_CLIENT=1`:

```bash
bun run build:web
WEB_CLIENT=1 bun run start:local
```

Open **`http://localhost:17903`** in a desktop or mobile browser. Native APK/PC clients can simultaneously join on UDP port `17091` and play in the exact same worlds!

### Option B — Vite HMR Development Mode (Two Terminals)

Terminal 1 (GrowServer + WebSocket/API/CDN gateway on `:17903`):
```bash
WEB_CLIENT=1 bun run dev:app
```

Terminal 2 (Vite dev server on `:5173`, proxying `/api`, `/cdn`, and `/ws` to `127.0.0.1:17903`):
```bash
bun run dev:web
```

Open **`http://localhost:5173`**. To point Vite to a non-default gateway port, set `VITE_GATEWAY_URL=http://127.0.0.1:<port>`.

---

## 4. Production Deployment (HTTPS / WSS with Caddy)

Browsers require `https://` and `wss://` in production (especially for mobile play and audio). Use the standalone additive snippet **`src/resources/caddy/Caddyfile.web`** so your existing native `Caddyfile` / `Caddyfile.dev` remain completely untouched:

1. Copy `src/resources/caddy/Caddyfile.web` and replace `play.growserver.test` with your public domain.
2. Remove `tls internal` so Caddy obtains automatic Let's Encrypt TLS certificates.
3. Build the SPA (`bun run build:web`).
4. Start GrowServer with `WEB_CLIENT=1` and restrict origins:
   ```bash
   WEB_CLIENT=1 \
   WEB_CORS_ORIGINS="https://play.yourdomain.com" \
   WEB_WS_ORIGINS="https://play.yourdomain.com" \
   bun run start
   ```
5. Import or run Caddy with your `Caddyfile.web`. Because `/`, `/api/web/*`, `/cdn/*`, and `/ws` all share one origin, there are no mixed-content or cross-origin issues.

---

## 5. Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `WEB_CLIENT` | unset (`off`) | Set `1` / `true` / `yes` to enable the browser HTTP + WebSocket gateway |
| `WEB_WS_PORT` / `WEB_PORT` | `17903` | Port bound by `ws-gateway` + `web-api` (`0.0.0.0`) |
| `WEB_WS_ORIGINS` | unset (allow all) | Comma-separated allowed `Origin` headers for `/ws` upgrades |
| `WEB_CORS_ORIGINS` | unset (allow all) | Comma-separated allowed `Origin` headers for `/api/web/*` and `/cdn/*` |
| `WEB_CDN_CACHE_DIR` | `growserver-cache/public/growtopia` | Directory holding `game/`, `audio/`, `interface/` asset files |
| `WEB_DIST_DIR` | `web/dist` | Directory holding the built Vite SPA bundle |
| `WEB_MAX_CONNECTIONS` | `1024` | Maximum concurrent WebSocket connections (excess closed with HTTP `503`) |
| `WEB_MAX_FRAME_BYTES` | `262144` (256 KiB) | Maximum incoming binary WebSocket frame size (oversized closed with `1009`) |
| `WEB_MAX_BUFFERED_BYTES` | `4194304` (4 MiB) | Per-peer send buffer cap before closing slow clients (`1013`) |
| `WEB_PING_INTERVAL_MS` | `15000` | Server WebSocket keepalive ping interval in ms |
| `WEB_IDLE_TIMEOUT_MS` | `60000` | Disconnect silent WebSocket peers after this many ms (`4000`) |
| `WEB_AUTH_TIMEOUT_MS` | `30000` | Disconnect unauthenticated WebSocket peers after this many ms (`4001`) |
| `VITE_GATEWAY_URL` | `http://127.0.0.1:17903` | Gateway target used by Vite dev proxy (`web/vite.config.ts`) |

---

## 6. Controls

- **Desktop**: `A`/`D` or `←`/`→` move, `W`/`↑`/`Space` jump (double-jump supported), `S`/`↓` drop through platforms, **Click / Hold** tile to punch/place/wrench (double-click door or press `E` to enter), `F` punch facing tile, `1`–`9` hotbar slots, `B` or `Tab` toggle backpack, `Enter` focus chat, `Esc` close dialog / unfocus chat, **Mouse wheel** zoom.
- **Mobile / Touch**: On-screen `◀`/`▶` D-pad, `▲` Jump, `USE` punch/place facing tile, tap/hold any tile in range directly (double-tap door to enter), toggle touch overlay anytime via the `Pad` button in the top bar.

---

## 7. Swapping Custom Pixel-Art Assets Later

To replace temporary Growtopia `.rttex` assets with your own original PNG/WebP pixel art without changing renderer, HUD, or networking code:

1. Implement the `AssetProvider` interface in `web/src/assets/provider.ts` (`getTexture`, `getTextureSync`, `getAudioUrl`, `prefetch`, `getMissingAssets`, `onTextureLoaded`). `decodeStandardImageToTexture()` is already provided in `web/src/assets/rttex.ts`.
2. Swap the `new GrowtopiaCdnAssetProvider(...)` instantiation in `web/src/main.ts` with your custom provider.

---

## 8. Running Tests & Load Benchmark

```bash
# Server typecheck + full unit & integration test suite (including ENet+WS cross-play & anti-cheat)
bun run tsc --noEmit
bun test

# Web client typecheck + production bundle
bun run build:web

# 50-client concurrent WebSocket benchmark (latency percentiles & memory usage)
bun run scripts/loadtest-ws.ts 50 10
```
