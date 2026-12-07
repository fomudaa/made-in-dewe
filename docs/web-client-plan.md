# Rencana Implementasi Web Client GrowServer (Fase 0 — Investigasi)

> **Tanggal investigasi:** 2026-12-07  
> **Repositori kerja:** `kangrebahancuy-cmyk/made-in-dewe` (`/home/user/made-in-dewe`)  
> **Branch aktif:** `arena/1efcce38-made-in-dewe` (bercabang dari `main` commit `275673d3cf4bb24fe5cc832c94657856ff2568b2`)  
> **Catatan branch:** Nama branch sesi Arena bersifat tetap (`arena/1efcce38-made-in-dewe`) sehingga tidak dapat diganti menjadi `feat/web-client`. Semua pekerjaan dan `git push` diarahkan ke branch ini (bukan `main`).  
> **Status Fase 0:** Investigasi selesai **tanpa mengubah kode sumber dan tanpa menghapus file apa pun**.

---

## Ringkasan Isi Workspace Saat Ini

Keempat repositori referensi sudah tersedia langsung di root `/home/user/made-in-dewe` (commit awal `275673d`):

| Folder | Ukuran | Commit Upstream Terbaru (dicek via `gh api`) | Peran |
| --- | ---: | --- | --- |
| `GrowServer/` | `2.0M` | `fa72b9e` (`2026-11-11T17:32:46Z`) | Target utama (Bun + TS + `growtopia.wasm` + Hono + Caddy) |
| `growserver-cache/` | `305M` | `a8e250f` (`2026-12-06T08:20:11Z`, `bump 5.62`) | Aset asli Growtopia (`public/growtopia/*`, 2.010 `.rttex`, 502 `.wav`, 56 `.ogg`, dll.) |
| `itemsdat-archive/` | `132M` | `f1bb338` (`2026-11-25T10:19:15Z`, `bump 5.62`) | 26 arsip `items-v*.dat` (v5.10 – v5.62) + `latest.json` |
| `gt-localhost/` | `638M` | `3637954` (`2026-12-05T05:54:38Z`) | Referensi arsitektur browser (Node.js + Express + `ws` + ReGrowtopia 1.50 WASM/WebGL) |

**Status runtime sandbox:**
- Terpasang: `node v22.22.3`, `npm 10.9.8`, `git`, `gh`, `curl`, `python3`.
- **Belum terpasang:** `bun` (`which bun` kosong, `~/.bun/bin` tidak ada), `caddy`.
- `GrowServer/node_modules`, `GrowServer/.cache/`, `GrowServer/configs/`, dan `GrowServer/data/` **belum ada** (`bun run setup`, `bun test`, dan `bun run tsc --noEmit` berstatus **belum terverifikasi** secara langsung sampai Bun diinstal pada Fase 1).

---

## Temuan Investigasi (a – g)

### a) Transport Saat Ini & Pembuatan Peer/Koneksi

GrowServer memakai **ENet/UDP** yang dikompilasi dari Rust ke WebAssembly lewat paket npm **`growtopia.wasm@0.2.0`** (`GrowServer/package.json:51`, `GrowServer/bun.lock`).

- **Inisialisasi WASM:** `GrowServer/src/services/wasm-init.ts` → `init()` memuat biner `growtopia_wasm_bg.wasm` yang di-embed secara statis dalam base64 di `GrowServer/src/services/wasm-binary.ts` (`WASM_BINARY_BASE64`) demi kompatibilitas `bun build --compile`.
- **Host ENet & Polling:** `GrowServer/src/game/server/game-server.ts` → `GameServer`:
  - `constructor()` (baris 45): `this.host = new NodeENetServer("0.0.0.0", this.port, 1024, 2);` (maks. 1024 peer, 2 channel).
  - `start()` (baris 58–66): memanggil `this.host.start()`, `this.host.startPolling(15)` (polling interval 15 ms), lalu mendaftarkan listener `this.onConnect()`, `this.onDisconnect()`, `this.onReceive()`.
  - `ServerManager.addServer()` (`GrowServer/src/game/server/server-manager.ts:44–60`) membuat instance `GameServer` per port dari `configs/server.toml` (`server_ports = [17091]`, dipanggil di `GrowServer/src/game/index.ts:12–16`).
- **Pembuatan Peer & Player:**
  - `GameServer.onConnect()` (`game-server.ts:86–99`): menerima `peer: Peer` dari `this.host.emitter.on("connect", ...)`, membungkusnya menjadi `new Player(peer, this.serverLabel, this.port)`, mendaftarkan ke `serverManager.registerPlayer(player)`, lalu mengirim `SERVER_HELLO` (`Uint8Array([1, 0, 0, 0, 0])`) sebagai `PacketKind.Reliable`.
  - `GameServer.onDisconnect()` (`game-server.ts:101–113`): lookup global ID `${this.serverLabel}:${peer.id}`, panggil `player.leaveWorld(false)`, `player.saveToDatabase()`, dan `serverManager.unregisterPlayer(player)`.
  - `GameServer.onReceive()` (`game-server.ts:115–131`): membaca `packet.data()` (`Uint8Array`) dan meneruskannya ke `this.handlePacket(player, data)`.
- **Catatan `growtopia.wasm@0.2.0`:** Dari inspeksi `.d.ts` paket npm (`dist/src/browser-transport.d.ts`), `BrowserENetHost` di `growtopia.wasm` memakai **WebRTC `RTCDataChannel`**, bukan WebSocket. Untuk server, `NodeENetServer` memakai socket UDP native.
- **Semua titik coupling langsung ke `growtopia.wasm` (sangat kecil — hanya 6 file runtime + `wasm-init.ts`):**
  1. `GrowServer/src/game/server/game-server.ts` (`NodeENetServer`, `Packet`, `PacketKind`, `Peer`)
  2. `GrowServer/src/game/server/server-manager.ts` (`type Packet`)
  3. `GrowServer/src/game/player/index.ts` (`Packet`, `PacketKind`, `Peer`: `peer.id`, `peer.send()`, `peer.disconnect()`, `peer.disconnectNow()`, `peer.disconnectLater()`)
  4. `GrowServer/src/game/packets/variants.ts` (`Packet`, `PacketKind`, `Peer`: `peer.send(new Packet(data, PacketKind.Reliable))`)
  5. `GrowServer/src/game/packets/actions.ts` (`Packet`, `PacketKind`, `Peer`, `TextPacket`)
  6. `GrowServer/src/game/world/world.ts` & `GrowServer/src/game/world/tile.ts` (`Packet`, `PacketKind`, `TextPacket`)

> **Implikasi arsitektur:** Permukaan kontrak peer yang benar-benar dipakai sangat minimal (`id`, `send(data: Uint8Array, reliable?: boolean)`, `disconnect(data?)`, `disconnectNow(data?)`, `disconnectLater(data?)`, opsional `transport: "enet" | "ws"`, `ip`, `rtt`). Membuat interface `ConnectionPeer` (atau `TransportPeer`) dengan dua implementasi — `ENetPeerAdapter` dan `WebSocketPeerAdapter` — dapat dilakukan secara bersih tanpa menggandakan satu pun handler game.

---

### b) Parsing, Dispatch, dan Format Byte Paket

Semua paket masuk diproses di **satu pintu**: `GameServer.handlePacket(player, data)` (`GrowServer/src/game/server/game-server.ts:136–288`).

#### 1. Header Umum (4 byte pertama, little-endian)

```text
Offset  Size  Type   Field
0       4     i32LE  PACKET_TYPE
4       N     bytes  Payload (bergantung pada PACKET_TYPE)
```

Enum `PACKET_TYPE` (`GrowServer/src/constants.ts:62–72`):

| Nilai | Nama | Arah / Keterangan |
| ---: | --- | --- |
| `0` | `UNKNOWN` | Tidak digunakan |
| `1` | `SERVER_HELLO` | S→C saat `connect`: `01 00 00 00 00` (5 byte, `game-server.ts:93`) |
| `2` | `GENERIC_TEXT` | C→S login/metadata/action teks. **Catatan:** klien native menolak tipe `2` dari server (`AGENTS.md` §20) |
| `3` | `GAME_MESSAGE` | C↔S `action\|...` teks (`play_sfx`, `play_music`, `log`, `enter_game`, `join_request`, `input`, dll.) |
| `4` | `GAME_PACKET` | C↔S Tank / `GameUpdatePacket` biner (termasuk VariantList RPC `CALL_FUNCTION`) |
| `5` | `ERROR` | Error |
| `6` | `TRACK` | Telemetry/tracking |
| `7` | `CLIENT_LOG_REQUEST` | Log request |
| `8` | `CLIENT_LOG_RESPONSE` | Log response |

#### 2. Text Packet (`GENERIC_TEXT = 2`, `GAME_MESSAGE = 3`)

- **Decode:** `decodeTextPacket(data)` (`GrowServer/src/utils/text-packet.ts:2–8`) mengambil `data.subarray(4, terminator)` sampai byte `0x00` pertama, UTF-8 decode, lalu memotong sebelum byte kontrol/korup (`\u0000-\u0008`, `\u000b-\u000c`, `\u000e-\u001f`, `\u007f-\u009f`, `\ufffd`).
- **Parser:** `new TextParser(payload)` (`GrowServer/src/utils/text-parser.ts:27–41`) memecah baris `\n` (strip `\r`), memisahkan token dengan `|` (`key|val0|val1...`).
- **Encode S→C:** `ActionsHandler.sendAction()` (`GrowServer/src/game/packets/actions.ts:22–24`) memakai `TextPacket.from(PACKET_TYPE.GAME_MESSAGE, ...lines).parse()`:
  ```text
  [4B u32LE = 3] [UTF-8 lines separated by '\n'] [0x00]
  ```
