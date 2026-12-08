import crypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CLIENT_SHA256, patchClient } from "../services/gt-web/client-patcher/patch-client";
import { loadGtWebConfig, resolveGtWebPaths } from "../services/gt-web/config";
import { resolveDataPackage } from "../services/gt-web/data-package";

const paths = resolveGtWebPaths();
const config = loadGtWebConfig(paths.configFile);
const errors: string[] = [];

const requiredPublicFiles = [
  "index.html",
  "MagnoliaClient-1.50.js",
  "WebLoaderData/RTLoader.js",
  "WebLoaderData/RmlUiEngine.js",
  "WebLoaderData/ModernSidebarHUD.js",
  "WebLoaderData/ModernDialogUI.js",
  "WebLoaderData/NativeChatHeads.js",
  "WebLoaderData/NativeAutofill.js",
  "WebLoaderData/NativeSession.js",
  "branding/logo.png",
  "manifest.json",
  "ui-assets.json",
];

for (const rel of requiredPublicFiles) {
  const full = join(paths.publicDir, rel);
  if (!existsSync(full)) {
    errors.push(`Missing web/public/${rel}`);
  }
}

if (!existsSync(paths.upstreamWasmFile)) {
  errors.push(`Missing upstream.wasm at ${paths.upstreamWasmFile}`);
} else {
  const raw = readFileSync(paths.upstreamWasmFile);
  const sha = crypto.createHash("sha256").update(raw).digest("hex");
  if (sha !== CLIENT_SHA256) {
    errors.push(`upstream.wasm SHA-256 mismatch: expected ${CLIENT_SHA256}, got ${sha}`);
  } else {
    const patched = patchClient(
      raw,
      config.hideLegacyCustomItemWarning,
      config.autofillLabel,
      config.serverName,
      paths.publicCacheDir,
    );
    console.log(`[check-web-client] client.wasm OK (${raw.length} B -> patched ${patched.length} B)`);
  }
}

if (!existsSync(paths.enetCodecWasmFile)) {
  errors.push(`Missing enet_codec.wasm at ${paths.enetCodecWasmFile}`);
} else {
  console.log(`[check-web-client] enet_codec.wasm OK (${paths.enetCodecWasmFile})`);
}

const pkg = resolveDataPackage(paths.partsDirs);
if (pkg.mode === "missing") {
  console.warn("[check-web-client] WARN: local client.data parts not found (will rely on CDN fallback).");
} else {
  console.log(`[check-web-client] client.data OK (mode=${pkg.mode}, size=${pkg.size}, dir=${pkg.directory})`);
}

if (!existsSync(join(paths.cdnCacheDir, "game", "tiles_page1.rttex"))) {
  errors.push(`Missing GrowServer cache texture at ${join(paths.cdnCacheDir, "game", "tiles_page1.rttex")}`);
} else {
  console.log(`[check-web-client] GrowServer cache OK (${paths.cdnCacheDir})`);
}

if (errors.length > 0) {
  for (const err of errors) console.error(`[check-web-client] ERROR: ${err}`);
  process.exit(1);
}

console.log(`[check-web-client] Ready! Server name="${config.serverName}", backend=GrowServer (/enet + /cache/*).`);
