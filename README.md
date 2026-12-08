# GrowServer - Complete Documentation & Setup Guide

> **GrowServer** is a feature-rich, high-performance Growtopia Private Server (GTPS) written in TypeScript and powered by [Bun](https://bun.sh) and `growtopia.wasm`. It supports both native desktop/mobile clients and the ReGrowtopia Web Client out of the box with zero configuration friction.

---

## Table of Contents
1. [Prerequisites & System Requirements](#prerequisites--system-requirements)
2. [Local Hosts Configuration](#local-hosts-configuration)
3. [Automated Installation & Setup](#automated-installation--setup)
4. [Running the Server (Development & Production)](#running-the-server-development--production)
5. [Interactive Server Console Commands](#interactive-server-console)
6. [Web Client Integration](#web-client-integration)
7. [Database & World Management](#database--world-management)
8. [Custom Items & CDN Asset Pipeline](#custom-items--cdn-asset-pipeline)
9. [Troubleshooting & FAQ](#troubleshooting--faq)

---

## 1. Prerequisites & System Requirements

Before you begin, make sure you have the following installed on your system:
- **[Bun](https://bun.sh)** (v1.4 or higher) - JavaScript runtime, package manager, and bundler.
- **[Caddy](https://caddyserver.com)** (Recommended) - Used for automated local HTTPS reverse proxying (`port 443` -> backend services). Alternatively, setup can download a local Caddy binary cache.

---

## 2. Local Hosts Configuration

For the game client to communicate with your local private server, domain routing must point to `127.0.0.1`.

Open your system hosts file:
- **Windows:** `C:\Windows\System32\drivers\etc\hosts`
- **macOS / Linux:** `/etc/hosts`

Add the following lines:
```hosts
127.0.0.1 login.growserver.test
127.0.0.1 cdn.growserver.test

127.0.0.1 growtopia1.com
127.0.0.1 growtopia2.com
127.0.0.1 www.growtopia1.com
127.0.0.1 www.growtopia2.com
```

---

## 3. Automated Installation & Setup

GrowServer includes an automated setup script that configures local TLS certificates, database migrations, `items.dat`, player tributes, and wiki cache.

Run the setup command with Caddy support:
```bash
bun run setup --with-caddy
```

On first boot, the server automatically initializes `configs/server.toml`, downloads `items.dat` if missing, compiles custom items, and prepares the LibSQL database (`data/local.db`).

---

## 4. Running the Server (Development & Production)

### Development Mode (with Watcher & Caddy Daemon)
```bash
bun run dev
```
This spawns Caddy in the background as a reverse proxy and starts the main game server with file watcher (`--watch`) enabled, keeping your terminal 100% interactive.

### Production Mode
```bash
bun run start
```

### Standalone Executable Compilation
You can compile GrowServer into a single standalone binary executable without external file dependencies:
```bash
bun run compile
```

---

## 5. Interactive Server Console

While the server is running in the foreground, you can type commands directly into the terminal console:

| Command | Description | Example |
| --- | --- | --- |
| `ping` | Test server responsiveness | `ping` |
| `list` | Show online players and servers | `list` |
| `role` | Grant player roles (basic, supporter, moderator, developer) | `role Test developer` |
| `say` | Broadcast server message to all players | `say Welcome to GrowServer!` |
| `save` | Force save all active worlds and player data | `save` |
| `stop` | Gracefully save and shut down server | `stop` |

---

## 6. Web Client Integration

GrowServer supports running directly in web browsers via the ReGrowtopia 1.50 Web Client (`web/` directory).

1. Start the server development runner:
   ```bash
   bun run dev
   ```
2. Open your browser and navigate to:
   ```
   http://localhost:3000
   ```
3. Register your GrowID, login, and explore worlds with full sound effects, weather rendering, chat commands, and smooth movement.

---

## 7. Database & World Management

- **Database:** Built on **Kysely** with LibSQL (`data/local.db`), handling accounts, sessions, player data, and statistics securely.
- **World Files:** Worlds are stored in sharded binary format (`data/worlds/<first_char>/<world_name>.bin`) using atomic temporary file swaps to prevent corruption during unexpected shutdowns.

---

## 8. Custom Items & CDN Asset Pipeline

- **Custom Items:** Place custom PNG assets and configuration files in `resources/custom-items/`.
- **Compilation:** Run `bun run build:assets` to compile PNGs into RTTEX binaries, update `.cache/custom-items.json`, and merge metadata into `.cache/wiki.json`.
- **CDN Serving:** Served locally via `cdn.growserver.test` (`https://cdn.growserver.test/growtopia/...`).

---

## 9. Troubleshooting & FAQ

| Symptom / Error | Cause & Solution |
| --- | --- |
| **"Check your internet and make sure you are not using VPN"** | `server_data.php` was not reached. Ensure all hosts (`growtopia1.com`, `growtopia2.com`, `www.growtopia1.com`) are correctly added to your system hosts file and Caddy is running on port 443. |
| **"Download failed" after login** | `items.dat` mismatch. Delete `.cache/items.dat` and `.cache/wiki.json`, then run `bun run setup --with-caddy` again. |
| **Chat says "Chat is disabled"** | Ensure your account age and login session return `isPayingUser=1` and proper account metadata. |
| **Avatar net ID or position glitches** | Ensure you are logging in with a fresh session; restarting the server clears stale peer states. |

---

## Contributing & License

Please follow the coding standards outlined in [AGENTS.md](AGENTS.md) when submitting pull requests or modifying server subsystems. Licensed under the MIT License.