- **Dispatch (`game-server.ts:149–278`):**
  1. Jika ada key `action` → dispatch ke `GameMessageMap[action]` (`GrowServer/src/game/network/game-message-handler.ts:266–308`: `enter_game`, `quit`, `quit_to_exit`, `refresh_item_data`, `refresh_player_tribute_data`, `join_request`, `gohomeworld`, `input` → `handleChatInput`, `respawn`, `respawn_spike`, `dialog_return` → `handleDialogReturn`, `wrench`, `drop`, `info`, `trash`, `store`, `buy`, `storenavigate`, `killstore`, `set_skin`/`setSkin`, `on_use_door_tutorial`, dll.).
  2. Jika ada `tankIDName` + `token` tanpa `ltoken` → kirim `OnOverrideGDPRFromServer` lalu `OnSuperMainStartAcceptLogonHrdxs47254722215a`.
  3. Jika ada `ltoken` → validasi sesi DB (`SessionDB.getByToken`), siapkan `transferSession`, kirim `SetHasGrowID` + `OnSendToServer`, lalu `disconnectLater()`.
  4. Jika ada `token` + `user` → validasi `SubServerTransferSession`, `PlayerDB.getById`, kick sesi duplikat `IN_GAME`, kirim `SetHasGrowID` + `OnSetFeatureEnableFlags`.

#### 3. Game / Tank Packet (`GAME_PACKET = 4`)

- **Codec:** `GameUpdatePacket` (`GrowServer/src/game/packets/game-packet.ts:62–135`), ukuran header tetap **`TANK_HEADER_SIZE = 56` byte** (`constants.ts:79`), total **`4 + 56 + extraDataLength`** byte di wire:

```text
Wire Offset  Tank Offset  Size  Type   Field
0            -            4     u32LE  PACKET_TYPE = 4
4            0            1     u8     type (TANK_PACKET_TYPE)
5            1            1     u8     objectType (punch effect id pada SET_CHARACTER_STATE)
6            2            1     u8     jumpCount (build range pada SET_CHARACTER_STATE / delta- pada MODIFY_ITEM_INVENTORY)
7            3            1     u8     buildRange (punch range pada SET_CHARACTER_STATE / delta+ pada MODIFY_ITEM_INVENTORY)
8            4            4     i32LE  netID
12           8            4     i32LE  targetNetID
16           12           4     i32LE  flags (TANK_PACKET_FLAGS; bit 0x08 = EXTENDED_DATA, 0x10 = FACING_LEFT, 0x20 = ON_GROUND)
20           16           4     f32LE  float_var (water speed pada SET_CHARACTER_STATE)
24           20           4     i32LE  itemID (delay ms pada CALL_FUNCTION; raw byte length pada SEND_ITEM_DATABASE_DATA)
28           24           4     f32LE  posX (px; 32 px = 1 tile; speed pada SET_CHARACTER_STATE)
32           28           4     f32LE  posY (px; punchPower pada SET_CHARACTER_STATE)
36           32           4     f32LE  speedX (accel pada SET_CHARACTER_STATE)
40           36           4     f32LE  speedY (gravity pada SET_CHARACTER_STATE)
44           40           4     f32LE  particleID
48           44           4     i32LE  tileX
52           48           4     i32LE  tileY
56           52           4     u32LE  extraDataLength
60           56           M     u8[M]  extraData (jika extraDataLength > 0)
```

- **Dispatch:** `handleTankPacket(player, tank)` (`GrowServer/src/game/network/tank-handler.ts:266–284`) → `TankMap`:
  - `DISCONNECT (26)` → `player.disconnectNow()` (boleh di luar world)
  - `STATE (0)` → `State()` (update `posX`, `posY`, `rotatedLeft`, `syncMusic`, fishing, geiger, broadcast ke world, cek checkpoint)
  - `TILE_CHANGE_REQUEST (3)` → `TileChangeRequest()` (magplant, fist/rayman punch, wrench, bait/cooking/fishing, consumable, clothes toggle, place bg/fg/item)
  - `TILE_ACTIVATE_REQUEST (7)` → `TileActivateRequest()` (main door / door warp intra- atau antar-world)
  - `ITEM_ACTIVATE_OBJECT_REQUEST (11)` → `ItemActivateObjectRequest()` (`world.collect`)
  - `ITEM_ACTIVATE_REQUEST (10)` → `ItemActivateRequest()` (cooking, konversi lock BGL↔DL↔WL, equip clothes, consumable)
  - `SET_ICON_STATE (18)` → `SetIconState()` (broadcast ke world)
  - **Catatan:** `PING_REPLY (21)` / `PING_REQUEST (22)` dari klien belum ada di `TankMap` (`tank-handler.ts:253–260`) — perlu diperhatikan untuk keepalive WS.

#### 4. VariantList RPC (`TANK_PACKET_TYPE.CALL_FUNCTION = 1`)

- **Codec:** `Variant` (`GrowServer/src/game/packets/variants.ts:116–287`), berada di dalam `extraData` mulai **wire offset `60`**, dengan `flags |= 0x08` (`EXTENDED_DATA`), `netID` target (default `-1`), dan `itemID = delay` (ms, wire offset 24 / tank offset 20).

```text
Offset (dalam extraData)  Size  Type   Field
0                         1     u8     argCount
Berulang argCount kali:
  +0                      1     u8     argIndex (0, 1, 2, ...)
  +1                      1     u8     VariantTypes:
                                         1 = FLOAT_1 (4B f32LE)
                                         2 = STRING  (4B u32LE len + UTF-8 bytes)
                                         3 = FLOAT_2 (8B: 2× f32LE)
                                         4 = FLOAT_3 (12B: 3× f32LE)
                                         5 = UNSIGNED_INT (4B u32LE)
                                         9 = SIGNED_INT (4B i32LE)
                                         10 = SIGNED_INT64 (8B i64LE, dipakai OnSetBux 5.61+)
  +2                      ...   ...    value
```

> **Perhatian:** `Variant.toArray()` (`variants.ts:144–201`) belum menangani `case VariantTypes.SIGNED_INT64 (0xa)` saat decode — aman untuk S→C saat ini, namun parser klien web **wajib** mendukung tipe `0x0a` (`BigInt64LE`) agar `OnSetBux` tidak menggeser offset byte!

#### 5. Format `SEND_MAP_DATA (4)` & `SEND_INVENTORY_STATE (9)`

- **`SEND_MAP_DATA`** (`World.serialize()`, `GrowServer/src/game/world/world.ts:245–292`, `WORLD_DATA_VERSION = 0x19`):
  - Header: `u16 version (0x19)`, `u32 flags (0x40)`, `u16 nameLen + UTF-8 name`, `u32 width (100)`, `u32 height (60)`, `u32 tileCount (6000)`, `5B zeros (debug)`.
  - Per tile (`Tile.serializeHeader()`, `GrowServer/src/game/world/tile.ts:350–363`): `u16 fg`, `u16 bg`, `u16 lockIndex`, `u16 flags`, opsional `u16 lockIndex` lagi bila `(flags & TileFlags.LOCKED) !== 0`, diikuti extra data (`Tile.serialize()`) bila `(flags & TileFlags.TILEEXTRA) !== 0`.
  - Tail: `12B zeros`, `u32 droppedCount`, `u32 lastDroppedUid`, per drop (`u16 id`, `f32 x`, `f32 y`, `u8 amount`, `u8 flags=0`, `u32 uid`), weather trailer (`u16 baseWeather`, `u16 0`, `u16 currentWeather`, `6B zeros`).
- **`SEND_INVENTORY_STATE`** (`VariantHandler.sendInventoryState()`, `variants.ts:624–641`):
  - `u8 version (0x01)`, `u32 maxSlots`, `u16 itemCount`, per item (`u16 itemId`, `u16 amountWithEquippedFlag` dengan bit `1 << 8` = equipped).

---

### c) Alur Login Saat Ini & Perubahan untuk Browser

#### Jalur Native / APK Saat Ini (3 HTTP service di belakang Caddy TLS port 443)

1. **Logon Server** — `GrowServer/src/services/https-server.ts` (`createHonoServer`, port `17900`, diproxy Caddy untuk `localhost`, `growtopia1.com`, `www.growtopia1.com`, `growtopia2.com`, `www.growtopia2.com`):
   - Endpoint `ALL /growtopia/server_data.php`.
   - Memvalidasi `User-Agent` diawali `UbiServices_SDK` (`HTTPS.USER_AGENT_PREFIX`) **dan** body berisi `protocol`, `version`, `platform` — selain itu return `403 forbidden`.
   - Mengembalikan teks `server|<host>\nport|<port>\nloginurl|<login_domain>\nRTENDMARKERBS1001` dengan port dari `serverManager.getOptimalServer("least_connections")`.
