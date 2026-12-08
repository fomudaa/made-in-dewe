export type ChatFilterTab = "all" | "world" | "private" | "system" | "custom";
export type TouchMode = "auto" | "on" | "off";

export interface CustomChatFlags {
  global: boolean;
  world: boolean;
  private: boolean;
  system: boolean;
}

export interface ClientSettings {
  modernSidebarHud: boolean;
  modernSidebarHudScale: number;
  chatHeads: boolean;
  autofill: boolean;
  minecraftHealthBar: boolean;
  showFpsPing: boolean;
  touchMode: TouchMode;
  dprCap: 1 | 2;
  sfxVolume: number; // 0..100
  sfxMuted: boolean;
  chatFilter: ChatFilterTab;
  chatCustom: CustomChatFlags;
  chatTopToBottom: boolean;
  chatDocked: boolean;
  rememberedGrowId: string;
}

const STORAGE_KEY = "gs_web_settings_v2";

export const DEFAULT_SETTINGS: ClientSettings = {
  modernSidebarHud: true,
  modernSidebarHudScale: 0.9,
  chatHeads: true,
  autofill: true,
  minecraftHealthBar: true,
  showFpsPing: true,
  touchMode: "auto",
  dprCap: 2,
  sfxVolume: 45,
  sfxMuted: false,
  chatFilter: "all",
  chatCustom: {
    global: true,
    world: true,
    private: true,
    system: true,
  },
  chatTopToBottom: false,
  chatDocked: true,
  rememberedGrowId: "",
};

export function loadSettings(): ClientSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS, chatCustom: { ...DEFAULT_SETTINGS.chatCustom } };
    const parsed = JSON.parse(raw) as Partial<ClientSettings>;
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      modernSidebarHudScale: clamp(Number(parsed.modernSidebarHudScale ?? 0.9), 0.72, 1.15),
      sfxVolume: clamp(Number(parsed.sfxVolume ?? 45), 0, 100),
      dprCap: parsed.dprCap === 1 ? 1 : 2,
      chatCustom: {
        ...DEFAULT_SETTINGS.chatCustom,
        ...(parsed.chatCustom ?? {}),
      },
    };
  } catch {
    return { ...DEFAULT_SETTINGS, chatCustom: { ...DEFAULT_SETTINGS.chatCustom } };
  }
}

export function saveSettings(settings: ClientSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore storage errors in restricted contexts
  }
}

function clamp(v: number, min: number, max: number): number {
  return Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : min;
}
