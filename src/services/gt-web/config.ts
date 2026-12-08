import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { WEB } from "../../constants";

export interface GtWebMenuButton {
  text: string;
  url: string;
  color: string;
  textColor: string;
  iconPath: string;
  iconEnabled: boolean;
}

export interface GtWebServerConfig {
  serverName: string;
  logoPath: string;
  skipIntro: boolean;
  enableDeveloperMenu: boolean;
  minecraftHealthBar: boolean;
  growtopiaLoadingScreen: boolean;
  modernSidebarHud: boolean;
  modernSidebarHudScale: number;
  hideLegacyCustomItemWarning: boolean;
  splashes: string[];
  version: string;
  discordUrl: string;
  menuButton: GtWebMenuButton;
  autofillLabel: string;
  autofillAccent: string;
}

export interface GtWebPaths {
  rootDir: string;
  webDir: string;
  publicDir: string;
  publicCacheDir: string;
  configFile: string;
  upstreamWasmFile: string;
  enetCodecWasmFile: string;
  partsDirs: string[];
  cdnCacheDir: string;
  customCdnDirs: string[];
  logsDir: string;
}

const DEFAULT_GT_WEB_CONFIG: GtWebServerConfig = {
  serverName: "GrowServer",
  logoPath: "branding/logo.png",
  skipIntro: true,
  enableDeveloperMenu: false,
  minecraftHealthBar: true,
  growtopiaLoadingScreen: false,
  modernSidebarHud: true,
  modernSidebarHudScale: 0.9,
  hideLegacyCustomItemWarning: true,
  splashes: [
    "Welcome to {serverName}!",
    "Watch out for Lava, Cactus, and Acid hazards!",
  ],
  version: "V1.1",
  discordUrl: "https://discord.com/",
  menuButton: {
    text: "@salakpatty",
    url: "https://www.tiktok.com/@salakpatty",
    color: "#121212",
    textColor: "#FFFFFF",
    iconPath: "branding/tiktok.svg",
    iconEnabled: true,
  },
  autofillLabel: "Autofill",
  autofillAccent: "#E3B5FF",
};

/** Resolves all filesystem locations for the copied gt-localhost client & GrowServer cache. */
export function resolveGtWebPaths(overrides?: {
  rootDir?: string;
  cdnCacheDir?: string;
  customCdnDir?: string;
}): GtWebPaths {
  const rootDir = resolve(overrides?.rootDir ?? process.cwd());
  const webDir = join(rootDir, "web");
  const publicDir = join(webDir, "public");
  const cdnCacheDir = resolve(rootDir, overrides?.cdnCacheDir ?? WEB.CDN_CACHE_DIR);
  const customCdnDirs = [
    resolve(rootDir, overrides?.customCdnDir ?? join("resources", "cdn-static")),
    join(dirname(process.execPath), "resources", "cdn-static"),
    join(rootDir, "src", "resources", "custom-items"),
  ];

  const primaryWasm = join(webDir, "data", "client", "upstream.wasm");
  const fallbackWasm = join(rootDir, "gt-localhost", "data", "client", "upstream.wasm");
  const primaryCodec = join(webDir, "data", "enet_codec.wasm");
  const fallbackCodec = join(rootDir, "gt-localhost", "server", "enet_codec.wasm");

  return {
    rootDir,
    webDir,
    publicDir,
    publicCacheDir: join(publicDir, "cache"),
    configFile: join(webDir, "config", "server.json"),
    upstreamWasmFile: existsSync(primaryWasm) ? primaryWasm : fallbackWasm,
    enetCodecWasmFile: existsSync(primaryCodec) ? primaryCodec : fallbackCodec,
    // Check copied location first; fall back to gt-localhost/ so the 326 MiB split package is not duplicated in Git.
    partsDirs: [
      join(webDir, "data", "client", "parts"),
      join(rootDir, "gt-localhost", "data", "client", "parts"),
    ],
    cdnCacheDir,
    customCdnDirs,
    logsDir: join(rootDir, "logs"),
  };
}

/** Loads `web/config/server.json` merged with defaults and GrowServer's configured name when present. */
export function loadGtWebConfig(configFile?: string): GtWebServerConfig {
  const file = configFile ?? resolveGtWebPaths().configFile;
  let parsed: Partial<GtWebServerConfig> = {};
  try {
    if (existsSync(file)) {
      parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<GtWebServerConfig>;
    }
  } catch {
    parsed = {};
  }

  // Allow GT_WEB_SERVER_NAME env override; otherwise respect web/config/server.json.
  const rawName =
    process.env.GT_WEB_SERVER_NAME?.trim() ||
    (typeof parsed.serverName === "string" && parsed.serverName.trim()) ||
    DEFAULT_GT_WEB_CONFIG.serverName;

  // patchClient requires printable ASCII up to 18 chars for the fixed-width binary replacement.
  const asciiName = rawName.replace(/[^\x20-\x7e]/g, "").trim().slice(0, 18) || "GrowServer";
  const rawAutofill =
    typeof parsed.autofillLabel === "string" && /^[\x20-\x7e]+$/.test(parsed.autofillLabel)
      ? parsed.autofillLabel.slice(0, 70)
      : DEFAULT_GT_WEB_CONFIG.autofillLabel;

  return {
    ...DEFAULT_GT_WEB_CONFIG,
    ...parsed,
    serverName: asciiName,
    autofillLabel: rawAutofill,
    splashes: Array.isArray(parsed.splashes) && parsed.splashes.length > 0
      ? parsed.splashes.map((s) => String(s))
      : DEFAULT_GT_WEB_CONFIG.splashes,
    menuButton: {
      ...DEFAULT_GT_WEB_CONFIG.menuButton,
      ...(parsed.menuButton ?? {}),
    },
  };
}