2. **Login WebView Server** — `GrowServer/src/services/login-server.ts` (`createLoginServer`, port `17901`, diproxy Caddy untuk `login.growserver.test`):
   - Template HTML statis (`dashboard.html`, `login.html`, `register.html` dari `HTML_TEMPLATES`).
   - Endpoint: `/player/login/dashboard`, `/dashboard`, `/player/growid/checktoken`, `/player/growid/login/validate` (`/login`), `/player/growid/register/validate` (`/register`), `/player/growid/validate/checktoken/:token`.
   - Password di-hash/verifikasi lewat `Bun.password.hash()` / `Bun.password.verify()` (`AccountDB` Better-Auth style + fallback legacy `PlayerDB`).
   - Membuat record di tabel `sessions` (`SessionDB.create`, token `nanoid(64)`, TTL 30 hari).
   - `generateLoginToken()` (`login-server.ts:154–166`) mengenkode `URLSearchParams({ _token, loginData, type, username })` ke **base64** (`ltoken`).
   - Redirect HTTP `302` ke `/player/growid/validate/checktoken/<encodedToken>` yang mengembalikan JSON di dalam `c.html(...)` dengan `accountType: "growtopia"` dan `accountAge: 2` (diperlukan agar chat tidak dikunci).
   - **Temuan kecil:** fungsi ekspor `createLoginData()` (`login-server.ts:171–182`, saat ini tidak dipanggil route mana pun) masih memuat `accountAge: 25`, berbeda dari `handleValidateCheckToken()` (`accountAge: 2`).
3. **ENet 2-Tahap Handshake + Sub-Server Transfer** (`game-server.ts:174–276`):
   - Koneksi 1: kirim `SERVER_HELLO` → klien kirim `ltoken` → server cek `SessionDB.getByToken(sessionToken)` → `player.auth.prepareTransfer()` membuat token numerik 6 digit sekali pakai (TTL 60 detik di `PlayerAuth.transferTokens`) → kirim `SetHasGrowID` + `OnSendToServer(host, port, playerId, "", WELCOME, displayName, transferToken)` → `disconnectLater()`.
   - Koneksi 2: klien sambung ulang dan kirim `token|<transferToken>\nuser|<playerId>\ntankIDName|...` → server panggil `validateSubServerTransfer()`, `PlayerDB.getById()`, kick sesi duplikat `IN_GAME`, kirim `SetHasGrowID` + `OnSetFeatureEnableFlags` → klien kirim `tankIDName` + `token` (tanpa `ltoken`) → server balas `OnOverrideGDPRFromServer` + `OnSuperMain...` → klien cek hash `items.dat` (opsional `action|refresh_item_data`) → klien kirim `action|enter_game` → server kirim inventory, `OnSetBux`, `OnSetVouchers`, GDPR, `SetHasGrowID`, tanggal, pricing, Gazette + world menu, `PING_REQUEST`, feature flags.

#### Yang Perlu Ditambah untuk Browser (di balik `WEB_CLIENT=1`, tanpa mengubah jalur native)

- Browser **tidak bisa** memasang custom `User-Agent: UbiServices_SDK...` pada `fetch()`, dan tidak perlu `302` intercept WebView2/CEF maupun mengedit `/etc/hosts`.
- Tambahkan endpoint JSON khusus web (mis. di bawah `/api/web/auth/*` pada login server atau web gateway server yang sama):
  - `POST /api/web/auth/register` → reuse `RegisterSchema`, `PlayerDB`, `AccountDB`, `SessionDB.create` → return JSON `{ status: "ok", sessionToken, ltoken, player: { id, name, displayName, role } }` (tanpa meletakkan `password` plaintext di dalam token!).
  - `POST /api/web/auth/login` → reuse `LoginSchema` + `Bun.password.verify` + `SessionDB.create` → return JSON yang sama.
  - `GET /api/web/auth/me` (header `Authorization: Bearer <sessionToken>`) → validasi sesi untuk auto-reconnect/refresh tab.
  - `POST /api/web/auth/logout` → hapus/revoke session di `SessionDB`.
- **Autentikasi WebSocket (`/ws`):**
  - Saat upgrade WS, klien mengirim `sessionToken` via header/subprotocol atau query (sebaiknya via frame login pertama `GENERIC_TEXT` setelah `SERVER_HELLO` agar token tidak bocor di access log URL!).
  - Jalur WS dapat **langsung menyelesaikan autentikasi** memakai `SessionDB.getByToken()` + `PlayerDB.getById()` (ataupun mendukung alur `ltoken` → `OnSendToServer` → reconnect WS bila diinginkan) dengan tetap memanggil `sendOnOverrideGdprFromServer`, `sendSuperMain`, dan menunggu `action|enter_game` yang **sama persis** dengan jalur ENet.
- **CORS & Security:** Header CORS terkonfigurasi (`WEB_CLIENT_ORIGIN`) hanya aktif saat `WEB_CLIENT=1`; di produksi lewat Caddy satu domain (`https://<web-domain>/`, `/api/web/*`, `/ws`, `/assets/*`) sehingga same-origin tanpa perlu buka CORS wildcard untuk auth.

---

### d) Penyajian `items.dat` & Aset (CDN Lokal, Caddy, dan Kebutuhan Web)

- **`items.dat` (`GrowServer/src/game/item/item-info.ts`):**
  - `resolveItemsDatPath()` (baris 116–137) mencari urutan: `.cache/items.dat` → `configs/items.dat` → `items.dat` (juga cek `process.cwd()` dan `dirname(process.execPath)`). Jika tidak ada, `downloadLatestItemsDat()` (baris 51–86) mengunduh dari `https://raw.githubusercontent.com/StileDevs/itemsdat-archive/main/latest.json`.
  - `initItems()` (baris 146–235): decode dengan `new ItemsDat(Array.from(fileData))`, hitung `itemsHash = protonSDKHash(...)`, baca `.cache/player-tribute.dat`, auto-compile custom items via `buildAssets()` (`src/scripts/build-assets.ts`) bila `.cache/custom-items.json` belum ada, terapkan override custom item, lalu `await items.encode()` menghasilkan **`itemsModifiedRaw`**, **`itemsModifiedCompressed`** (zlib deflate), dan **`itemsModifiedHash`**.
  - Untuk klien native, `items.dat` dikirim lewat paket ENet `SEND_ITEM_DATABASE_DATA (16)` saat klien meminta `action|refresh_item_data` (`variants.ts:482–506`).
- **CDN Server (`GrowServer/src/services/cdn-server.ts`, port `17902`, Caddy `cdn.growserver.test:443`):**
  - Menyajikan file lokal dari `resources/cdn-static/` (mendukung prefix `/growtopia/...` maupun tanpa prefix) dengan `Cache-Control: public, max-age=86400` dan `Access-Control-Allow-Origin: *`.
  - Jika file tidak ada di `resources/cdn-static/`, melakukan **`HTTP 302` redirect** ke `https://${default_cdn_server}${reqPath}` (`growserver-cache.netlify.app`).
- **Custom items pipeline (`GrowServer/src/scripts/build-assets.ts`):**
  - Mengonversi PNG di `resources/custom-items/<rel>/` ke `.rttex` (`RTTEX.encode` di `src/utils/proton.ts`), menulis `.cache/custom-items.json` dan `resources/cdn-static/<rel>.rttex`.
- **Caddy (`GrowServer/src/resources/caddy/Caddyfile` & `Caddyfile.dev`):**
  - `https://localhost:443, growtopia1.com, www.growtopia1.com, growtopia2.com, www.growtopia2.com` → `localhost:17900` (hanya `/growtopia/server_data.php`, lainnya 404).
  - `login.growserver.test` → `localhost:17901`.
  - `cdn.growserver.test` → `localhost:17902`.
  - Redirect blok HTTP memakai `http://<domain>` (sesuai aturan `AGENTS.md` §7).

#### Temuan Kritis Format `.rttex` (Terverifikasi pada 868 File Nyata)

Kami memindai seluruh **868 file `.rttex`** di `growserver-cache/public/growtopia/game/`:
- Outer wrapper: **`RTPACK`** (32-byte header + zlib deflate payload).
- Inner header: **`RTTXTR`** (124-byte header + raw pixel payload).
- **868 / 868 file (100%)** memakai `format = 5121` (`GL_UNSIGNED_BYTE`), `isAlpha = 1` (RGBA 4 byte/pixel), `isCompressed = 0` (**tidak ada** kompresi GPU PVRTC/ETC/DXT!).
- Artinya browser dapat mendekode `.rttex` **langsung secara native** memakai `DecompressionStream("deflate")` + vertical flip (karena RTTEX disimpan bottom-up untuk OpenGL) → `ImageData` → `createImageBitmap()` atau WebGL `texImage2D()`!
- **BUG DITEMUKAN pada `RTTEX.decode()` di `GrowServer/src/utils/proton.ts:264–266`:**
  - Kode membaca `height = data.readInt32LE(20)` (`originalHeight`) dan `width = data.readInt32LE(24)` (`originalWidth`), padahal buffer piksel RTTEX dialokasikan menggunakan dimensi **power-of-two** (`height = readInt32LE(8)`, `width = readInt32LE(12)`).
  - Sebanyak **372 / 868 file** di `game/` bersifat non-PoT (`w !== ow` atau `h !== oh`), contoh `news_banner.rttex`: `w=1024, h=256, ow=985, oh=256, payloadBytes=1048576 (1024×256×4)`. Jika didecode dengan `ow` sebagai stride, gambar akan miring/rusak. Decoder web kita **harus** memakai `w × h` sebagai stride lalu crop ke `ow × oh`!

