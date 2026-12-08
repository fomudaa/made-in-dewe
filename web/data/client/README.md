# ReGrowtopia 1.50 Client Data Package (`client.data`)

The web client uses the audited `ReGrowtopia-1.50` Emscripten bundle copied from `gt-localhost/`:

- `upstream.wasm` (`4.6 MiB`, SHA-256 `9e5a82fa90926a8f33f651c672d7eed276538db51b083bfad034d1e7a2cf556d`) is stored directly in this directory and patched in memory on boot before being served at `/client/client.wasm`.
- `client.data` (`341,708,818` bytes, split into 17 x 20 MiB parts `part-000.bin`..`part-016.bin` with `manifest.json`) is **not duplicated here** while `gt-localhost/data/client/parts/` remains in the repository.
  - GrowServer's `/client/client.data` endpoint resolves `web/data/client/parts/` first and automatically falls back to `gt-localhost/data/client/parts/`.
  - On non-localhost deployments, `RTLoader.js` can also fall back to/from the pinned `client.data` CDN URL if local parts are absent.
  - **If you later remove `gt-localhost/`**, move `gt-localhost/data/client/parts/` into `web/data/client/parts/` first to keep offline/local serving active.
- All game cache assets (`/cache/*`, `items.dat`, `.rttex` textures, `.wav`/`.ogg` audio, `GameData/ItemRenderers/*.xml`) are served from **GrowServer's own cache** (`growserver-cache/public/growtopia/` + GrowServer's `items.dat` v27 converted to v18 on the fly + custom compiled items in `resources/cdn-static/`).