#### Kebutuhan Klien Web untuk Memuat Item & Tekstur
1. **Endpoint `items.dat` terversi (tidak di-bundle ke JS klien):**
   - `GET /api/web/items/meta` → `{ version, itemCount, hash, size, url: "/api/web/items.dat?v=<version>&h=<hash>" }`
   - `GET /api/web/items.dat?v=<version>&h=<hash>` → menyajikan **`itemsModifiedRaw`** yang **identik byte-per-byte** dengan `SEND_ITEM_DATABASE_DATA` native (ETag = `"<hash>"`, `Cache-Control: public, max-age=31536000, immutable` jika query `h` cocok; `no-cache` jika tanpa `h`; dukung gzip/deflate).
2. **Endpoint aset statis dari `growserver-cache/public/growtopia` (mount lokal + override `resources/cdn-static/`):**
   - Prioritas lookup: (1) `resources/cdn-static/<path>` (custom items), (2) direktori lokal `CDN_CACHE_DIR` (`../growserver-cache/public/growtopia/<path>`), (3) opsional proxy/redirect ke `default_cdn_server` (bila env mengizinkan).
   - Fallback audio otomatis: permintaan `audio/mp3/<name>.mp3` dipetakan ke `audio/ogg/<name>.ogg` (karena seluruh 46 file musik di `growserver-cache` berbentuk `.ogg`).
   - Header `Cache-Control` + `ETag` + CORS yang valid untuk `fetch()` browser.
3. **`AssetProvider` abstrak di klien web** (`getTexture(path)`, `getTileSprite(item)`, `getAudioUrl(path)`): implementasi default `GrowtopiaRttexAssetProvider` memuat aset `.rttex`/`.wav`/`.ogg` **asli Growtopia** dari CDN server; nanti dapat ditukar ke `CustomPixelArtAssetProvider` (PNG atlas sendiri) tanpa mengubah kode renderer/game loop.

---

### e) Penyimpanan World, Tile, Player Net ID, dan State

| Entitas | Sumber Kebenaran (L1 Memori) | Persistensi (L2 Disk / DB) | Path & Fungsi Kunci |
| --- | --- | --- | --- |
| **World** | `worldManager.worlds` (`Collection<string, World>`, key huruf kapital) | File biner atomic `.tmp → rename` di `data/worlds/<huruf_awal>/<nama>.bin` + metadata di tabel `worlds` | `src/game/world/world-manager.ts` (`WorldManager.get`, `markDirty` debounce 2 dtk, `saveAll`, `encodeWorldFile`/`decodeWorldFile`); `src/database/services/world-db.ts` (`WorldDB.getFilePath`, `writeBinary`) |
| **Format file world** | `WorldData` (`name`, `width=100`, `height=60`, `blocks: TileData[]`, `dropped`, `weather`, `worldLockIndex`) | 8-byte header (`"GSWD"` + `u32LE` format `1`) + zlib deflated JSON `WorldData` | `world-manager.ts:14–43`, `src/game/world/types.ts:169–179` |
| **Generasi world baru (L3)** | `generateDefaultWorld(name)` (100×60; dirt row 24–55, lava row 50+, bedrock row 55+, main door) | Otomatis dibuat bila L1 & L2 kosong | `src/game/world/generation/default.ts`, `src/game/world/constants.ts:8–21` |
| **Tile** | Array datar `WorldData.blocks[x + y * width]` (`TileData`) | Di dalam `WorldData` | `src/game/world/tile.ts` (`Tile`), `src/game/world/tiles/index.ts` (`TileMap`, `TileMapByItem`, `tileFrom`) |
| **Online Players** | `serverManager.players` (`Collection<string, Player>`) lintas semua `GameServer` | — | `src/game/server/server-manager.ts:32`, `registerPlayer`, `unregisterPlayer` |
| **Player Global ID** | `${serverLabel}:${peer.id}` (mis. `server-17091:0`; untuk WS mis. `ws-17092:1`) | Transien per koneksi | `src/game/player/index.ts:152` |
| **Player DB `playerId`** | `player.playerId` (`players.id` primary key integer) | SQLite / LibSQL `data/local.db` (Kysely) | `src/database/db.ts`, `src/database/tables/{players,accounts,sessions,verifications,worlds}.ts` |
| **Avatar `netID`** | `player.netID` di-assign per world mulai dari **`1`** (`World.nextNetId++`). **`0` = tidak di dalam world** (klien native menganggap 0 = tanpa avatar) | Transien per kunjungan world | `src/game/world/world.ts:47, 467, 540` |
| **Player State & Inventory** | `player.state` (`x, y, status, rotatedLeft, isGhost, characterState, world.name`), `player.inventory` (`Collection<number, number>`, maks. 200/slot, default 32 slot, 10 slot `clothes`), `playMods`, `quests`, `gems`, `level`, `xp`, `skinColor` (default `0x8295c3ff`) | Debounced save 1,5 dtk (`scheduleInventorySave`) + autosave 60 dtk (`src/game/index.ts:27–46`) + flush saat disconnect/shutdown; kolom `players.inventory` menyimpan buffer JSON `SerializedInventory` | `src/game/player/index.ts:169–200, 400–425`, `src/game/player/inventory.ts` |
| **Game Ticker** | 1 interval global (`FAST_TICK_MS = 250 ms` untuk geiger; `SLOW_TICK_MS = 1000 ms` untuk playMods, fishing, cooking, fishTraining, magplant; overrun warn > 100 ms) | — | `src/game/server-tick.ts` (`startServerTicks`, `runFastTick`, `runSlowTick`) |

> **Cross-play siap secara alami:** `World.players` (`world.ts:91–93`) memfilter `serverManager.players.filter((player) => player.world === this)` dan `World.broadcast()` mengirim ke setiap `player` di dalamnya. Selama `Player` dari WebSocket terdaftar di `serverManager.players` dengan `serverLabel` unik (mis. `ws-17093`), pemain browser dan pemain APK **otomatis berada di instance `World` yang sama** dan saling menerima `OnSpawn`, `STATE`, `TILE_CHANGE_REQUEST`, `OnTalkBubble`, `OnConsoleMessage`, dll.!

---

### f) Analisis `growserver-cache` dan `gt-localhost` (Catatan: disebut `project-gweb` di prompt)

*(Catatan penamaan: prompt poin (f) menyebut `project-gweb`, yang merujuk pada repositori referensi `netizenngoding/gt-localhost` yang sudah ada di folder `gt-localhost/`.)*

#### 1. `growserver-cache/` (`StileDevs/growserver-cache`)
- Situs Astro v5 (`astro: ^5.5.5`), aset statis ada di `growserver-cache/public/growtopia/` (`305 MB`).
- Versi upstream: commit `a8e250f` (`2026-12-06T08:20:11Z`, `"bump 5.62"`).
- Subdirektori utama:
  - `game/` (868 `.rttex` sprite sheet tile/item/player/bg + `pets/`)
  - `interface/` (`flags/`, `large/`, `particle/`, `social/`, `tutorial/`)
  - `audio/` (`502` `.wav`, `56` `.ogg` di `audio/ogg/`, `3` file `.tmp` sisa di `audio/mp3/` — **tidak ada `.mp3`**)
  - `GameData/` (`BattlePets`, `Configs`, `ItemRenderers`, `Localization`, `NPCRenderers`, `SpecialAbilitiesAndBuffs`, `TileRenderers`, `UI`, `WeatherRenderers`, `WorldRenderers`)
- Distribusi ekstensi seluruh `public/`: `2.010 rttex`, `502 wav`, `440 xml`, `56 ogg`, `49 rml`, `48 rcss`, `11 tmp`, `10 txt`, `9 yaml`, `6 rtfont`, `5 psd`, `2 ttf`, `2 json`, `1 lua`, `1 fnt`, `1 db`.

#### 2. `gt-localhost/` (`netizenngoding/gt-localhost`)
- Stack: Node.js 20+ + Express 4 + `ws` 8 + esbuild (`package.json`: `"creative-growtopia-web"`, versi `1.50.0`).
- **Cara kerja klien (`public/index.html`, `public/WebLoaderData/RTLoader.js`, `data/client/`):**
  - Menggunakan biner WebAssembly **kompilasi ulang klien ReGrowtopia 1.50** (`data/client/upstream.wasm` `4,6 MB`, SHA-256 hardcoded `9e5a82fa...`) + paket VFS **`client.data` sebesar `341,7 MB`** (dipecah menjadi 17×20 MB `data/client/parts/part-000.bin..part-016.bin`, juga fallback CDN HuggingFace di `RTLoader.js:5`).
  - `server/client/patch-client.ts` melakukan **binary bytecode patching** pada offset WASM tetap.
  - `public/index.html` memasang: ring-buffer crash reporter (`/api/client-error`), `requestAnimationFrame` timer fallback saat tab background agar loop WASM tidak mati, PWA Service Worker (`sw.js`), dan viewport lock mobile.
  - `RTLoader.js` membajak `XMLHttpRequest.prototype.open` & `window.fetch` untuk membelokkan `server_data.php` dan `/cache/*` ke same-origin, membungkus `AudioContext.decodeAudioData`, serta mengarahkan Emscripten `Module.websocket` ke `ws(s)://<host>/enet?cid=...` dengan subprotocol `"binary"`.
- **Transport (`server/index.ts`, `server/network/enet.ts`, `server/eventType/receive.ts`):**
  - Menjalankan **ENet-over-WebSocket** (karena klien WASM Emscripten menjalankan stack ENet asli di atas WebSocket): header ENet, ACK, fragment reassembly, CRC32 (`zlib.crc32`), dan range coder WASM yang diekstrak (`server/enet_codec.wasm`, `4,3 KB`).
  - Batch flush timer tunggal adaptif (`25 ms` s/d `100 ms` sesuai jumlah peer aktif) untuk menekan syscall `writev`.
  - Backpressure drop: menutup koneksi `1013 Slow connection` jika `ws.bufferedAmount > 4 MB`, `maxPayload = 262144` (256 KB).
  - `decodeClientPayload()` (`server/eventType/receive.ts:41–60`): klien WASM men-XOR payload dengan kunci 17 byte `"-_-.PAWG69420.-_-"`, juga menerima plaintext `0x02/0x03/0x04` atau kunci `"PBG892FXX982ABC*\0"`.
- **Handler & Security (`server/gamePacket/`, `server/onVariant/`, `server/security/session-guard.ts`):**
  - `SessionGuard`: token bucket per tipe paket (`ping` 10/s burst 20, `movement` 60/s burst 120, `interaction` 10/s burst 16, `text` 8/s burst 24, `presence` 4/s burst 8).
  - `gamePacket/anticheat.ts` & `player_moving.ts`: validasi NaN/bounds, `solidAtPoint()` (door walk-through, gate cek `OPEN`, platform/liquid pass-through), `pathHitsSolid()` anti-noclip stepping 8 px, dan `viewLimitPx = 45 * 32` interest radius.
  - `onVariant/OnSpawn.ts`: melacak `spawnedNetIds` per `userId` (`WeakMap`) untuk mengirim `OnRemove` sebelum `OnSpawn` baru guna mencegah ghost avatar.
  - `server/action/enter_game.ts`: memberi jeda ~400 ms antara `SEND_MAP_DATA` dan Gazette agar klien lambat tidak drop dialog.
- **HTTP & Aset (`server/https/routes.ts`, `server/client/data-package.ts`):**
  - Streaming HTTP Range `206 Partial Content` dengan ETag dan tanpa `Buffer.concat` di memori.
  - `resolveSafeSubpath()` mencegah path traversal pada `/cache/*`.
  - Header `COOP: same-origin` + `COEP: credentialless` (kecuali saat `sec-fetch-dest: iframe`, agar preview iframe tidak rusak!).
  - Prioritas cache 3-tier: owner override → disk cache → asset dir.
- **Perbedaan versi `items.dat` di `gt-localhost` (`server/database/original-item-data.audit.json`):**
  - `sourceVersion: 26` (`4.429.409` B, 16.580 official exported dari dump 25.792 record custom), **bukan v27 asli (`5.795.521` B)**!

#### Pola `gt-localhost` yang Layak Diadopsi vs Tidak Disalin Mentah

| Adopsi (sebagai pola bersih) | Jangan disalin mentah |
| --- | --- |
| `SessionGuard` token-bucket per kategori paket (movement/interaction/text/ping) | `enet_codec.wasm` / binary patching `patch-client.ts` (offset WASM hardcoded ke 1 revisi klien) |
| Backpressure check (`bufferedAmount` limit) + `maxPayload` cap pada WS | Kunci XOR `"-_-.PAWG69420.-_-"` (tidak diperlukan pada WSS TLS + protokol bersih) |
| `resolveSafeSubpath()` anti path-traversal untuk CDN lokal | Embedding `original-item-data.ts` (5,9 MB base64 di source code) |
| `solidAtPoint()` + `pathHitsSolid()` + bounds/NaN check di movement handler (Fase 4) | `server/server_runtime.cjs` (11 MB) & `build/` (89 MB script debug sementara) |
| Tracking ghost avatar (`OnRemove` sebelum `OnSpawn` ulang) | Paket `client.data` 342 MB ke CDN eksternal tak resmi (HuggingFace) |
| Fallback timer `requestAnimationFrame` saat tab hidden + mobile viewport lock + error telemetry | Logon guest tanpa verifikasi sesi HTTP/DB (GrowServer pakai `AccountDB` + `SessionDB`) |
| `COOP/COEP` pengecualian `sec-fetch-dest: iframe` (jika kelak butuh `SharedArrayBuffer`) | Duplikasi logika world engine & codec |

#### Keputusan Arsitektur Penting — Klien Web (Terkait Catatan #2)

Terdapat **2 opsi** untuk menjalankan Growtopia di browser dengan **aset asli Growtopia**:

| Kriteria | **Opsi A (Direkomendasikan — Sesuai Prompt Fase 1–3):** Web Client TS + Vite (Canvas2D/WebGL) + **Aset `.rttex`/`.wav`/`.ogg` ASLI Growtopia v5.62** dari `growserver-cache` | **Opsi B:** Embed biner WASM **ReGrowtopia 1.50** dari `gt-localhost` (`upstream.wasm` + `client.data` 342 MB) |
| --- | --- | --- |
| **Aset visual** | **100% sprite asli Growtopia v5.62** (`.rttex` didecode langsung di browser — tiles, doors, locks, trees, avatar, clothes, weather, audio `.wav`/`.ogg`, nol gambar bikin sendiri dari 0) | 100% UI & renderer native ReGrowtopia 1.50 |
| **Kesesuaian `items.dat` & Cross-Play APK 5.62** | **Penuh 1:1** (`items.dat` v27, `16.580` item, `OnSetBux` `int64`, `WORLD_DATA_VERSION = 0x19`) — tanpa translasi protokol | **Tidak cocok langsung:** ReGrowtopia 1.50 memakai `items.dat` v26 (bukan v27), `OnSetBux` `i32`, logon legacy tanpa webview `ltoken`, dan ENet-over-WS + XOR |
| **Kesesuaian batasan prompt** | Memenuhi semua batasan: tanpa proxy ENet, 1 handler paket, `AssetProvider` bisa ditukar pixel art sendiri, Vite + TS di `web/` | Melanggar beberapa batasan: butuh layer ENet-over-WS (`enet_codec.wasm`) + adapter protokol v26↔v27 + `AssetProvider` terikat VFS WASM |
| **Ukuran unduhan browser** | Ringan (~5,8 MB `items.dat` + lazy-load `.rttex` yang dipakai saja, di-cache IndexedDB/HTTP) | Sangat berat (`341,7 MB` `client.data` + `4,6 MB` `.wasm`) |
| **Risiko & pemeliharaan** | Rendah, 100% TypeScript readable, bisa di-test & dievolusi | Tinggi: biner WASM closed-source + hardcoded SHA-256 patcher + risiko legal/maint |
| **Kelengkapan UI awal** | Minimal di Fase 3 (login, world select, world 2D, gerak + fisika, autotile, place/break, dropped items, inventory/equip, chat/bubble, dialog dasar, pemain lain, reconnect, touch controls) — bisa diperkaya bertahap | Lengkap langsung (UI asli Growtopia v1.50), tetapi rentan crash WASM bila ada 1 byte paket GrowServer v5.62 berbeda |

> **Rekomendasi kami:** **Opsi A** — menggunakan **100% aset `.rttex` dan audio asli Growtopia v5.62** dari `growserver-cache` di balik `AssetProvider` yang dapat diganti, terhubung langsung via binary WebSocket frames ke `GameServer` GrowServer tanpa proxy ENet dan cross-play mulus dengan klien native/APK 5.62. Jika Anda lebih memilih Opsi B (UI WASM ReGrowtopia 1.50 dari `gt-localhost` dengan adapter ENet-over-WS + downgrade protokol v27→v26), beri tahu sebelum Fase 1 dimulai.

---

### g) Analisis `items.dat` & `itemsdat-archive`

#### 1. Bukti Versi Terbaru di `StileDevs/itemsdat-archive`
- **Struktur folder:** Flat directory berisi 26 file `items-v*.dat` + `latest.json` + `index.ts` (generator `latest.json` berbasis `protonSDKHash`).
- **Tag / Release upstream (`gh api`):** **0 tags, 0 releases**.
- **Commit upstream terbaru (`gh api repos/StileDevs/itemsdat-archive/commits?per_page=5`):**
  - `2026-11-25T10:19:15Z` `f1bb338` — `Merge pull request #7 from GTPSHAX/v5.62`
  - `2026-11-25T07:05:56Z` `9300b91` — `bump 5.62`
  - `2026-10-29T17:31:20Z` `36b7553` — `bump 5.61`
  - `2026-10-15T16:46:27Z` `a6407c7` — `bump v5.59 and v27`
  - `2026-09-10T17:00:33Z` `2ad6e60` — `delete v5.56 & bump to v5.57`
- **`latest.json` (lokal == upstream 100% identik):**
  ```json
  { "latest": { "content": "items-v5.62.dat", "hash": 1849942333 } }
  ```
- **Ringkasan header biner (`u16LE version` @ offset 0, `u32LE itemCount` @ offset 2, `protonSDKHash`):**

| Rentang File | Format Version (`items.dat`) | Jumlah Item | Ukuran | Proton Hash (i32) |
| --- | ---: | ---: | ---: | ---: |
| `items-v5.10.dat` | `19` | `15.432` | `4.254.599` B | `459064214` |
| `items-v5.11.dat` – `v5.18.dat` | `21` | `15.432` – `15.498` | `4.286.776` – `4.306.193` B | `-2089802784` .. `-741333734` |
| `items-v5.24.dat` – `v5.33.dat` (+osx) | `22` | `15.546` – `15.796` | `5.220.560` – `5.302.409` B | `-450078038` .. `1062770915` |
| `items-v5.36.dat` – `v5.37.dat` | `23` | `15.820` | `5.373.976` – `5.375.603` B | `876139451`, `-170272614` |
| `items-v5.39.dat` – `v5.40.dat` | `24` | `15.876` – `15.934` | `5.411.087` – `5.427.849` B | `829448197`, `-1478530396` |
| `items-v5.46.dat` | `25` | `16.124` | `5.592.680` B | `-1261176637` |
| `items-v5.47.dat` – `v5.57.dat` | `26` | `16.148` – `16.386` | `5.617.298` – `5.697.998` B | `1043231284` .. `-681141237` |
| `items-v5.59.dat` | `27` | `16.434` | `5.748.732` B | `966734738` |
| `items-v5.61.dat` | `27` | `16.480` | `5.763.965` B | `-201573653` |
| **`items-v5.62.dat` (TERBARU)** | **`27`** | **`16.580`** | **`5.795.521` B** | **`1849942333`** |

#### 2. Perbandingan dengan `GrowServer` Sekarang
- Di `GrowServer/`, belum ada file `.cache/items.dat` (karena `bun run setup` belum pernah dijalankan di checkout ini).
- `GrowServer/src/game/item/item-info.ts:24–86` secara otomatis mengambil `latest.json` dari `StileDevs/itemsdat-archive`, sehingga saat `bun run setup` dijalankan ia memang akan memilih **`items-v5.62.dat`**.
- **Catatan kecil README:** `GrowServer/README.md:67` menyebut `bun run wiki`, sementara `GrowServer/package.json:18` mendefinisikan script `"generate:wiki"` (sedangkan CLI `src/index.ts:204` mendukung `bun run src/index.ts wiki`).

#### 3. Verifikasi Kecocokan Parser (`grow-items@1.3.8` & `growtopia.wasm@0.2.0`)
- `GrowServer/package.json:50` & `GrowServer/bun.lock`: **`grow-items@1.3.8`** (juga versi **`latest` di npm registry**).
- `GrowServer/package.json:51` & `GrowServer/bun.lock`: **`growtopia.wasm@0.2.0`** (versi **`latest` di npm registry**; **tidak** mem-parse `items.dat` — hanya ENet transport & packet helper).
- **Hasil uji decode LIVE `itemsdat-archive/items-v5.62.dat` memakai `grow-items@1.3.8` (dijalankan dengan Node v22 dari `/tmp` tanpa mengubah repo):**
  - `decoded version`: **`27`** (dukungan `grow-items@1.3.8`: `version>=11` s/d `version>=27`)
  - `itemCount`: **`16580`**, `map.size`: **`16580`**
  - `buffer.mempos`: **`5795521`** == `raw.length` **`5795521`** (`diff: 0` byte tersisa)
  - Sample item: `0="Blank"`, `2="Dirt" (tiles_page1.rttex 8,20)`, `6="Main Door"`, `18="Fist"`, `32="Wrench"`, `242="World Lock"`, `1796="Diamond Lock"`, `7188="Blue Gem Lock"`, `16578="Immortal Giant Eye Head"`, `16579="Immortal Giant Eye Head Seed"`
  - Jumlah nama item rusak/non-printable (`badNames`): **`0`**
  - Round-trip `items.encode()`: **`5795521` B, `exact byte match: true`!**
  - Kompatibilitas browser `grow-items@1.3.8`: **`has node import: false`, `uses Buffer: false`** → **dapat langsung dipakai di klien web browser!**

> **Versi `items.dat` yang dipilih:** **`items-v5.62.dat`** (format versi **27**, **16.580** item, `5.795.521` B, hash **`1849942333`**). **TIDAK perlu upgrade parser** karena `grow-items@1.3.8` sudah mendukung v27 secara penuh dan byte-exact, serta cocok dengan `growserver-cache` v5.62.

#### 4. Audit Cakupan Aset `items-v5.62.dat` di `growserver-cache/public/growtopia/`
- **`item.texture` (sprite sheet utama):** **109 / 109 ada (0 hilang!)**.
- **`item.extraFile` (1.475 entri unik):**
  - **1.409** ada langsung pada path yang tercantum.
  - **46** berupa `audio/mp3/*.mp3` → **46 / 46** padanan `audio/ogg/*.ogg` tersedia (`0` hilang).
  - **20** tidak ditemukan di `growserver-cache` (dicatat apa adanya, **tidak akan dipalsukan**):
    - Non-tekstur / metadata: `player_tribute.txt`, `anim_ms`, `100`, `audio/spell.wav`, `GameData/NPCRenderers/DragonsBreathProjectile.xml`, `GameData/UI/WorldUI/EventButtons/EventPanel.rml`, `GameData/UI/WorldUI/EventButtons/EventPanel.rcss`
    - Tekstur/ekstensi: `game/gd_prom.rttex`, `game/player_back3_icon.rttex`, `game/player_hair_monthly1`, `game/p_sudr.rttex`, `interface/large/WINTERFEST_REPLACE_BANNER.rttex`, `game/bg_pp_cloudmoonstars.rttex`, `interface/large/p_friendly_dog.rttex`, `game/bg_PR_foreground.rttex`, `game/bg_PR_foreground_left.rttex`, `game/bg_PR_foreground_right.rttex`, `game/bg_PR_midgound.rttex`, `game/bg_PR_midgound_left.rttex`, `game/bg_PR_midgound_right.rttex`

---

## Diagram Alur Arsitektur

### 1. Dual-Transport & Shared Game Engine (Cross-Play APK ↔ Browser)

```text
+-----------------------+              +-------------------------------------+
| Native Client / APK   |              | Web Browser (Desktop & Mobile)      |
| (Growtopia 5.62)      |              | web/ (TS + Vite + Canvas2D/WebGL)   |
|  - ENet / UDP         |              |  - Binary WebSocket (/ws)           |
|  - grow-items v27     |              |  - grow-items@1.3.8 + RTTEX decoder |
+-----------+-----------+              |  - AssetProvider (swappable)        |
            |                          +------------------+------------------+
            | HTTPS + UDP:17091                           | HTTPS + WSS (/ws)
            v                                             v
+----------------------------------------------------------------------------+
|                        Caddy Reverse Proxy (:443)                          |
|  Native hosts (TIDAK DIUBAH):             Web host (BARU, saat WEB_CLIENT) |
|   growtopia1/2.com -> :17900               /        -> web static / Vite   |
|   login.growserver.test -> :17901          /api/web -> :17901 / :17903     |
|   cdn.growserver.test -> :17902            /assets  -> :17902 (CDN lokal)  |
|                                            /ws      -> :17903 (WS gateway) |
+-----------+---------------------------------------------+------------------+
            |                                             |
            v                                             v
+-----------------------+                     +-----------------------+
| ENetPeerAdapter       |                     | WebSocketPeerAdapter  |
| (growtopia.wasm Peer) |                     | (Bun.serve ServerWS)  |
+-----------+-----------+                     +-----------+-----------+
            |                                             |
            +--------------------+   +--------------------+
                                 |   |
                                 v   v
                    +-----------------------------+
                    |  interface TransportPeer    |
                    |  id, transport, send(bytes) |
                    |  disconnect / Now / Later   |
                    +--------------+--------------+
                                   |
                                   v
         +---------------------------------------------------+
         | Shared Game Packet Dispatcher (handlePacket)      |
         |  - GameMessageMap (text actions, chat, dialog)    |
         |  - handleTankPacket (STATE, TILE_CHANGE, drops)   |
         |  - VariantHandler & ActionsHandler                |
         +-------------------------+-------------------------+
                                   |
                                   v
         +---------------------------------------------------+
         | ServerManager.players (Collection<string, Player>)|
         | WorldManager.worlds   (Collection<string, World>) |
         |   -> APK & Browser di instance World YANG SAMA    |
         +-------------------------+-------------------------+
                                   |
                                   v
         +---------------------------------------------------+
         | Kysely + LibSQL (data/local.db) + data/worlds/    |
         +---------------------------------------------------+
```

### 2. Alur Login Native vs Browser

```text
[NATIVE / APK — TIDAK BERUBAH]
POST /growtopia/server_data.php (UA: UbiServices_SDK*)
  -> WebView login.growserver.test/player/login/dashboard
  -> POST /player/growid/login/validate -> 302 /validate/checktoken/:ltoken (accountAge:2)
  -> UDP #1 connect -> SERVER_HELLO -> send ltoken -> OnSendToServer(transferToken) -> disconnect
  -> UDP #2 connect -> send token+user -> GDPR + OnSuperMain -> (refresh_item_data) -> enter_game

[BROWSER — BARU (WEB_CLIENT=1)]
GET / (memuat SPA web client)
  -> GET /api/web/items/meta -> GET /api/web/items.dat?v=27&h=<itemsModifiedHash> (cached)
  -> POST /api/web/auth/login atau /register (JSON)
     <- { status: "ok", sessionToken, player: { id, name, displayName, role } }
  -> Connect WSS /ws (binaryType = "arraybuffer")
     <- SERVER_HELLO (01 00 00 00 00)
     -> GENERIC_TEXT: action|web_auth\ntoken|<sessionToken>\nprotocol|216\nplatformID|9
        (server validasi via SessionDB.getByToken + PlayerDB.getById, kick duplikat IN_GAME)
     <- SetHasGrowID + OnOverrideGDPRFromServer + OnSuperMain + OnSetFeatureEnableFlags
     -> GAME_MESSAGE: action|enter_game
     <- SEND_INVENTORY_STATE, OnSetBux(i64), OnSetVouchers, Gazette, OnRequestWorldSelectMenu, PING_REQUEST
     -> GAME_MESSAGE: action|join_request\nname|START
     <- SEND_MAP_DATA (v0x19) + OnSpawn (local & others) + OnSetClothing + SET_CHARACTER_STATE
```

### 3. Alur `AssetProvider` (Real Growtopia sekarang, Pixel Art sendiri nanti)

```text
WorldRenderer / AvatarRenderer / InventoryUI
                    |
                    v
         <<interface>> AssetProvider
          - loadItemsMeta(): Promise<ItemsMeta>
          - getSpriteSheet(textureName): Promise<ImageBitmap>
          - getTileRegion(itemDef, autotileMask): SpriteRect
          - getAudioUrl(rawPath): string
          - preloadCoreSheets(): Promise<void>
            /                               \
           v                                 v
GrowtopiaRttexAssetProvider        CustomPixelArtAssetProvider (masa depan)
 - fetch /assets/growtopia/game/*.rttex   - fetch /custom-art/*.png + atlas.json
 - DecompressionStream("deflate")
 - stride = PoT (w, h), flipY, crop (ow, oh)
 - cache LRU + IndexedDB
 - map audio/mp3/*.mp3 -> audio/ogg/*.ogg
```

---

## Daftar File yang Akan Diubah & Dibuat (Fase 1 – 4)

> Semua fitur baru di server digerakkan oleh env/config **`WEB_CLIENT=1`** (default nonaktif / tidak mengubah perilaku jalur native).

### Fase 1 — Transport WebSocket
- **Baru:** `GrowServer/src/game/network/transport.ts` — interface `TransportPeer`, `TransportKind`, `RawPacketCodec` (termasuk builder `encodeTextPacket` tanpa ketergantungan wajib ke `growtopia.wasm` `TextPacket`), `ENetPeerAdapter`, `WebSocketPeerAdapter`.
- **Baru:** `GrowServer/src/game/network/ws-guard.ts` — rate limiter token-bucket per kategori paket (adopsi pola `SessionGuard`), batas ukuran frame (`MAX_WS_FRAME_BYTES`, default 256 KB), batas `bufferedAmount` backpressure (4 MB), timeout handshake auth.
- **Baru:** `GrowServer/src/services/ws-gateway.ts` — server WebSocket `Bun.serve` pada port terkonfigurasi (`WEB_WS_PORT`, default `17903`, path `/ws`), ping/keepalive (interval + dead-peer sweep), disconnect bersih.
- **Ubah:** `GrowServer/src/game/player/index.ts` — ubah tipe `peer` dari `Peer` ke `TransportPeer`; `sendBuffer(Uint8Array | Buffer)` + `send(Packet | Uint8Array)`.
- **Ubah:** `GrowServer/src/game/packets/variants.ts` — terima `TransportPeer` di `VariantHandler`.
- **Ubah:** `GrowServer/src/game/packets/actions.ts` — terima `TransportPeer` di `ActionsHandler`, gunakan helper `encodeTextPacket`.
- **Ubah:** `GrowServer/src/game/server/game-server.ts` — ekstrak `handleIncomingPacket(player, data)` (atau delegasikan) agar dipakai bersama oleh ENet `GameServer` dan `ws-gateway.ts`.
- **Ubah:** `GrowServer/src/game/server/server-manager.ts` — `broadcast()` / `broadcastToWorld()` mendukung `Uint8Array | Buffer | Packet` agar tidak perlu alokasi WASM `Packet` untuk peer WS.
- **Ubah:** `GrowServer/src/game/world/world.ts` & `GrowServer/src/game/world/tile.ts` — gunakan `player.sendBuffer(...)` / helper transport-agnostic.
- **Ubah:** `GrowServer/src/game/network/tank-handler.ts` — tangani `PING_REPLY` (catat RTT/lastPong) dan `PING_REQUEST` (balas `PING_REPLY`).
- **Ubah:** `GrowServer/src/index.ts` & `GrowServer/src/configs/server-config.ts` & `GrowServer/src/constants.ts` — konfigurasi opsional `WEB_CLIENT`, `WEB_PORT`, `WEB_WS_PORT`, `WEB_CDN_CACHE_DIR`.
- **Baru (test):** `GrowServer/tests/ws-transport.test.ts` — uji paket teks & tank via WS memanggil handler yang sama dengan ENet, rate limit, frame size cap, handshake, disconnect bersih.

### Fase 2 — Login, `items.dat`, dan Aset untuk Browser
- **Baru:** `GrowServer/src/services/web-api.ts` — route Hono `/api/web/auth/{login,register,me,logout}`, `/api/web/items/meta`, `/api/web/items.dat`, `/api/web/health`, middleware CORS saat `WEB_CLIENT=1`.
- **Ubah:** `GrowServer/src/services/login-server.ts` — ekstrak helper auth yang dapat dipakai ulang oleh jalur native dan `/api/web/auth/*` (tanpa mengubah satu pun route native `/player/*`). Perbaiki/dokumentasikan `accountAge: 2` di `createLoginData()` bila disetujui.
- **Ubah:** `GrowServer/src/services/cdn-server.ts` — dukung mount lokal `growserver-cache/public/growtopia` (via `WEB_CDN_CACHE_DIR`, tetap prioritaskan `resources/cdn-static/`), fallback `audio/mp3/*.mp3` → `audio/ogg/*.ogg`, ETag + `Cache-Control`, proteksi path traversal `resolveSafeSubpath()`.
- **Ubah:** `GrowServer/src/utils/proton.ts` — perbaiki `RTTEX.decode()` agar memakai stride PoT `width × height` lalu crop ke `originalWidth × originalHeight` (plus unit test).
- **Baru:** `GrowServer/src/resources/caddy/Caddyfile.web` — contoh/template Caddy satu domain untuk web (`/`, `/api/web/*`, `/assets/*`, `/ws`) **tanpa mengubah** `Caddyfile` dan `Caddyfile.dev` jalur native.
- **Setup data:** salin `itemsdat-archive/items-v5.62.dat` ke `GrowServer/.cache/items.dat` (tanpa menimpa bila ada — simpan backup `.bak` bila pernah ada), jalankan verifikasi hash/item count/nama.
- **Baru (test):** `GrowServer/tests/web-auth-and-assets.test.ts` — uji register/login/me/logout, verifikasi `items.dat` hash sama persis dengan `itemsModifiedHash`, uji CDN lokal + mapping `.mp3 → .ogg` + path traversal 403.

### Fase 3 — Klien Web Minimal (`web/`)
- **Folder baru:** `web/` (TypeScript + Vite, render 2D Canvas2D dengan `imageSmoothingEnabled = false` / opsi WebGL2):
  - `web/src/net/` — `protocol.ts` (codec text packet, tank packet 56B, VariantList termasuk `SIGNED_INT64`, world `SEND_MAP_DATA` v`0x19` + tile extra parser, inventory state), `ws-client.ts` (koneksi biner `/ws`, keepalive, reconnect eksponensial + state resync).
  - `web/src/assets/` — `provider.ts` (`AssetProvider` interface), `rttex.ts` (decoder RTPACK/RTTXTR PoT-aware + flipY + crop menggunakan `DecompressionStream`), `items.ts` (memuat `/api/web/items.dat?v=...&h=...` dengan `grow-items@1.3.8` + cache IndexedDB), `growtopia-provider.ts` (`GrowtopiaRttexAssetProvider` memakai sprite asli v5.62).
  - `web/src/engine/` — `loop.ts` (fixed-timestep 60 Hz + timer fallback saat tab hidden), `physics.ts` (gravitasi, lompat, double jump, tabrakan tile solid/platform/gate/door), `autotile.ts` (bitmask koneksi blok Growtopia / `spreadType`), `renderer.ts` (langit/weather, background, foreground, retak damage, tree/seed, dropped items, avatar + pakaian dasar + name tag warna kode `` ` `` + talk bubble, highlight jangkauan punch/place).
  - `web/src/input/` — keyboard (`A/D`/panah, `W`/`Space` lompat, klik/tap tile untuk punch/place/wrench, `Enter` chat, `E` enter door) + kontrol touch responsif untuk mobile (D-pad virtual + tombol jump/punch).
  - `web/src/ui/` — layar Login/Register, World Select Menu + search, HUD (nama world, gems, quick exit, tombol chat, hotbar/inventory panel + equip clothes), Chat log dengan parser warna `` ` `` Growtopia, Dialog renderer dasar (`OnDialogRequest` → `dialog_return`), indikator koneksi/reconnect.

### Fase 4 — Pengujian, Hardening & Dokumentasi
- **Baru (test):** `GrowServer/tests/crossplay-integration.test.ts` — 2 klien (1 mock ENet `TransportPeer`, 1 WS live) masuk world yang sama, saling menerima `OnSpawn`, gerak (`STATE`), place/break (`TILE_CHANGE_REQUEST`), dan chat (`OnTalkBubble`/`OnConsoleMessage`).
- **Baru (script):** `GrowServer/tests/load-ws.ts` — uji beban 50 klien WS bersamaan, ukur p50/p95/p99 latensi & RSS memori.
- **Ubah:** `GrowServer/src/game/network/tank-handler.ts` — hardening server-authoritative: validasi `Number.isFinite`, batas peta, kecepatan maksimum / anti-noclip dasar (`isSolid` + `pathHitsSolid`), validasi jangkauan punch/build (`characterStats.punchRange` / `buildRange`) untuk semua klien.
- **Baru:** `docs/web-client-usage.md` — panduan menjalankan lokal (mode native vs `WEB_CLIENT=1`), build klien web, deploy Caddy/WSS, dan seluruh env var.

---

## Rencana Penataan & Pembersihan Repo (`made-in-dewe`) — Menunggu Persetujuan

Sesuai catatan #1 Anda (*"hapus yang tidak berguna"*) dan batasan (*"jangan menghapus file tanpa persetujuan saya"*), **belum ada file yang dihapus di Fase 0**. Berikut opsi pembersihan untuk Anda setujui:

| Item | Ukuran | Status / Rekomendasi |
| --- | ---: | --- |
| `gt-localhost/` | `638M` | Hanya referensi pola (memuat `data/client/parts/` 326M, `build/` 89M debug script, `server_runtime.cjs` 11M). **Jika memilih Opsi A**, dapat dihapus seluruhnya setelah Fase 0 (atau tetap disimpan sementara sampai Fase 3 selesai). |
| `itemsdat-archive/items-v5.10.dat` .. `items-v5.61.dat` (25 file lama) | `~126M` | Dapat dihapus jika hanya menyimpan `items-v5.62.dat` (`5,8M`) + `latest.json`. |
| `growserver-cache/public/growtopia/**/*.tmp` (11 file) & `*.psd` (5 file) | kecil | File sisa/source tidak dipakai runtime. |
| `growserver-cache/src/` + `astro.config.mjs` | kecil | Bisa dipertahankan atau cukup pindahkan `public/growtopia/` ke folder aset bersama jika repo disatukan. |

> **Catatan teknis snapshot/Git:** Menghapus ratusan MB sekaligus dari repo Git yang sudah ter-commit hanya menghapus di HEAD (history commit `275673d` tetap ada di `.git`). Untuk menjaga ukuran push/patchset kecil (batas patchset Arena ~128 MB), perubahan per fase akan dibuat ramping.

---

## Risiko & Mitigasi

| Risiko | Dampak | Mitigasi |
| --- | --- | --- |
| **`bun` belum terpasang di sandbox** | Tidak dapat menjalankan `bun test`, `bun run tsc --noEmit`, atau `bun run start` sebelum Bun diinstal | Pada awal Fase 1, cek/instal Bun (memerlukan akses unduh — **catatan:** outbound sandbox hanya mengizinkan `github.com`, `codeload.github.com`, `api.github.com`, `registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org`, sehingga Bun dapat diunduh dari GitHub Releases `oven-sh/bun` via `github.com`!). |
| **Wiki scraper `generate-wiki.ts` butuh akses `growtopia.fandom.com`** | Diblokir outbound sandbox (hanya host allowlist di atas) | Jalankan setup dengan `--skip-wiki` di sandbox dan catat status wiki sebagai lingkungan offline; pengguna dapat menjalankan `bun run generate:wiki` di mesin dengan akses internet penuh. |
| **Bug stride PoT pada `RTTEX.decode()`** | 372/868 tekstur non-PoT rusak/miring jika pakai decoder lama | Tulis decoder RTTEX PoT-aware (stride `width × height`, flip vertikal, crop `originalWidth × originalHeight`) dan uji dengan fixture `.rttex` asli (PoT & non-PoT). |
| **Tile extra data `SEND_MAP_DATA` v`0x19` sangat beragam** | Parser klien web bisa kehilangan sinkronisasi offset byte saat bertemu tile dengan `TILEEXTRA` | Implementasikan parser seluruh tipe extra data yang ada di `GrowServer/src/game/world/tiles/*.ts` + fallback diagnostik jelas (dan uji terhadap hasil real `World.serialize()`). |
| **Aturan single-executable `bun build --compile` (`AGENTS.md` §5)** | Dynamic `fs.readdir`/`readFile` pada core assets merusak `bun run compile` | Tetap gunakan static import di `src/resources/index.ts` untuk template core; aset `growserver-cache` dan bundle `web/dist` disajikan dari path terkonfigurasi (`WEB_CLIENT=1`) saat mode web aktif. |
| **Anti-cheat movement belum ada di `GrowServer`** | `tank-handler.ts:29–42` langsung mempercayai `posX`/`posY` dari klien dan tidak cek range punch/place | Tambahkan validasi server-authoritative di Fase 4 dengan toleransi lag wajar agar tidak me-rewind pemain sah (baik APK maupun browser). |
| **20 `extraFile` absen di `growserver-cache`** | Permintaan ke 20 file opsional tersebut mengembalikan 404 | Tangani 404 dengan graceful fallback/skip pada `AssetProvider` tanpa memalsukan tekstur dan catat log warning ringan. |
| **Live Preview / Proxy URL** | Browser pengguna tidak berada di localhost sandbox | Bind server ke `0.0.0.0`, izinkan origin preview, gunakan URL relatif (`/api/web/*`, `/assets/*`, `/ws`) dan proxy Vite saat dev. |

---

## Hal yang Belum Terverifikasi (Fase 0)

1. **`bun run setup`, `bun test`, `bun run tsc --noEmit`, dan `bun run start`** — *belum terverifikasi* karena `bun` dan `GrowServer/node_modules` belum terpasang di sandbox.
2. **Scraping `.cache/wiki.json` (`bun run generate:wiki`)** — *belum terverifikasi* (dan `growtopia.fandom.com` di luar outbound allowlist sandbox).
3. **Koneksi klien native/APK Growtopia 5.62 asli secara end-to-end** — *belum terverifikasi* (tidak ada binary APK/PC Growtopia di sandbox; nanti di Fase 4 diverifikasi lewat mock ENet peer & uji protokol biner).
4. **Kompilasi standalone `bun run compile` dengan `WEB_CLIENT=1`** — *belum terverifikasi* (akan diuji setelah Bun terpasang & Fase 1–2 selesai).
5. **Streaming `gt-localhost` `client.data` dari CDN HuggingFace** — *belum terverifikasi* (di luar outbound allowlist, tidak diperlukan jika memakai Opsi A).

---

## Task List Keseluruhan

- [x] **Fase 0:** Investigasi `GrowServer`, `growserver-cache`, `itemsdat-archive`, `gt-localhost`; verifikasi live `items-v5.62.dat` + `grow-items@1.3.8` + cakupan aset `.rttex`/`.ogg`; tulis `docs/web-client-plan.md`.
- [ ] **Fase 1:** Instal Bun (`oven-sh/bun` via GitHub Release) + `bun install`; abstraksi `TransportPeer` (`ENet` & `WebSocket`); gateway WS `Bun.serve` + rate-limit + keepalive + frame cap; `bun test` + `tsc --noEmit`.
- [ ] **Fase 2:** Endpoint auth web `/api/web/auth/*`, endpoint `/api/web/items.dat` berversi+hash, CDN lokal `growserver-cache` + mapping `.mp3 → .ogg`, perbaikan PoT `RTTEX.decode()`, `Caddyfile.web`, setup `.cache/items.dat` v5.62; verifikasi hash & tes otomatis.
- [ ] **Fase 3:** Bangun klien web `web/` (TS + Vite, Canvas2D/WebGL, `AssetProvider` + decoder `.rttex` asli Growtopia v5.62, `grow-items@1.3.8`, fixed-timestep loop, fisika, autotile, place/break, inventory, chat, multiplayer, dialog dasar, mobile touch, auto-reconnect).
- [ ] **Fase 4:** Tes integrasi cross-play (ENet mock + WS), uji beban 50 klien WS (latensi & memori), hardening anti-cheat gerakan/jangkauan, dokumentasi operasional (`docs/web-client-usage.md`).

---

## Keputusan yang Membutuhkan Persetujuan Anda Sebelum Fase 1

1. **Pendekatan Klien Web:** Setuju memakai **Opsi A** (klien web TS + Vite baru dengan **100% sprite `.rttex` & audio asli Growtopia v5.62** dari `growserver-cache`, cross-play penuh dengan APK 5.62, `AssetProvider` swappable, tanpa proxy ENet), **atau** ingin **Opsi B** (menggunakan WASM `ReGrowtopia 1.50` dari `gt-localhost` + adapter ENet-over-WS & downgrade protokol v27→v26)?
2. **Versi `items.dat`:** Setuju memakai **`items-v5.62.dat`** (format v27, 16.580 item, hash `1849942333`) dengan `grow-items@1.3.8` (sudah terverifikasi decode & encode byte-exact)?
3. **Pembersihan file tidak terpakai di repo `made-in-dewe`:**
   - Boleh hapus `gt-localhost/` (`638M`) sekarang, simpan dulu sampai Fase 3 selesai, atau pertahankan?
   - Boleh hapus 25 file `items.dat` lama di `itemsdat-archive/` (sisakan `items-v5.62.dat` + `latest.json`)?
   - Struktur repo: tetap `GrowServer/` + `web/` + `growserver-cache/public/growtopia/` (minimal diff), atau pindahkan isi `GrowServer/` ke root repo?
4. **Perbaikan kecil pada `login-server.ts`:** Setuju menyamakan `createLoginData()` (`accountAge: 25` → `2`) saat Fase 2?
5. **Instalasi Bun di sandbox:** Setuju kami mengunduh binary Bun v1.x (1.4+) dari GitHub Releases `oven-sh/bun` di Fase 1 agar `bun install`, `bun test`, `tsc --noEmit`, dan server live preview bisa dijalankan nyata?
