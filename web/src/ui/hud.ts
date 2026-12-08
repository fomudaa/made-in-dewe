import type { AssetProvider } from "../assets/provider";
import type { ItemDatabase } from "../game/items";
import type { WorldRenderer } from "../game/renderer";
import type { AvatarEntity, ChatMessage, InputState, InventoryEntry, WorldState } from "../game/types";
import type { AuthSession, ServerMeta } from "../net/api";
import type { ConnectionStatus } from "../net/client";
import { renderColoredTextInto, stripGrowtopiaColors } from "../protocol/colors";
import { ACTION_TYPE, ITEM_ID } from "../protocol/constants";
import type { ParsedDialog, WorldMenuEntry } from "../protocol/dialog-parser";
import type { ParsedStorePage, StoreProductItem } from "../protocol/store-parser";
import { EMOTE_LIST, queryAutofill, type AutofillSuggestion } from "./autofill";
import { clearPortraitCache, renderAvatarPortraitUrl, skinCssRgb } from "./portrait";
import {
  captureCanvasScreenshot,
  formatDuration,
  GameplayRecorder,
  type RecorderStatus,
} from "./recorder";
import { bindRttexImg, drawRttexCell } from "./rttex-ui";
import {
  loadSettings,
  saveSettings,
  type ChatFilterTab,
  type ClientSettings,
  type TouchMode,
} from "./settings";
import { isPortraitPhone, isTouchDevice, toggleFullscreen, tryEnterFullscreen } from "./viewport";

const SPLASH_LINES = [
  "Punch, build, and grow in any browser!",
  "Cross-play live with Android & Desktop!",
  "16,580+ authentic v5.62 items ready!",
  "Made with real .rttex sprites & audio!",
  "Press / for commands, Tab to autofill!",
  "Don't forget your World Lock!",
  "Try Photo Mode for clean screenshots!",
  "Welcome to GrowServer Web Client!",
];

const BASIC_SKINS: readonly number[] = [
  0x505c78ff,
  0x647296ff,
  0x788ab4ff,
  0x8295c3ff,
  0x96ace1ff,
  0xaac3ffff,
  0xb4ceffff,
  0xc8e5ffff,
];

const SUPPORTER_SKINS: readonly number[] = [
  0xa3ddb1ff,
  0xc5c241ff,
  0x2b4bd7ff,
  0x2a8a41ff,
  0xd551a9ff,
  0xf0f0f0ff,
  0xd27a3cff,
  0xefcbb1ff,
  0x0b94ffff,
  0x5032ffa0,
];

type InvCategory = "all" | "blocks" | "seeds" | "clothes" | "tools";

interface MailEntry {
  id: number;
  time: number;
  title: string;
  body: string;
  read: boolean;
}

export interface HudActions {
  onLogin: (growId: string, password: string) => Promise<void>;
  onRegister: (growId: string, password: string, confirmPassword: string) => Promise<void>;
  onPlayOnline: () => void;
  onLogout: () => Promise<void>;
  onJoinWorld: (name: string) => void;
  onLeaveWorld: () => void;
  onGoHome: () => void;
  onSendChat: (text: string) => void;
  onSelectItem: (itemId: number) => void;
  onUseOrEquipItem: (itemId: number) => void;
  onDropItem: (itemId: number) => void;
  onTrashItem: (itemId: number) => void;
  onItemInfo: (itemId: number) => void;
  onRespawn: () => void;
  onOpenSelfProfile: () => void;
  onWrenchPlayer: (netId: number) => void;
  onOpenStore: () => void;
  onStoreBuy: (button: string, selection?: string) => void;
  onCloseStore: () => void;
  onSetSkin: (colorUint32: number) => void;
  onDialogSubmit: (dialog: ParsedDialog, buttonClicked: string, fields: Record<string, string>) => void;
  onDialogDismiss: () => void;
  onZoom: (delta: number) => void;
  onSettingsChanged: (settings: ClientSettings) => void;
  getPlayersInWorld: () => AvatarEntity[];
  getLocalAvatar: () => AvatarEntity | null;
  getAudioCaptureStream: () => MediaStream | null;
  touchInput: InputState;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function heartSvg(filled: boolean): string {
  const fill = filled ? "#e92c2c" : "#3a3a3a";
  const hi = filled ? "#ff9e9e" : "#555";
  return `<svg class="gt-heart" viewBox="0 0 9 8" shape-rendering="crispEdges" aria-hidden="true">
    <path fill="#111" d="M1 0h2v1h1v1h1V1h1V0h2v1h1v3H8v1H7v1H6v1H5v1H4V7H3V6H2V5H1V4H0V1h1z"/>
    <path fill="${fill}" d="M1 1h2v1h1v1h1V2h1V1h2v3H7v1H6v1H5v1H4V6H3V5H2V4H1z"/>
    <rect x="2" y="2" width="1" height="1" fill="${hi}"/>
  </svg>`;
}

/**
 * Full modern Growtopia / `gt-localhost` UI layer built cleanly on top of GrowServer's
 * live TypeScript engine, official v5.62 `.rttex` graphics, and `CenturyGothicBold` styling.
 */
export class GameHud {
  public readonly settings: ClientSettings;
  private readonly recorder: GameplayRecorder;
  private recStatus: RecorderStatus = { recording: false, elapsedSec: 0, withAudio: false, mimeType: "" };

  // State
  private meta: ServerMeta | null = null;
  private session: AuthSession | null = null;
  private world: WorldState | null = null;
  private assets: AssetProvider | null = null;
  private items: ItemDatabase | null = null;
  private renderer: WorldRenderer | null = null;
  private gems = 0;
  private rttMs = 0;
  private fps = 60;
  private playerCount = 0;
  private hearts = 10;
  private maxHearts = 10;
  private worldMenu: WorldMenuEntry[] = [];
  private inventory: InventoryEntry[] = [];
  private maxSlots = 16;
  private selectedItem: number = ITEM_ID.FIST;
  private invOpen = false;
  private invCat: InvCategory = "all";
  private invSearch = "";
  private chatMessages: readonly ChatMessage[] = [];
  private chatExpanded = false;
  private chatMinimized = false;
  private emotesOpen = false;
  private unreadChat = 0;
  private lastSeenChatId = 0;
  private photoMode = false;
  private ftueOpen = false;
  private rotateDismissed = false;
  private authMode: "login" | "register" = "login";
  private activeStore: ParsedStorePage | null = null;
  private storeSelectedId = "";
  private autofillSuggestions: AutofillSuggestion[] = [];
  private autofillIdx = 0;
  private mailList: MailEntry[] = [];
  private mailSeq = 1;
  private lastMailMsgId = 0;
  private toastTimer: number | null = null;

  // Root layer refs
  private readonly loaderEl: HTMLDivElement;
  private readonly loaderLogoImg: HTMLImageElement;
  private readonly loaderFallbackTitle: HTMLHeadingElement;
  private readonly loaderHeaderText: HTMLSpanElement;
  private readonly loaderTextEl: HTMLParagraphElement;
  private readonly loaderRingWrap: HTMLDivElement;
  private readonly loaderRingFill: SVGCircleElement;
  private readonly loaderRingPct: HTMLSpanElement;
  private readonly loaderMiniEl: HTMLDivElement;

  private readonly startScreenEl: HTMLDivElement;
  private readonly startLogoImg: HTMLImageElement;
  private readonly startLogoFallback: HTMLHeadingElement;
  private readonly startOnlineEl: HTMLDivElement;
  private readonly startLoginBadge: HTMLDivElement;
  private readonly startLoginName: HTMLDivElement;
  private readonly startRegisterBtn: HTMLButtonElement;
  private readonly startMetaEl: HTMLDivElement;

  private readonly worldSelectEl: HTMLDivElement;
  private readonly wsInput: HTMLInputElement;
  private readonly wsUserLabel: HTMLSpanElement;
  private readonly wsChipsWrap: HTMLDivElement;

  private readonly worldHudEl: HTMLDivElement;
  private readonly hudAvatarImg: HTMLImageElement;
  private readonly hudNameEl: HTMLDivElement;
  private readonly hudGemsEl: HTMLSpanElement;
  private readonly hudWorldMiniName: HTMLSpanElement;
  private readonly hudWorldMiniInfo: HTMLSpanElement;
  private readonly hudJimImg: HTMLImageElement;
  private readonly hudMailImg: HTMLImageElement;
  private readonly hudMailDot: HTMLSpanElement;
  private readonly hudRecBtn: HTMLButtonElement;
  private readonly hudRecLabel: HTMLSpanElement;
  private readonly ftuePopEl: HTMLDivElement;

  private readonly photoBtnImg: HTMLImageElement;
  private readonly menuBtnImg: HTMLImageElement;
  private readonly chatBtnImg: HTMLImageElement;
  private readonly friendBtnImg: HTMLImageElement;
  private readonly shopBtnImg: HTMLImageElement;
  private readonly chatUnreadBadge: HTMLSpanElement;
  private readonly photoBarEl: HTMLDivElement;
  private readonly photoRecBtn: HTMLButtonElement;

  private readonly consoleWrap: HTMLDivElement;
  private readonly consoleTabsBar: HTMLDivElement;
  private readonly consoleCustomPop: HTMLDivElement;
  private readonly consoleLogEl: HTMLDivElement;
  private readonly consolePreviewEl: HTMLDivElement;
  private readonly consoleInputRow: HTMLFormElement;
  private readonly chatInput: HTMLInputElement;
  private readonly emoteStripEl: HTMLDivElement;
  private readonly autofillEl: HTMLDivElement;
  private readonly consoleHandleBtn: HTMLButtonElement;

  private readonly invDockEl: HTMLDivElement;
  private readonly heartsBarEl: HTMLDivElement;
  private readonly invHandleBtn: HTMLButtonElement;
  private readonly invToolbarEl: HTMLDivElement;
  private readonly invSearchInput: HTMLInputElement;
  private readonly invCapEl: HTMLSpanElement;
  private readonly invGridEl: HTMLDivElement;
  private readonly invActionsEl: HTMLDivElement;
  private readonly invSelNameEl: HTMLSpanElement;
  private readonly invActionBtnsEl: HTMLDivElement;

  private readonly touchLayerEl: HTMLDivElement;
  private readonly touchLeftImg: HTMLImageElement;
  private readonly touchRightImg: HTMLImageElement;
  private readonly touchHitImg: HTMLImageElement;

  private readonly authModalEl: HTMLDivElement;
  private readonly authTabLogin: HTMLButtonElement;
  private readonly authTabReg: HTMLButtonElement;
  private readonly authGrowId: HTMLInputElement;
  private readonly authPass: HTMLInputElement;
  private readonly authConfirmWrap: HTMLDivElement;
  private readonly authConfirm: HTMLInputElement;
  private readonly authErr: HTMLDivElement;
  private readonly authSubmitBtn: HTMLButtonElement;

  private readonly modalHostEl: HTMLDivElement;
  private readonly dialogHostEl: HTMLDivElement;
  private readonly storeHostEl: HTMLDivElement;
  private readonly rotateOverlayEl: HTMLDivElement;
  private readonly reconnectBannerEl: HTMLDivElement;
  private readonly toastEl: HTMLDivElement;

  constructor(
    private readonly root: HTMLElement,
    private readonly canvas: HTMLCanvasElement,
    private readonly actions: HudActions,
  ) {
    this.settings = loadSettings();
    this.recorder = new GameplayRecorder((st) => {
      this.recStatus = st;
      this.syncRecorderUi();
    });
    this.recStatus = this.recorder.getStatus();

    // Seed welcome mailbox message
    this.mailList.push({
      id: this.mailSeq++,
      time: Date.now(),
      title: "Welcome to GrowServer Web!",
      body: "Cross-play is active with native ENet & Android clients. Use /help for commands, press Tab in chat for autofill, or tap the Shop icon to open the 6-tab store!",
      read: false,
    });

    // 1. LOADER SCREEN (exact gt-localhost aesthetic)
    this.loaderEl = el("div", "gt-loader");
    const lContent = el("div", "gt-loader-content");
    this.loaderLogoImg = el("img", "gt-loader-logo hidden");
    this.loaderLogoImg.alt = "GrowServer";
    this.loaderFallbackTitle = el("h1", "gt-loader-fallback-title", "GROWSERVER");
    const lWelcome = el("p", "gt-loader-welcome", "Welcome to");
    const lHeader = el("div", "gt-loader-header");
    this.loaderHeaderText = el("span", "", "GrowServer");
    lHeader.append(this.loaderHeaderText);
    this.loaderTextEl = el("p", "gt-loader-text", "Connecting to server...");

    this.loaderRingWrap = el("div", "gt-ring-wrap is-spinning");
    this.loaderRingWrap.innerHTML = `
      <svg class="gt-ring-svg" viewBox="0 0 54 54">
        <circle class="gt-ring-track" cx="27" cy="27" r="22"></circle>
        <circle class="gt-ring-fill" cx="27" cy="27" r="22"></circle>
      </svg>
    `;
    this.loaderRingFill = this.loaderRingWrap.querySelector(".gt-ring-fill") as SVGCircleElement;
    this.loaderRingPct = el("span", "gt-ring-pct", "");
    this.loaderRingWrap.append(this.loaderRingPct);

    lContent.append(this.loaderLogoImg, this.loaderFallbackTitle, lWelcome, lHeader, this.loaderTextEl, this.loaderRingWrap);
    this.loaderMiniEl = el("div", "gt-loader-mini");
    this.loaderMiniEl.innerHTML = `GrowServer Web Client (v5.62)<br/><small>Powered by real .rttex assets · Cross-play enabled</small>`;
    this.loaderEl.append(lContent, this.loaderMiniEl);

    // 2. START SCREEN (exact StartScreen.rml layout over live parallax canvas)
    this.startScreenEl = el("div", "gt-start-screen hidden");
    this.startOnlineEl = el("div", "gt-start-online");
    this.startOnlineEl.innerHTML = `<span class="gt-dot-online"></span><span>0 Online</span>`;

    this.startLoginBadge = el("div", "gt-start-login-badge hidden");
    this.startLoginBadge.append(el("div", "gt-start-login-label", "Logged in as:"));
    this.startLoginName = el("div", "gt-start-login-name", "");
    const startLogoutBtn = el("button", "gt-btn gt-btn-yellow gt-btn-sm", "Logout");
    startLogoutBtn.type = "button";
    startLogoutBtn.addEventListener("click", () => void this.actions.onLogout());
    this.startLoginBadge.append(this.startLoginName, startLogoutBtn);

    const logoWrap = el("div", "gt-start-logo-wrap");
    this.startLogoImg = el("img", "gt-start-logo hidden");
    this.startLogoImg.alt = "GrowServer";
    this.startLogoFallback = el("h1", "gt-loader-fallback-title", "GROWSERVER");
    const splashText = SPLASH_LINES[Math.floor(Math.random() * SPLASH_LINES.length)]!;
    const splashEl = el("div", "gt-start-splash", splashText);
    logoWrap.append(this.startLogoImg, this.startLogoFallback, splashEl);

    const startBtns = el("div", "gt-start-buttons");
    const playBtn = el("button", "gt-btn gt-btn-green gt-start-play");
    playBtn.type = "button";
    playBtn.append(el("span", "gt-start-play-inner", "Play Online"));
    playBtn.addEventListener("click", () => {
      if (isTouchDevice()) tryEnterFullscreen();
      if (this.session) {
        this.actions.onPlayOnline();
      } else {
        this.openAuthModal("login");
      }
    });

    this.startRegisterBtn = el("button", "gt-btn gt-btn-yellow gt-start-sub", "Create GrowID");
    this.startRegisterBtn.type = "button";
    this.startRegisterBtn.addEventListener("click", () => this.openAuthModal("register"));

    const startOptBtn = el("button", "gt-btn gt-start-sub", "Options");
    startOptBtn.type = "button";
    startOptBtn.addEventListener("click", () => this.openOptionsModal());

    const startAboutBtn = el("button", "gt-btn gt-start-sub", "About");
    startAboutBtn.type = "button";
    startAboutBtn.addEventListener("click", () => this.openAboutModal());

    startBtns.append(playBtn, this.startRegisterBtn, startOptBtn, startAboutBtn);
    this.startMetaEl = el("div", "gt-start-meta", "GrowServer · v5.62 Web Client");
    this.startScreenEl.append(this.startOnlineEl, this.startLoginBadge, logoWrap, startBtns, this.startMetaEl);

    // 3. LOGIN / REGISTER MODAL (gt-localhost teal bordered box)
    this.authModalEl = el("div", "gt-overlay hidden");
    const authBox = el("form", "gt-box");
    authBox.style.width = "min(92vw, 410px)";
    const authHdr = el("div", "gt-box-header");
    const authTitle = el("h3", "gt-box-title");
    authTitle.innerHTML = `<img src="/branding/favicon.png" alt=""/><span>GrowID Account</span>`;
    const authClose = this.makeCloseButton(() => this.authModalEl.classList.add("hidden"));
    authHdr.append(authTitle, authClose);

    const authBody = el("div", "gt-box-body");
    const authTabs = el("div", "gt-tabs");
    this.authTabLogin = el("button", "gt-tab active", "Log In");
    this.authTabLogin.type = "button";
    this.authTabLogin.addEventListener("click", () => this.setAuthMode("login"));
    this.authTabReg = el("button", "gt-tab", "Create GrowID");
    this.authTabReg.type = "button";
    this.authTabReg.addEventListener("click", () => this.setAuthMode("register"));
    authTabs.append(this.authTabLogin, this.authTabReg);

    const gWrap = el("div");
    gWrap.append(el("label", "gt-field-label", "GrowID"));
    this.authGrowId = el("input", "gt-input gt-input-light");
    this.authGrowId.type = "text";
    this.authGrowId.autocomplete = "username";
    this.authGrowId.placeholder = "3–18 letters or numbers";
    this.authGrowId.maxLength = 18;
    this.authGrowId.value = this.settings.rememberedGrowId;
    gWrap.append(this.authGrowId);

    const pWrap = el("div");
    pWrap.append(el("label", "gt-field-label", "Password"));
    this.authPass = el("input", "gt-input gt-input-light");
    this.authPass.type = "password";
    this.authPass.autocomplete = "current-password";
    this.authPass.placeholder = "At least 6 characters";
    pWrap.append(this.authPass);

    this.authConfirmWrap = el("div", "hidden");
    this.authConfirmWrap.append(el("label", "gt-field-label", "Confirm Password"));
    this.authConfirm = el("input", "gt-input gt-input-light");
    this.authConfirm.type = "password";
    this.authConfirm.autocomplete = "new-password";
    this.authConfirm.placeholder = "Re-enter password";
    this.authConfirmWrap.append(this.authConfirm);

    this.authErr = el("div", "gt-form-error hidden");
    authBody.append(authTabs, gWrap, pWrap, this.authConfirmWrap, this.authErr);

    const authFtr = el("div", "gt-box-footer");
    const authCancel = el("button", "gt-btn gt-btn-dark", "Cancel");
    authCancel.type = "button";
    authCancel.addEventListener("click", () => this.authModalEl.classList.add("hidden"));
    this.authSubmitBtn = el("button", "gt-btn gt-btn-green", "Connect!");
    this.authSubmitBtn.type = "submit";
    authFtr.append(authCancel, this.authSubmitBtn);

    authBox.append(authHdr, authBody, authFtr);
    authBox.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.handleAuthSubmit();
    });
    this.authModalEl.append(authBox);
    this.authModalEl.addEventListener("click", (e) => {
      if (e.target === this.authModalEl) this.authModalEl.classList.add("hidden");
    });

    // 4. WORLD SELECT SCREEN (over live parallax)
    this.worldSelectEl = el("div", "gt-world-select hidden");
    const wsBox = el("div", "gt-box gt-ws-card");
    const wsHdr = el("div", "gt-box-header");
    const wsTitle = el("h3", "gt-box-title");
    wsTitle.innerHTML = `<img src="/branding/sidebar-hud/scrollbank.png" alt=""/><span>World Select</span>`;
    const wsRight = el("div");
    wsRight.style.cssText = "display:flex;align-items:center;gap:8px;flex-wrap:wrap;";
    this.wsUserLabel = el("span", "gt-shadow-sm", "");
    this.wsUserLabel.style.cssText = "font-size:13px;color:#fce6ba;";
    const wsHomeBtn = el("button", "gt-btn gt-btn-sm", "Home");
    wsHomeBtn.type = "button";
    wsHomeBtn.addEventListener("click", () => this.actions.onGoHome());
    const wsBackBtn = el("button", "gt-btn gt-btn-yellow gt-btn-sm", "Title");
    wsBackBtn.type = "button";
    wsBackBtn.addEventListener("click", () => this.showStartScreen());
    const wsOutBtn = el("button", "gt-btn gt-btn-red gt-btn-sm", "Logout");
    wsOutBtn.type = "button";
    wsOutBtn.addEventListener("click", () => void this.actions.onLogout());
    wsRight.append(this.wsUserLabel, wsHomeBtn, wsBackBtn, wsOutBtn);
    wsHdr.append(wsTitle, wsRight);

    const wsBody = el("div", "gt-box-body");
    const wsForm = el("form", "gt-ws-entry-row");
    this.wsInput = el("input", "gt-input gt-input-light");
    this.wsInput.placeholder = "ENTER WORLD NAME (E.G. START)";
    this.wsInput.maxLength = 24;
    const wsGoBtn = el("button", "gt-btn gt-btn-green", "Enter World!");
    wsGoBtn.type = "submit";
    wsForm.append(this.wsInput, wsGoBtn);
    wsForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const target = this.wsInput.value.trim().toUpperCase().replace(/[^A-Z0-9_]/g, "") || "START";
      this.wsInput.value = target;
      this.actions.onJoinWorld(target);
    });

    this.wsChipsWrap = el("div");
    this.wsChipsWrap.style.cssText = "display:flex;flex-direction:column;gap:10px;";
    wsBody.append(el("div", "gt-ws-section-title", "Where would you like to go?"), wsForm, this.wsChipsWrap);
    wsBox.append(wsHdr, wsBody);
    this.worldSelectEl.append(wsBox);

    // 5. IN-WORLD MODERN SIDEBAR HUD (WorldUI.rml + EventPanel.rml + RightMenuPanel.rml)
    this.worldHudEl = el("div", "gt-world-hud hidden");

    // Top-left #gems_panel
    const topPanel = el("div");
    topPanel.id = "top_panel";
    const gemsPanel = el("div");
    gemsPanel.id = "gems_panel";
    const avatarBtn = el("button", "gt-avatar-box");
    avatarBtn.type = "button";
    avatarBtn.title = "View Profile / Wrench Self";
    this.hudAvatarImg = el("img", "pixelated");
    this.hudAvatarImg.alt = "Avatar";
    avatarBtn.append(this.hudAvatarImg);
    avatarBtn.addEventListener("click", () => this.actions.onOpenSelfProfile());

    const gemsRight = el("div", "gt-gems-right");
    this.hudNameEl = el("div", "gt-player-name-row", "Player");
    this.hudNameEl.addEventListener("click", () => this.actions.onOpenSelfProfile());
    const gemsBarWrap = el("div", "gt-gems-bar-wrap");
    const gemsBar = el("div", "gt-gems-bar");
    gemsBar.title = "Open Growtopia Store";
    gemsBar.innerHTML = `<img src="/branding/sidebar-hud/gem_icon.png" alt="Gems"/>`;
    this.hudGemsEl = el("span", "gt-gems-value", "0");
    gemsBar.append(this.hudGemsEl);
    gemsBar.addEventListener("click", () => this.actions.onOpenStore());

    const plusBtn = el("button", "gt-gems-plus");
    plusBtn.type = "button";
    plusBtn.title = "Open Store";
    plusBtn.innerHTML = `<img src="/branding/sidebar-hud/plus_button.png" alt="+"/>`;
    plusBtn.addEventListener("click", () => this.actions.onOpenStore());
    gemsBarWrap.append(gemsBar, plusBtn);
    gemsRight.append(this.hudNameEl, gemsBarWrap);
    gemsPanel.append(avatarBtn, gemsRight);

    const miniStrip = el("div", "gt-world-mini-strip");
    this.hudWorldMiniName = el("span", "gt-world-mini-name", "START");
    this.hudWorldMiniName.title = "Click to change world";
    this.hudWorldMiniName.addEventListener("click", () => this.actions.onLeaveWorld());
    this.hudWorldMiniInfo = el("span", "", "1 player");
    miniStrip.append(this.hudWorldMiniName, el("span", "gt-world-mini-sep", "•"), this.hudWorldMiniInfo);
    topPanel.append(gemsPanel, miniStrip);

    // Left collapsible #left_panel (authentic sidebar-hud icons!)
    const leftPanel = el("div");
    leftPanel.id = "left_panel";
    const mkSideBtn = (src: string, label: string, title: string, onClick: () => void): { btn: HTMLButtonElement; img: HTMLImageElement } => {
      const b = el("button", "gt-event-btn");
      b.type = "button";
      b.title = title;
      const img = el("img", "gt-ev-icon");
      img.src = src;
      img.alt = label;
      b.append(img, el("span", "gt-event-label", label));
      b.addEventListener("click", onClick);
      return { btn: b, img };
    };

    const jim = mkSideBtn("/branding/sidebar-hud/crazy_jim_closed.png", "Quests", "Crazy Jim's Quests & Daily Bonus", () => {
      this.ftueOpen = !this.ftueOpen;
      this.ftuePopEl.classList.toggle("hidden", !this.ftueOpen);
      this.hudJimImg.src = this.ftueOpen
        ? "/branding/sidebar-hud/crazy_jim_opened.png"
        : "/branding/sidebar-hud/crazy_jim_closed.png";
    });
    this.hudJimImg = jim.img;
    const storeSide = mkSideBtn("/branding/sidebar-hud/salesman.png", "Store", "Open Growtopia Store", () => this.actions.onOpenStore());
    const worldsSide = mkSideBtn("/branding/sidebar-hud/scrollbank.png", "Worlds", "Exit to World Select", () => this.actions.onLeaveWorld());
    const mail = mkSideBtn("/branding/sidebar-hud/mailbox_unread.png", "Mail", "Inbox & Notifications", () => this.openMailboxModal());
    this.hudMailImg = mail.img;
    this.hudMailDot = el("span", "gt-event-badge", "1");
    mail.btn.append(this.hudMailDot);
    const finder = mkSideBtn("/branding/modern-ui/auction_block.png", "Items", "Item Finder (16,580+ items)", () => this.openItemFinderModal());

    this.hudRecBtn = el("button", "gt-event-btn is-rec hidden");
    this.hudRecBtn.type = "button";
    this.hudRecBtn.title = "Click to stop recording";
    this.hudRecLabel = el("span", "gt-shadow-sm", "REC\n00:00");
    this.hudRecLabel.style.cssText = "font-size:10px;line-height:1.15;color:#fff;white-space:pre;text-align:center;";
    this.hudRecBtn.append(this.hudRecLabel);
    this.hudRecBtn.addEventListener("click", () => this.toggleRecording());

    leftPanel.append(this.hudRecBtn, jim.btn, storeSide.btn, worldsSide.btn, mail.btn, finder.btn);

    // Crazy Jim slide-out quest card
    this.ftuePopEl = el("div", "gt-ftue-pop hidden");
    this.ftuePopEl.innerHTML = `
      <h5>Crazy Jim's Guide</h5>
      <p>Claim your daily gems, set a home world, or check all available server commands right here!</p>
    `;
    const ftueBtns = el("div");
    ftueBtns.style.cssText = "display:flex;flex-wrap:wrap;gap:5px;";
    const mkQ = (lbl: string, cls: string, cmd: string) => {
      const b = el("button", `gt-btn gt-btn-sm ${cls}`, lbl);
      b.type = "button";
      b.addEventListener("click", () => {
        this.actions.onSendChat(cmd);
        this.ftueOpen = false;
        this.ftuePopEl.classList.add("hidden");
        this.hudJimImg.src = "/branding/sidebar-hud/crazy_jim_closed.png";
      });
      return b;
    };
    ftueBtns.append(
      mkQ("Daily Bonus", "gt-btn-green", "/daily"),
      mkQ("Set Home", "gt-btn-yellow", "/sethome"),
      mkQ("Commands", "", "/help"),
      mkQ("Online", "gt-btn-dark", "/online"),
    );
    this.ftuePopEl.append(ftueBtns);

    // Top-right #right_panel (exact official .rttex buttons!)
    const rightPanel = el("div");
    rightPanel.id = "right_panel";
    const mkRttexBtn = (fallback: string, title: string, onClick: () => void): { btn: HTMLButtonElement; img: HTMLImageElement } => {
      const btn = el("button", "gt-rttex-btn");
      btn.type = "button";
      btn.title = title;
      const img = el("img");
      img.alt = fallback;
      const fb = el("span", "gt-rttex-fallback", fallback);
      btn.append(img, fb);
      btn.addEventListener("click", onClick);
      return { btn, img };
    };

    const photo = mkRttexBtn("CAM", "Photo Mode (F2)", () => this.togglePhotoMode());
    this.photoBtnImg = photo.img;
    const rightCol = el("div", "gt-right-col");
    const menu = mkRttexBtn("MENU", "Pause Menu (Esc)", () => this.openPauseModal());
    this.menuBtnImg = menu.img;
    const chat = mkRttexBtn("CHAT", "Toggle Chat (Enter / T)", () => this.toggleChat(true));
    this.chatBtnImg = chat.img;
    this.chatUnreadBadge = el("span", "gt-unread-badge hidden", "0");
    chat.btn.append(this.chatUnreadBadge);
    const friend = mkRttexBtn("SOCIAL", "Players in World", () => this.openPlayersModal());
    this.friendBtnImg = friend.img;
    const shop = mkRttexBtn("SHOP", "Growtopia Store", () => this.actions.onOpenStore());
    this.shopBtnImg = shop.img;
    rightCol.append(menu.btn, chat.btn, friend.btn, shop.btn);
    rightPanel.append(photo.btn, rightCol);

    // Photo mode bottom shutter bar
    this.photoBarEl = el("div", "gt-photo-bar hidden");
    const shotBtn = el("button", "gt-btn gt-btn-green", "📸 Screenshot");
    shotBtn.type = "button";
    shotBtn.addEventListener("click", () => void this.takeScreenshot());
    this.photoRecBtn = el("button", "gt-btn gt-btn-red", "⏺ Record Video");
    this.photoRecBtn.type = "button";
    this.photoRecBtn.addEventListener("click", () => this.toggleRecording());
    const exitPhotoBtn = el("button", "gt-btn gt-btn-dark", "Exit Photo Mode");
    exitPhotoBtn.type = "button";
    exitPhotoBtn.addEventListener("click", () => this.togglePhotoMode(false));
    this.photoBarEl.append(shotBtn, this.photoRecBtn, exitPhotoBtn);

    // 6. AUTHENTIC TOP-CENTER CONSOLE (Console.rml + NativeChatHeads + NativeAutofill)
    this.consoleWrap = el("div", "gt-console-wrap");
    const consoleBox = el("div", "gt-console-box");
    this.consoleTabsBar = el("div", "gt-console-tabs hidden");
    const filterDefs: Array<{ id: ChatFilterTab; label: string }> = [
      { id: "all", label: "All" },
      { id: "world", label: "World" },
      { id: "private", label: "Private" },
      { id: "system", label: "System" },
      { id: "custom", label: "Custom" },
    ];
    for (const f of filterDefs) {
      const b = el("button", `gt-cfilter-btn${this.settings.chatFilter === f.id ? " active" : ""}`, f.label);
      b.type = "button";
      b.dataset.tab = f.id;
      b.addEventListener("click", () => {
        this.settings.chatFilter = f.id;
        this.persistSettings();
        this.syncConsoleTabs();
        this.renderChat();
      });
      this.consoleTabsBar.append(b);
    }
    this.consoleTabsBar.append(el("span", "gt-console-tab-spacer"));

    const dirBtn = el("button", "gt-cctrl-btn", this.settings.chatTopToBottom ? "↑" : "↓");
    dirBtn.type = "button";
    dirBtn.title = "Flip message direction";
    dirBtn.addEventListener("click", () => {
      this.settings.chatTopToBottom = !this.settings.chatTopToBottom;
      dirBtn.textContent = this.settings.chatTopToBottom ? "↑" : "↓";
      this.persistSettings();
      this.renderChat();
    });

    const dockBtn = el("button", `gt-cctrl-btn${this.settings.chatDocked ? " active" : ""}`, "📌");
    dockBtn.type = "button";
    dockBtn.title = "Keep console open after sending";
    dockBtn.addEventListener("click", () => {
      this.settings.chatDocked = !this.settings.chatDocked;
      dockBtn.classList.toggle("active", this.settings.chatDocked);
      this.persistSettings();
    });

    const minBtn = el("button", "gt-cctrl-btn", "✕");
    minBtn.type = "button";
    minBtn.title = "Collapse console";
    minBtn.addEventListener("click", () => this.setChatExpanded(false));
    this.consoleTabsBar.append(dirBtn, dockBtn, minBtn);

    this.consoleCustomPop = el("div", "gt-console-custom-pop hidden");
    const customKeys: Array<{ key: keyof ClientSettings["chatCustom"]; label: string }> = [
      { key: "global", label: "Global / SB" },
      { key: "world", label: "World" },
      { key: "private", label: "Private" },
      { key: "system", label: "System" },
    ];
    for (const ck of customKeys) {
      const lbl = el("label");
      const cb = el("input");
      cb.type = "checkbox";
      cb.checked = this.settings.chatCustom[ck.key];
      cb.addEventListener("change", () => {
        this.settings.chatCustom[ck.key] = cb.checked;
        this.persistSettings();
        this.renderChat();
      });
      lbl.append(cb, document.createTextNode(ck.label));
      this.consoleCustomPop.append(lbl);
    }

    this.consoleLogEl = el("div", "gt-console-log gt-scroll");
    this.consoleLogEl.addEventListener("click", () => {
      if (!this.chatExpanded) this.setChatExpanded(true, false);
    });

    this.consolePreviewEl = el("div", "gt-chat-preview hidden");

    this.consoleInputRow = el("form", "gt-console-input-row hidden");
    const emoteToggleBtn = el("button", "gt-btn gt-btn-dark gt-btn-sm", "☺");
    emoteToggleBtn.type = "button";
    emoteToggleBtn.title = "Emotes";
    emoteToggleBtn.addEventListener("click", () => {
      this.emotesOpen = !this.emotesOpen;
      this.emoteStripEl.classList.toggle("hidden", !this.emotesOpen);
    });

    this.chatInput = el("input");
    this.chatInput.type = "text";
    this.chatInput.maxLength = 140;
    this.chatInput.placeholder = "Say something or type /command (Tab = autofill)...";
    this.chatInput.addEventListener("input", () => this.onChatInputChanged());
    this.chatInput.addEventListener("keydown", (e) => this.onChatKeyDown(e));

    const sendBtn = el("button", "gt-btn gt-btn-green gt-btn-sm", "Send");
    sendBtn.type = "submit";
    this.consoleInputRow.append(emoteToggleBtn, this.chatInput, sendBtn);
    this.consoleInputRow.addEventListener("submit", (e) => {
      e.preventDefault();
      this.submitChat();
    });

    this.emoteStripEl = el("div", "gt-emote-strip hidden");
    for (const em of EMOTE_LIST) {
      const chip = el("button", "gt-emote-chip", `${em.icon} /${em.name}`);
      chip.type = "button";
      chip.addEventListener("click", () => {
        this.actions.onSendChat(`/${em.name}`);
        this.emotesOpen = false;
        this.emoteStripEl.classList.add("hidden");
        if (!this.settings.chatDocked) this.setChatExpanded(false);
      });
      this.emoteStripEl.append(chip);
    }

    consoleBox.append(
      this.consoleTabsBar,
      this.consoleCustomPop,
      this.consoleLogEl,
      this.consolePreviewEl,
      this.consoleInputRow,
      this.emoteStripEl,
    );

    this.autofillEl = el("div", "gt-autofill-menu hidden");

    this.consoleHandleBtn = el("button", "gt-console-handle", "▼ Console");
    this.consoleHandleBtn.type = "button";
    this.consoleHandleBtn.addEventListener("click", () => {
      if (this.chatExpanded) {
        this.setChatExpanded(false);
      } else if (this.chatMinimized) {
        this.chatMinimized = false;
        this.syncConsoleState();
      } else {
        this.setChatExpanded(true, true);
      }
    });
    this.consoleHandleBtn.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      this.chatExpanded = false;
      this.chatMinimized = !this.chatMinimized;
      this.syncConsoleState();
    });

    this.consoleWrap.append(consoleBox, this.autofillEl, this.consoleHandleBtn);

    // 7. BOTTOM INVENTORY DRAWER + MINECRAFT HEALTH BAR
    this.invDockEl = el("div", "gt-inv-dock");
    this.heartsBarEl = el("div", "gt-hearts-bar");
    this.renderHearts();

    this.invHandleBtn = el("button", "gt-inv-handle", "▲ Backpack (0/16)");
    this.invHandleBtn.type = "button";
    this.invHandleBtn.addEventListener("click", () => this.toggleInventory());

    const invPanel = el("div", "gt-inv-panel");
    this.invToolbarEl = el("div", "gt-inv-toolbar hidden");
    const catDefs: Array<{ id: InvCategory; label: string }> = [
      { id: "all", label: "All" },
      { id: "blocks", label: "Blocks" },
      { id: "seeds", label: "Seeds" },
      { id: "clothes", label: "Clothes" },
      { id: "tools", label: "Tools" },
    ];
    for (const c of catDefs) {
      const b = el("button", `gt-inv-cat${c.id === "all" ? " active" : ""}`, c.label);
      b.type = "button";
      b.dataset.cat = c.id;
      b.addEventListener("click", () => {
        this.invCat = c.id;
        for (const child of this.invToolbarEl.querySelectorAll<HTMLButtonElement>(".gt-inv-cat")) {
          child.classList.toggle("active", child.dataset.cat === c.id);
        }
        this.renderInventory();
      });
      this.invToolbarEl.append(b);
    }
    this.invSearchInput = el("input", "gt-inv-search");
    this.invSearchInput.type = "text";
    this.invSearchInput.placeholder = "Filter items...";
    this.invSearchInput.addEventListener("input", () => {
      this.invSearch = this.invSearchInput.value.trim().toLowerCase();
      this.renderInventory();
    });
    this.invCapEl = el("span", "gt-inv-cap", "0/16");
    this.invToolbarEl.append(this.invSearchInput, this.invCapEl);

    this.invGridEl = el("div", "gt-inv-grid gt-scroll");
    this.invActionsEl = el("div", "gt-inv-actions hidden");
    this.invSelNameEl = el("span", "gt-inv-sel-name", "Fist");
    this.invActionBtnsEl = el("div", "gt-inv-action-btns");
    this.invActionsEl.append(this.invSelNameEl, this.invActionBtnsEl);
    invPanel.append(this.invToolbarEl, this.invGridEl, this.invActionsEl);
    this.invDockEl.append(this.heartsBarEl, this.invHandleBtn, invPanel);

    // 8. MOBILE TOUCH CONTROLS (decoded official .rttex buttons!)
    this.touchLayerEl = el("div", "gt-touch-layer hidden");
    const tLeft = el("div", "gt-touch-left");
    const tRight = el("div", "gt-touch-right");

    const mkTouch = (cls: string, fallback: string, onChange: (down: boolean) => void) => {
      const b = el("button", `gt-tbtn ${cls}`);
      b.type = "button";
      const img = el("img", "hidden");
      img.alt = fallback;
      const span = el("span", "", fallback);
      b.append(img, span);
      const set = (down: boolean) => {
        b.classList.toggle("active", down);
        onChange(down);
      };
      b.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        b.setPointerCapture(e.pointerId);
        set(true);
      });
      b.addEventListener("pointerup", () => set(false));
      b.addEventListener("pointercancel", () => set(false));
      return { btn: b, img, span };
    };

    const btnL = mkTouch("", "◀", (d) => { this.actions.touchInput.left = d; });
    const btnR = mkTouch("", "▶", (d) => { this.actions.touchInput.right = d; });
    const btnH = mkTouch("gt-tbtn-hit", "👊", (d) => { this.actions.touchInput.punchHeld = d; });
    const btnJ = mkTouch("gt-tbtn-jump", "▲", (d) => {
      this.actions.touchInput.jumpHeld = d;
      if (d) this.actions.touchInput.jumpPressed = true;
    });
    this.touchLeftImg = btnL.img;
    this.touchRightImg = btnR.img;
    this.touchHitImg = btnH.img;
    tLeft.append(btnL.btn, btnR.btn);
    tRight.append(btnH.btn, btnJ.btn);
    this.touchLayerEl.append(tLeft, tRight);

    this.worldHudEl.append(
      topPanel,
      leftPanel,
      this.ftuePopEl,
      rightPanel,
      this.photoBarEl,
      this.consoleWrap,
      this.invDockEl,
      this.touchLayerEl,
    );

    // 9. MODAL / DIALOG / STORE HOSTS + ROTATE OVERLAY + TOAST + RECONNECT
    this.modalHostEl = el("div");
    this.dialogHostEl = el("div");
    this.storeHostEl = el("div");
    this.reconnectBannerEl = el("div", "gt-reconnect-banner hidden", "Reconnecting to GrowServer...");
    this.toastEl = el("div", "gt-toast hidden");

    this.rotateOverlayEl = el("div", "gt-overlay hidden");
    this.rotateOverlayEl.style.zIndex = "95";
    const rBox = el("div", "gt-box");
    rBox.style.cssText = "width:min(90vw, 360px);text-align:center;";
    const rBody = el("div", "gt-box-body");
    rBody.style.alignItems = "center";
    rBody.innerHTML = `
      <div class="gt-phone-anim" style="margin:6px 0;">
        <svg viewBox="0 0 64 100" width="52" height="80" fill="none" stroke="#bee8f1" stroke-width="5">
          <rect x="6" y="4" width="52" height="92" rx="10" fill="rgba(20,62,88,0.6)"/>
          <circle cx="32" cy="84" r="3" fill="#bee8f1"/>
          <line x1="22" y1="14" x2="42" y2="14" stroke-linecap="round"/>
        </svg>
      </div>
      <h3 style="margin:0;font-size:19px;text-shadow:2px 2px 0 #000;">Rotate to Landscape</h3>
      <p style="margin:0;font-size:13px;color:#fce6ba;line-height:1.4;">For the best Growtopia mobile experience, rotate your phone sideways and use fullscreen.</p>
    `;
    const rBtns = el("div");
    rBtns.style.cssText = "display:flex;flex-direction:column;gap:8px;width:100%;margin-top:6px;";
    const rFsBtn = el("button", "gt-btn gt-btn-green", "Enter Fullscreen");
    rFsBtn.type = "button";
    rFsBtn.addEventListener("click", () => {
      tryEnterFullscreen();
      this.checkRotateOverlay();
    });
    const rSkipBtn = el("button", "gt-btn gt-btn-dark gt-btn-sm", "Continue in Portrait");
    rSkipBtn.type = "button";
    rSkipBtn.addEventListener("click", () => {
      this.rotateDismissed = true;
      this.rotateOverlayEl.classList.add("hidden");
    });
    rBtns.append(rFsBtn, rSkipBtn);
    rBody.append(rBtns);
    rBox.append(rBody);
    this.rotateOverlayEl.append(rBox);

    this.root.append(
      this.startScreenEl,
      this.worldSelectEl,
      this.worldHudEl,
      this.authModalEl,
      this.storeHostEl,
      this.dialogHostEl,
      this.modalHostEl,
      this.reconnectBannerEl,
      this.toastEl,
      this.rotateOverlayEl,
      this.loaderEl,
    );

    this.applySettingsToDom();
    this.syncMailBadge();
    window.addEventListener("resize", () => {
      this.syncTouchVisibility();
      this.checkRotateOverlay();
    });
    window.addEventListener("orientationchange", () => {
      window.setTimeout(() => {
        this.syncTouchVisibility();
        this.checkRotateOverlay();
      }, 150);
    });
  }

  // ---------------------------------------------------------------------------
  // Wiring & Asset Binding
  // ---------------------------------------------------------------------------

  public attachRuntime(assets: AssetProvider, items: ItemDatabase, renderer: WorldRenderer): void {
    this.assets = assets;
    this.items = items;
    this.renderer = renderer;

    // Decode official Growtopia .rttex title & RightMenuPanel & touch button sprites cleanly
    const wireLogo = (img: HTMLImageElement, fb: HTMLElement) => {
      bindRttexImg(assets, img, "interface/large/game_title.rttex", () => {
        img.classList.remove("hidden");
        fb.classList.add("hidden");
      });
    };
    wireLogo(this.loaderLogoImg, this.loaderFallbackTitle);
    wireLogo(this.startLogoImg, this.startLogoFallback);

    bindRttexImg(assets, this.photoBtnImg, "interface/large/PhotomodeOff.rttex");
    bindRttexImg(assets, this.menuBtnImg, "interface/large/menu_button.rttex");
    bindRttexImg(assets, this.chatBtnImg, "interface/large/chat_button.rttex");
    bindRttexImg(assets, this.friendBtnImg, "interface/large/friend_button.rttex");
    bindRttexImg(assets, this.shopBtnImg, "interface/large/shop_button.rttex");

    const wireTouchSprite = (img: HTMLImageElement, path: string) => {
      bindRttexImg(assets, img, path, () => {
        img.classList.remove("hidden");
        const next = img.nextElementSibling;
        if (next instanceof HTMLElement) next.classList.add("hidden");
      });
    };
    wireTouchSprite(this.touchLeftImg, "interface/large/gui_left_arrow_btn.rttex");
    wireTouchSprite(this.touchRightImg, "interface/large/gui_right_arrow_btn.rttex");
    wireTouchSprite(this.touchHitImg, "interface/large/btn_hit.rttex");

    // Preload player head sheets so first avatar portrait renders instantly with real .rttex
    void assets
      .prefetch(["game/player_body_only.rttex", "game/player_head.rttex", "game/player_eyes.rttex"])
      .then(() => {
        clearPortraitCache();
        this.refreshLocalPortrait();
        if (this.chatMessages.length > 0) this.renderChat();
      });
  }

  public setMeta(meta: ServerMeta): void {
    this.meta = meta;
    this.loaderHeaderText.textContent = meta.serverName || "GrowServer";
    this.startOnlineEl.innerHTML = `<span class="gt-dot-online"></span><span>${meta.onlinePlayers} Online</span>`;
    this.startMetaEl.textContent = `${meta.serverName} · v5.62 · Protocol ${meta.protocol} · ${meta.items.count.toLocaleString()} items`;
    this.loaderMiniEl.innerHTML = `${meta.serverName} Web Client (v5.62)<br/><small>${meta.items.count.toLocaleString()} real items · ENet &amp; WebSocket cross-play</small>`;
  }

  public setLoading(text: string, percent?: number): void {
    this.loaderEl.classList.remove("hidden", "fade-out");
    this.loaderTextEl.textContent = text;
    const circumference = 138.23;
    if (percent !== undefined && Number.isFinite(percent)) {
      const p = Math.max(0, Math.min(100, Math.round(percent)));
      this.loaderRingWrap.classList.remove("is-spinning");
      this.loaderRingFill.style.strokeDashoffset = `${circumference * (1 - p / 100)}`;
      this.loaderRingPct.textContent = `${p}%`;
    } else {
      this.loaderRingWrap.classList.add("is-spinning");
      this.loaderRingFill.style.strokeDashoffset = "103.67";
      this.loaderRingPct.textContent = "";
    }
  }

  public hideLoader(): void {
    this.loaderEl.classList.add("fade-out");
    window.setTimeout(() => this.loaderEl.classList.add("hidden"), 240);
    this.checkRotateOverlay();
  }

  public setSession(session: AuthSession | null): void {
    this.session = session;
    if (session) {
      this.settings.rememberedGrowId = session.player.name;
      this.persistSettings();
      this.authGrowId.value = session.player.name;
      this.startLoginBadge.classList.remove("hidden");
      this.startLoginName.textContent = stripGrowtopiaColors(session.player.displayName || session.player.name);
      this.startRegisterBtn.classList.add("hidden");
      this.wsUserLabel.textContent = `GrowID: ${stripGrowtopiaColors(session.player.displayName || session.player.name)}`;
      this.authModalEl.classList.add("hidden");
    } else {
      this.startLoginBadge.classList.add("hidden");
      this.startRegisterBtn.classList.remove("hidden");
      this.wsUserLabel.textContent = "";
    }
  }

  public showStartScreen(): void {
    this.startScreenEl.classList.remove("hidden");
    this.worldSelectEl.classList.add("hidden");
    this.worldHudEl.classList.add("hidden");
    this.closeAllModals();
  }

  public showWorldSelect(): void {
    this.startScreenEl.classList.add("hidden");
    this.worldSelectEl.classList.remove("hidden");
    this.worldHudEl.classList.add("hidden");
    this.closeAllModals();
    this.renderWorldMenu();
    window.setTimeout(() => this.wsInput.focus(), 40);
  }

  public setWorld(world: WorldState | null): void {
    this.world = world;
    if (world) {
      this.startScreenEl.classList.add("hidden");
      this.worldSelectEl.classList.add("hidden");
      this.worldHudEl.classList.remove("hidden");
      this.hudWorldMiniName.textContent = world.name;
      this.updateWorldMiniInfo();
      this.refreshLocalPortrait();
      this.syncTouchVisibility();
    } else if (this.session) {
      this.showWorldSelect();
    } else {
      this.showStartScreen();
    }
  }

  public setConnectionStatus(status: ConnectionStatus, detail?: string): void {
    if (status === "reconnecting") {
      this.reconnectBannerEl.textContent = detail ? `Reconnecting… (${detail})` : "Reconnecting to GrowServer…";
      this.reconnectBannerEl.classList.remove("hidden");
    } else if (status === "disconnected" && detail) {
      this.reconnectBannerEl.textContent = detail;
      this.reconnectBannerEl.classList.remove("hidden");
    } else {
      this.reconnectBannerEl.classList.add("hidden");
    }
  }

  public setRtt(rttMs: number): void {
    this.rttMs = Math.round(rttMs);
    this.updateWorldMiniInfo();
  }

  public setFps(fps: number): void {
    this.fps = fps;
    this.updateWorldMiniInfo();
  }

  public setPlayerCount(count: number): void {
    this.playerCount = count;
    this.updateWorldMiniInfo();
  }

  public setGems(gems: number): void {
    this.gems = gems;
    this.hudGemsEl.textContent = gems.toLocaleString();
  }

  public setHealth(hearts: number, maxHearts: number): void {
    this.hearts = hearts;
    this.maxHearts = maxHearts;
    this.renderHearts();
  }

  public setWorldMenu(entries: WorldMenuEntry[]): void {
    this.worldMenu = entries;
    if (!this.worldSelectEl.classList.contains("hidden")) {
      this.renderWorldMenu();
    }
  }

  public setLocalAvatar(avatar: AvatarEntity | null): void {
    if (!avatar) return;
    renderColoredTextInto(this.hudNameEl, avatar.name || avatar.rawName, "#ffffff");
    this.refreshLocalPortrait();
  }

  public refreshLocalPortrait(): void {
    if (!this.assets || !this.items) return;
    const av = this.actions.getLocalAvatar();
    const skin = av?.skinColor ?? this.session?.player.skinColor ?? 0x8295c3ff;
    const clothes = av?.clothes ?? {
      hair: 0, shirt: 0, pants: 0, feet: 0, face: 0, hand: 0, back: 0, mask: 0, necklace: 0, ances: 0,
    };
    const url = renderAvatarPortraitUrl(this.assets, this.items, skin, clothes, 64);
    if (url) this.hudAvatarImg.src = url;
    if (av) renderColoredTextInto(this.hudNameEl, av.name || av.rawName, "#ffffff");
  }

  public setInventory(entries: InventoryEntry[], maxSlots: number, selectedItem: number): void {
    this.inventory = entries;
    this.maxSlots = maxSlots;
    this.selectedItem = selectedItem;
    this.invCapEl.textContent = `${entries.length}/${maxSlots}`;
    this.invHandleBtn.textContent = this.invOpen
      ? `▼ Hotbar (${entries.length}/${maxSlots})`
      : `▲ Backpack (${entries.length}/${maxSlots})`;
    this.renderInventory();
  }

  public setChat(messages: readonly ChatMessage[]): void {
    this.chatMessages = messages;
    const latest = messages[messages.length - 1];
    if (latest) {
      if (!this.chatExpanded && latest.id > this.lastSeenChatId) {
        this.unreadChat = Math.min(99, this.unreadChat + 1);
      } else if (this.chatExpanded) {
        this.lastSeenChatId = latest.id;
        this.unreadChat = 0;
      }
      // Capture broadcasts / private messages into mailbox alert log!
      if (latest.id > this.lastMailMsgId && (latest.channel === "global" || latest.channel === "private")) {
        this.lastMailMsgId = latest.id;
        this.mailList.unshift({
          id: this.mailSeq++,
          time: latest.timestamp,
          title: latest.channel === "global" ? "Super-Broadcast" : "Private Message",
          body: stripGrowtopiaColors(latest.text),
          read: false,
        });
        if (this.mailList.length > 40) this.mailList.pop();
        this.syncMailBadge();
      }
    }
    this.syncUnreadBadge();
    this.renderChat();
  }

  public setDialog(dialog: ParsedDialog | null): void {
    this.dialogHostEl.innerHTML = "";
    if (!dialog) return;
    this.renderDialogModal(dialog);
  }

  public setStore(store: ParsedStorePage | null): void {
    this.activeStore = store;
    this.storeHostEl.innerHTML = "";
    if (!store) return;
    this.storeSelectedId = store.selectedId || store.products[0]?.id || "";
    this.renderStoreModal(store);
  }

  public showToast(growtopiaText: string, durationMs = 2800): void {
    renderColoredTextInto(this.toastEl, growtopiaText, "#fce6ba");
    this.toastEl.classList.remove("hidden");
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.add("hidden");
      this.toastTimer = null;
    }, durationMs);
  }

  public showAuthError(reason: string): void {
    this.authErr.textContent = reason;
    this.authErr.classList.remove("hidden");
  }

  public isInputFocused(): boolean {
    const a = document.activeElement;
    return a instanceof HTMLInputElement || a instanceof HTMLTextAreaElement;
  }

  public hasOpenOverlay(): boolean {
    return (
      !this.authModalEl.classList.contains("hidden") ||
      this.modalHostEl.childElementCount > 0 ||
      this.dialogHostEl.childElementCount > 0 ||
      this.storeHostEl.childElementCount > 0
    );
  }

  public handleEscapeKey(): void {
    if (!this.authModalEl.classList.contains("hidden")) {
      this.authModalEl.classList.add("hidden");
      return;
    }
    if (this.dialogHostEl.childElementCount > 0) {
      this.dialogHostEl.innerHTML = "";
      this.actions.onDialogDismiss();
      return;
    }
    if (this.storeHostEl.childElementCount > 0) {
      this.storeHostEl.innerHTML = "";
      this.actions.onCloseStore();
      return;
    }
    if (this.modalHostEl.childElementCount > 0) {
      this.modalHostEl.innerHTML = "";
      return;
    }
    if (this.chatExpanded) {
      this.setChatExpanded(false);
      return;
    }
    if (this.photoMode) {
      this.togglePhotoMode(false);
      return;
    }
    if (this.world) {
      this.openPauseModal();
    }
  }

  public focusChat(prefill?: string): void {
    if (!this.world) return;
    this.setChatExpanded(true, true);
    if (prefill !== undefined) {
      this.chatInput.value = prefill;
      this.onChatInputChanged();
    }
  }

  public toggleChat(focus = false): void {
    this.setChatExpanded(!this.chatExpanded, focus);
  }

  public toggleInventory(): void {
    this.invOpen = !this.invOpen;
    this.invDockEl.classList.toggle("is-open", this.invOpen);
    this.invToolbarEl.classList.toggle("hidden", !this.invOpen);
    this.invActionsEl.classList.toggle("hidden", !this.invOpen);
    this.invHandleBtn.textContent = this.invOpen
      ? `▼ Hotbar (${this.inventory.length}/${this.maxSlots})`
      : `▲ Backpack (${this.inventory.length}/${this.maxSlots})`;
    this.renderInventory();
  }

  public togglePhotoMode(force?: boolean): void {
    this.photoMode = force !== undefined ? force : !this.photoMode;
    this.worldHudEl.classList.toggle("photo-mode", this.photoMode);
    this.photoBarEl.classList.toggle("hidden", !this.photoMode);
    if (this.assets) {
      bindRttexImg(
        this.assets,
        this.photoBtnImg,
        this.photoMode ? "interface/large/PhotomodeOn.rttex" : "interface/large/PhotomodeOff.rttex",
      );
    }
    if (this.photoMode) {
      this.ftueOpen = false;
      this.ftuePopEl.classList.add("hidden");
      this.setChatExpanded(false);
      this.showToast("`2Photo Mode ON `w— Tap 📸 to save PNG!", 1800);
    }
  }

  public toggleRecording(): void {
    if (this.recorder.isRecording()) {
      this.recorder.stop();
      this.showToast("`2Saved WebM recording!", 2200);
    } else {
      const ok = this.recorder.start(this.canvas, this.world?.name || "WORLD", this.actions.getAudioCaptureStream());
      if (ok) this.showToast("`4● Recording started `w(press F9 or tap badge to stop)", 2200);
      else this.showToast("`4Recording is not supported in this browser.", 2200);
    }
  }

  public async takeScreenshot(): Promise<void> {
    const ok = await captureCanvasScreenshot(this.canvas, this.world?.name || "WORLD");
    this.showToast(ok ? "`2Screenshot saved!" : "`4Could not capture screenshot.", 1800);
  }

  public selectHotbarSlot(zeroBasedIndex: number): void {
    const entry = this.inventory[zeroBasedIndex];
    if (entry) this.actions.onSelectItem(entry.itemId);
  }

  // ---------------------------------------------------------------------------
  // Internal Rendering Helpers
  // ---------------------------------------------------------------------------

  private closeAllModals(): void {
    this.modalHostEl.innerHTML = "";
    this.dialogHostEl.innerHTML = "";
    this.storeHostEl.innerHTML = "";
    this.authModalEl.classList.add("hidden");
    this.ftueOpen = false;
    this.ftuePopEl.classList.add("hidden");
    this.hudJimImg.src = "/branding/sidebar-hud/crazy_jim_closed.png";
  }

  private makeCloseButton(onClick: () => void): HTMLButtonElement {
    const btn = el("button", "gt-close-btn");
    btn.type = "button";
    btn.title = "Close";
    btn.innerHTML = `<img src="/branding/modern-ui/close_cross.png" alt="X"/>`;
    btn.addEventListener("click", onClick);
    return btn;
  }

  private openAuthModal(mode: "login" | "register"): void {
    this.setAuthMode(mode);
    this.authErr.classList.add("hidden");
    this.authModalEl.classList.remove("hidden");
    window.setTimeout(() => {
      if (this.authGrowId.value.trim()) this.authPass.focus();
      else this.authGrowId.focus();
    }, 30);
  }

  private setAuthMode(mode: "login" | "register"): void {
    this.authMode = mode;
    this.authTabLogin.classList.toggle("active", mode === "login");
    this.authTabReg.classList.toggle("active", mode === "register");
    this.authConfirmWrap.classList.toggle("hidden", mode === "login");
    this.authPass.autocomplete = mode === "login" ? "current-password" : "new-password";
    this.authSubmitBtn.textContent = mode === "login" ? "Connect!" : "Create & Play!";
    this.authErr.classList.add("hidden");
  }

  private async handleAuthSubmit(): Promise<void> {
    const growId = this.authGrowId.value.trim();
    const pass = this.authPass.value;
    if (growId.length < 3 || !/^[a-zA-Z0-9_]+$/.test(growId)) {
      this.showAuthError("GrowID must be 3–18 letters, numbers, or underscores.");
      return;
    }
    if (pass.length < 6) {
      this.showAuthError("Password must be at least 6 characters.");
      return;
    }
    if (this.authMode === "register" && pass !== this.authConfirm.value) {
      this.showAuthError("Passwords do not match.");
      return;
    }
    this.authErr.classList.add("hidden");
    this.authSubmitBtn.disabled = true;
    try {
      if (this.authMode === "login") {
        await this.actions.onLogin(growId, pass);
      } else {
        await this.actions.onRegister(growId, pass, this.authConfirm.value);
      }
      this.authPass.value = "";
      this.authConfirm.value = "";
    } catch (err) {
      this.showAuthError(err instanceof Error ? err.message : String(err));
    } finally {
      this.authSubmitBtn.disabled = false;
    }
  }

  private renderWorldMenu(): void {
    this.wsChipsWrap.innerHTML = "";
    const grouped = new Map<string, WorldMenuEntry[]>();
    for (const entry of this.worldMenu) {
      const cat = entry.category || "Active Worlds";
      const list = grouped.get(cat) ?? [];
      list.push(entry);
      grouped.set(cat, list);
    }

    if (grouped.size > 0) {
      for (const [cat, list] of grouped) {
        const sec = el("div");
        sec.append(el("div", "gt-ws-section-title", cat));
        const row = el("div", "gt-ws-chips");
        for (const w of list) {
          row.append(this.makeWorldChip(w.name, w.count, w.color || "#3b8fb3"));
        }
        sec.append(row);
        this.wsChipsWrap.append(sec);
      }
    }

    // Classic starter quick-worlds section
    const quickSec = el("div");
    quickSec.append(el("div", "gt-ws-section-title", "Quick Worlds"));
    const qRow = el("div", "gt-ws-chips");
    const defaults: Array<[string, string]> = [
      ["START", "#2ca64a"],
      ["TRADE", "#2f85b8"],
      ["BUY", "#9b59b6"],
      ["LOVE", "#d4537c"],
      ["FARM", "#c98b1c"],
    ];
    for (const [name, color] of defaults) {
      const existing = this.worldMenu.find((m) => m.name.toUpperCase() === name);
      qRow.append(this.makeWorldChip(name, existing?.count ?? 0, color));
    }
    quickSec.append(qRow);
    this.wsChipsWrap.append(quickSec);
  }

  private makeWorldChip(name: string, count: number, bg: string): HTMLButtonElement {
    const chip = el("button", "gt-world-chip");
    chip.type = "button";
    chip.style.background = `linear-gradient(180deg, ${bg} 0%, rgba(16,44,62,0.88) 135%)`;
    chip.append(document.createTextNode(name));
    if (count > 0) {
      chip.append(el("span", "gt-world-chip-count", `${count}`));
    }
    chip.addEventListener("click", () => {
      this.wsInput.value = name;
      this.actions.onJoinWorld(name);
    });
    return chip;
  }

  private updateWorldMiniInfo(): void {
    const parts = [`${this.playerCount} online`];
    if (this.settings.showFpsPing) {
      parts.push(`${this.fps} FPS`);
      if (this.rttMs > 0) parts.push(`${this.rttMs}ms`);
    }
    this.hudWorldMiniInfo.textContent = parts.join(" · ");
  }

  private renderHearts(): void {
    this.heartsBarEl.classList.toggle("hidden", !this.settings.minecraftHealthBar);
    if (!this.settings.minecraftHealthBar) return;
    let html = "";
    for (let i = 0; i < this.maxHearts; i++) {
      html += heartSvg(i < this.hearts);
    }
    this.heartsBarEl.innerHTML = html;
  }

  private syncRecorderUi(): void {
    const rec = this.recStatus.recording;
    this.hudRecBtn.classList.toggle("hidden", !rec);
    if (rec) {
      const t = formatDuration(this.recStatus.elapsedSec);
      this.hudRecLabel.textContent = `REC\n${t}`;
      this.photoRecBtn.textContent = `⏹ Stop (${t})`;
    } else {
      this.photoRecBtn.textContent = "⏺ Record Video";
    }
  }

  private syncMailBadge(): void {
    const unread = this.mailList.filter((m) => !m.read).length;
    this.hudMailDot.classList.toggle("hidden", unread === 0);
    this.hudMailDot.textContent = unread > 9 ? "9+" : `${unread}`;
    this.hudMailImg.src =
      unread > 0 ? "/branding/sidebar-hud/mailbox_unread.png" : "/branding/sidebar-hud/mailbox_empty.png";
  }

  private syncUnreadBadge(): void {
    this.chatUnreadBadge.classList.toggle("hidden", this.unreadChat === 0);
    this.chatUnreadBadge.textContent = this.unreadChat > 99 ? "99+" : `${this.unreadChat}`;
  }

  private setChatExpanded(expanded: boolean, focus = false): void {
    this.chatExpanded = expanded;
    if (expanded) {
      this.chatMinimized = false;
      this.unreadChat = 0;
      const latest = this.chatMessages[this.chatMessages.length - 1];
      if (latest) this.lastSeenChatId = latest.id;
      this.syncUnreadBadge();
    } else {
      this.emotesOpen = false;
      this.emoteStripEl.classList.add("hidden");
      this.autofillEl.classList.add("hidden");
      this.consolePreviewEl.classList.add("hidden");
      if (document.activeElement === this.chatInput) this.chatInput.blur();
    }
    this.syncConsoleState();
    if (expanded && focus) {
      window.setTimeout(() => this.chatInput.focus(), 20);
    }
  }

  private syncConsoleState(): void {
    this.consoleWrap.classList.toggle("is-expanded", this.chatExpanded);
    this.consoleWrap.classList.toggle("is-minimized", this.chatMinimized);
    this.consoleTabsBar.classList.toggle("hidden", !this.chatExpanded);
    this.consoleInputRow.classList.toggle("hidden", !this.chatExpanded);
    this.syncConsoleTabs();
    this.consoleHandleBtn.textContent = this.chatExpanded
      ? "▲ Hide Chat"
      : this.chatMinimized
        ? "▼ Show Chat"
        : "▼ Console / Chat";
  }

  private syncConsoleTabs(): void {
    for (const btn of this.consoleTabsBar.querySelectorAll<HTMLButtonElement>(".gt-cfilter-btn")) {
      btn.classList.toggle("active", btn.dataset.tab === this.settings.chatFilter);
    }
    this.consoleCustomPop.classList.toggle(
      "hidden",
      !this.chatExpanded || this.settings.chatFilter !== "custom",
    );
  }

  private passesChatFilter(msg: ChatMessage): boolean {
    const f = this.settings.chatFilter;
    if (f === "all") return true;
    if (f === "world") return msg.channel === "world";
    if (f === "private") return msg.channel === "private";
    if (f === "system") return msg.channel === "system" || msg.channel === "global";
    // custom
    return Boolean(this.settings.chatCustom[msg.channel]);
  }

  private renderChat(): void {
    const filtered = this.chatMessages.filter((m) => this.passesChatFilter(m));
    const ordered = this.settings.chatTopToBottom ? [...filtered].reverse() : filtered;
    const frag = document.createDocumentFragment();
    const slice = this.chatExpanded ? ordered : ordered.slice(this.settings.chatTopToBottom ? 0 : -12);

    for (const msg of slice) {
      const row = el("div", "gt-chat-line");
      if (
        this.settings.chatHeads &&
        this.assets &&
        this.items &&
        msg.senderSkin !== undefined &&
        msg.senderClothes
      ) {
        const head = el("img", "gt-chat-head");
        head.alt = msg.senderName || "";
        head.src = renderAvatarPortraitUrl(this.assets, this.items, msg.senderSkin, msg.senderClothes, 32);
        row.append(head);
      }
      const span = el("span", "gt-chat-text");
      renderColoredTextInto(span, msg.text, "#f5f7fb");
      row.append(span);
      frag.append(row);
    }
    this.consoleLogEl.innerHTML = "";
    this.consoleLogEl.append(frag);
    this.consoleLogEl.scrollTop = this.settings.chatTopToBottom ? 0 : this.consoleLogEl.scrollHeight;
  }

  private onChatInputChanged(): void {
    const val = this.chatInput.value;
    // Live backtick color preview
    if (val.includes("`")) {
      this.consolePreviewEl.classList.remove("hidden");
      renderColoredTextInto(this.consolePreviewEl, val, "#ffffff");
    } else {
      this.consolePreviewEl.classList.add("hidden");
    }

    // NativeAutofill dropdown
    if (this.settings.autofill && this.items && val.startsWith("/")) {
      this.autofillSuggestions = queryAutofill(val, this.items, 8);
      this.autofillIdx = 0;
      this.renderAutofill();
    } else {
      this.autofillSuggestions = [];
      this.autofillEl.classList.add("hidden");
    }
  }

  private onChatKeyDown(e: KeyboardEvent): void {
    if (this.autofillSuggestions.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        this.autofillIdx = (this.autofillIdx + 1) % this.autofillSuggestions.length;
        this.renderAutofill();
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        this.autofillIdx = (this.autofillIdx - 1 + this.autofillSuggestions.length) % this.autofillSuggestions.length;
        this.renderAutofill();
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        this.applyAutofill(this.autofillSuggestions[this.autofillIdx]!);
        return;
      }
    }
    if (e.key === "Escape") {
      e.preventDefault();
      this.setChatExpanded(false);
    }
  }

  private renderAutofill(): void {
    if (this.autofillSuggestions.length === 0) {
      this.autofillEl.classList.add("hidden");
      return;
    }
    this.autofillEl.innerHTML = "";
    const head = el("div", "gt-autofill-head");
    head.innerHTML = `<span>Autofill</span><span>↑↓ select · TAB insert</span>`;
    this.autofillEl.append(head);

    this.autofillSuggestions.forEach((s, idx) => {
      const row = el("div", `gt-autofill-row${idx === this.autofillIdx ? " selected" : ""}`);
      row.append(el("span", "", s.label), el("span", "gt-autofill-hint", s.hint));
      row.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        this.applyAutofill(s);
      });
      this.autofillEl.append(row);
    });
    this.autofillEl.classList.remove("hidden");
  }

  private applyAutofill(s: AutofillSuggestion): void {
    this.chatInput.value = s.insert;
    this.chatInput.focus();
    this.onChatInputChanged();
  }

  private submitChat(): void {
    const text = this.chatInput.value.trim();
    this.chatInput.value = "";
    this.autofillSuggestions = [];
    this.autofillEl.classList.add("hidden");
    this.consolePreviewEl.classList.add("hidden");
    if (text) this.actions.onSendChat(text);
    if (!this.settings.chatDocked) this.setChatExpanded(false);
  }

  // ---------------------------------------------------------------------------
  // Bottom Inventory Drawer
  // ---------------------------------------------------------------------------

  private classifyItem(itemId: number): InvCategory {
    if (itemId === ITEM_ID.FIST || itemId === ITEM_ID.WRENCH) return "tools";
    const def = this.items?.get(itemId);
    if (!def) return "blocks";
    if (def.type === ACTION_TYPE.SEED) return "seeds";
    if (def.type === ACTION_TYPE.CLOTHES) return "clothes";
    if (def.type === ACTION_TYPE.FIST || def.type === ACTION_TYPE.WRENCH || def.type === ACTION_TYPE.CONSUMABLE) {
      return "tools";
    }
    return "blocks";
  }

  private renderInventory(): void {
    const visible = this.invOpen
      ? this.inventory.filter((e) => {
          if (this.invCat !== "all" && this.classifyItem(e.itemId) !== this.invCat) return false;
          if (this.invSearch) {
            const name = (this.items?.get(e.itemId)?.name ?? `#${e.itemId}`).toLowerCase();
            return name.includes(this.invSearch);
          }
          return true;
        })
      : this.inventory.slice(0, window.innerWidth < 600 ? 7 : 9);

    const frag = document.createDocumentFragment();
    visible.forEach((entry, idx) => {
      const def = this.items?.get(entry.itemId);
      const isSelected = entry.itemId === this.selectedItem;
      const slot = el("button", `gt-slot${isSelected ? " selected" : ""}${entry.equipped ? " equipped" : ""}`);
      slot.type = "button";
      slot.title = `${def?.name ?? `Item #${entry.itemId}`} (${entry.amount})`;

      if (!this.invOpen && idx < 9) {
        slot.append(el("span", "gt-slot-key", `${idx + 1}`));
      }
      if (entry.equipped) {
        slot.append(el("span", "gt-slot-eq", "EQ"));
      }
      const c = el("canvas");
      c.width = 36;
      c.height = 36;
      const drew = this.renderer?.drawItemIconToCanvas(c, entry.itemId) ?? false;
      if (!drew && def?.texture && this.assets) {
        void this.assets.getTexture(def.texture).then(() => {
          this.renderer?.drawItemIconToCanvas(c, entry.itemId);
        });
      }
      slot.append(c);
      if (entry.itemId !== ITEM_ID.FIST && entry.itemId !== ITEM_ID.WRENCH) {
        slot.append(el("span", "gt-slot-qty", `${entry.amount}`));
      }

      slot.addEventListener("click", () => {
        if (this.selectedItem === entry.itemId && def?.type === ACTION_TYPE.CLOTHES) {
          this.actions.onUseOrEquipItem(entry.itemId);
        } else {
          this.actions.onSelectItem(entry.itemId);
        }
      });
      slot.addEventListener("dblclick", () => {
        if (def?.type === ACTION_TYPE.CLOTHES || def?.type === ACTION_TYPE.CONSUMABLE) {
          this.actions.onUseOrEquipItem(entry.itemId);
        }
      });
      frag.append(slot);
    });

    this.invGridEl.innerHTML = "";
    this.invGridEl.append(frag);

    // Selected item contextual actions
    const selEntry = this.inventory.find((e) => e.itemId === this.selectedItem);
    const selDef = this.items?.get(this.selectedItem);
    this.invSelNameEl.textContent = selDef
      ? `${selDef.name}${selEntry && selEntry.itemId > 32 ? ` ×${selEntry.amount}` : ""}`
      : `Item #${this.selectedItem}`;
    this.invActionBtnsEl.innerHTML = "";

    const isCoreTool = this.selectedItem === ITEM_ID.FIST || this.selectedItem === ITEM_ID.WRENCH;
    if (selDef?.type === ACTION_TYPE.CLOTHES) {
      const eqBtn = el("button", "gt-btn gt-btn-green gt-btn-sm", selEntry?.equipped ? "Unequip" : "Equip");
      eqBtn.type = "button";
      eqBtn.addEventListener("click", () => this.actions.onUseOrEquipItem(this.selectedItem));
      this.invActionBtnsEl.append(eqBtn);
    } else if (selDef?.type === ACTION_TYPE.CONSUMABLE) {
      const useBtn = el("button", "gt-btn gt-btn-green gt-btn-sm", "Use");
      useBtn.type = "button";
      useBtn.addEventListener("click", () => this.actions.onUseOrEquipItem(this.selectedItem));
      this.invActionBtnsEl.append(useBtn);
    }
    if (!isCoreTool) {
      const dropBtn = el("button", "gt-btn gt-btn-yellow gt-btn-sm", "Drop");
      dropBtn.type = "button";
      dropBtn.addEventListener("click", () => this.actions.onDropItem(this.selectedItem));
      const trashBtn = el("button", "gt-btn gt-btn-red gt-btn-sm", "Trash");
      trashBtn.type = "button";
      trashBtn.addEventListener("click", () => this.actions.onTrashItem(this.selectedItem));
      this.invActionBtnsEl.append(dropBtn, trashBtn);
    }
    const infoBtn = el("button", "gt-btn gt-btn-dark gt-btn-sm", "Info");
    infoBtn.type = "button";
    infoBtn.addEventListener("click", () => this.actions.onItemInfo(this.selectedItem));
    this.invActionBtnsEl.append(infoBtn);
  }

  // ---------------------------------------------------------------------------
  // Live 6-Tab Growtopia Store (`OnStoreRequest`)
  // ---------------------------------------------------------------------------

  private renderStoreModal(store: ParsedStorePage): void {
    const overlay = el("div", "gt-overlay");
    const box = el("div", "gt-box gt-box-wide");

    const hdr = el("div", "gt-box-header");
    const title = el("h3", "gt-box-title");
    title.innerHTML = `<img src="/branding/sidebar-hud/salesman.png" alt=""/><span>Growtopia Store</span>`;
    const bal = el("div");
    bal.style.cssText = "display:flex;align-items:center;gap:10px;";
    bal.innerHTML = `<span style="display:inline-flex;align-items:center;gap:5px;padding:3px 10px;border-radius:5px;background:rgba(0,0,0,0.38);border:1.5px solid #bee8f1;font-size:13px;"><img src="/branding/sidebar-hud/gem_icon.png" width="16" height="16" alt=""/>${this.gems.toLocaleString()}</span>`;
    bal.append(this.makeCloseButton(() => this.actions.onCloseStore()));
    hdr.append(title, bal);

    const tabsBar = el("div", "gt-store-tabs gt-scroll");
    for (const tab of store.tabs) {
      const tb = el("button", `gt-store-tab${tab.active ? " active" : ""}`, stripGrowtopiaColors(tab.label || tab.id));
      tb.type = "button";
      tb.addEventListener("click", () => this.actions.onStoreBuy(tab.id, ""));
      tabsBar.append(tb);
    }

    const body = el("div", "gt-box-body");
    if (store.bannerTexture && this.assets) {
      const bImg = el("img", "gt-dlg-banner hidden");
      bindRttexImg(this.assets, bImg, store.bannerTexture, () => bImg.classList.remove("hidden"));
      body.append(bImg);
    }
    if (store.description) {
      const desc = el("div", "gt-dlg-small");
      renderColoredTextInto(desc, store.description, "#fce6ba");
      body.append(desc);
    }

    const grid = el("div", "gt-store-grid");
    const drawProductCard = (prod: StoreProductItem): HTMLButtonElement => {
      const card = el("button", `gt-store-item${prod.id === this.storeSelectedId ? " selected" : ""}`);
      card.type = "button";
      const top = el("div", "gt-store-item-top");
      const iconCanvas = el("canvas");
      const isStoreSheet = prod.texture.includes("store_buttons");
      iconCanvas.width = isStoreSheet ? 96 : 40;
      iconCanvas.height = isStoreSheet ? 48 : 40;
      if (isStoreSheet) iconCanvas.classList.add("is-banner");
      if (this.assets && prod.texture) {
        void drawRttexCell(
          this.assets,
          iconCanvas,
          prod.texture,
          prod.tx,
          prod.ty,
          isStoreSheet ? 256 : 32,
          isStoreSheet ? 128 : 32,
        );
      }
      const nm = el("div", "gt-store-item-name");
      renderColoredTextInto(nm, prod.name, "#ffffff");
      top.append(iconCanvas, nm);

      const d = el("div", "gt-store-item-desc");
      renderColoredTextInto(d, prod.description, "#d9eff7");

      const price = el("div", "gt-store-price");
      if (prod.currency === "growtokens") {
        price.textContent = `🪙 ${prod.cost.toLocaleString()} Growtoken${prod.cost === 1 ? "" : "s"}`;
      } else {
        price.innerHTML = `<img src="/branding/sidebar-hud/gem_icon.png" alt=""/><span>${prod.cost.toLocaleString()} Gems</span>`;
      }

      card.append(top, d, price);
      card.addEventListener("click", () => {
        this.storeSelectedId = prod.id;
        this.renderStoreModal(store);
      });
      card.addEventListener("dblclick", () => this.actions.onStoreBuy(prod.id));
      return card;
    };

    for (const prod of store.products) {
      grid.append(drawProductCard(prod));
    }
    if (store.products.length === 0) {
      body.append(el("div", "gt-dlg-text", "No products available in this category."));
    } else {
      body.append(grid);
    }

    const ftr = el("div", "gt-box-footer");
    ftr.style.justifyContent = "space-between";
    const selected = store.products.find((p) => p.id === this.storeSelectedId) ?? store.products[0];
    const selInfo = el("div", "gt-dlg-small");
    selInfo.style.flex = "1";
    if (selected) {
      renderColoredTextInto(selInfo, `${selected.name} — ${selected.description}`, "#fce6ba");
    }
    const buyBtns = el("div");
    buyBtns.style.cssText = "display:flex;gap:8px;flex-shrink:0;";
    if (selected) {
      const buyBtn = el(
        "button",
        "gt-btn gt-btn-green",
        `Buy (${selected.cost.toLocaleString()} ${selected.currency === "growtokens" ? "Tokens" : "Gems"})`,
      );
      buyBtn.type = "button";
      buyBtn.addEventListener("click", () => this.actions.onStoreBuy(selected.id));
      buyBtns.append(buyBtn);
    }
    const closeBtn = el("button", "gt-btn gt-btn-dark", "Close");
    closeBtn.type = "button";
    closeBtn.addEventListener("click", () => this.actions.onCloseStore());
    buyBtns.append(closeBtn);
    ftr.append(selInfo, buyBtns);

    box.append(hdr, tabsBar, body, ftr);
    overlay.append(box);
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) this.actions.onCloseStore();
    });
    this.storeHostEl.innerHTML = "";
    this.storeHostEl.append(overlay);
  }

  // ---------------------------------------------------------------------------
  // Authentic ModernDialogUI (`OnDialogRequest`)
  // ---------------------------------------------------------------------------

  private renderDialogModal(dialog: ParsedDialog): void {
    const overlay = el("div", "gt-overlay");
    const form = el("form", "gt-box");
    form.style.minWidth = "min(92vw, 380px)";

    const body = el("div", "gt-box-body");
    const fieldGetters = new Map<string, () => string>();
    let iconBtnGroup: HTMLDivElement | null = null;
    const flushIconGroup = () => {
      if (iconBtnGroup) {
        body.append(iconBtnGroup);
        iconBtnGroup = null;
      }
    };

    const collectFields = (): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const [k, fn] of fieldGetters) out[k] = fn();
      return out;
    };

    const submitWith = (btnName: string) => {
      this.dialogHostEl.innerHTML = "";
      this.actions.onDialogSubmit(dialog, btnName, collectFields());
    };

    // Quick-exit top right X when enabled
    if (dialog.quickExit || dialog.cancelLabel) {
      const closeX = this.makeCloseButton(() => {
        this.dialogHostEl.innerHTML = "";
        this.actions.onDialogDismiss();
      });
      closeX.style.cssText = "position:absolute;top:8px;right:8px;z-index:2;";
      form.append(closeX);
    }

    for (const node of dialog.nodes) {
      if (node.kind === "button" && node.itemId) {
        if (!iconBtnGroup) iconBtnGroup = el("div", "gt-dlg-icon-btn-grid");
        const b = el("button", "gt-btn gt-btn-sm");
        b.type = "button";
        const c = el("canvas");
        c.width = 28;
        c.height = 28;
        this.renderer?.drawItemIconToCanvas(c, node.itemId);
        b.append(c);
        const lbl = el("span");
        renderColoredTextInto(lbl, node.count ? `${node.label} (${node.count})` : node.label, "#ffffff");
        b.append(lbl);
        b.addEventListener("click", () => submitWith(node.name));
        iconBtnGroup.append(b);
        continue;
      }
      flushIconGroup();

      switch (node.kind) {
        case "label": {
          const row = el("div", `gt-dlg-label ${node.size === "big" ? "is-big" : "is-small"}`);
          if (node.itemId) {
            const c = el("canvas");
            c.width = 32;
            c.height = 32;
            const ok = this.renderer?.drawItemIconToCanvas(c, node.itemId) ?? false;
            const tex = this.items?.get(node.itemId)?.texture;
            if (!ok && tex && this.assets) {
              void this.assets.getTexture(tex).then(() => this.renderer?.drawItemIconToCanvas(c, node.itemId!));
            }
            row.append(c);
          }
          const span = el("span");
          renderColoredTextInto(span, node.text, "#ffffff");
          row.append(span);
          body.append(row);
          break;
        }
        case "textbox": {
          const p = el("div", "gt-dlg-text");
          renderColoredTextInto(p, node.text, dialog.defaultColor);
          body.append(p);
          break;
        }
        case "smalltext": {
          const p = el("div", "gt-dlg-small");
          renderColoredTextInto(p, node.text, dialog.defaultColor);
          body.append(p);
          break;
        }
        case "spacer": {
          const sp = el("div");
          sp.style.height = node.size === "big" ? "10px" : "4px";
          body.append(sp);
          break;
        }
        case "button": {
          const b = el("button", "gt-btn");
          b.type = "button";
          b.style.alignSelf = "flex-start";
          renderColoredTextInto(b, node.label, "#ffffff");
          b.addEventListener("click", () => submitWith(node.name));
          body.append(b);
          break;
        }
        case "image_button": {
          const wrap = el("button", "gt-btn gt-btn-dark");
          wrap.type = "button";
          wrap.style.cssText = "padding:4px;width:100%;flex-direction:column;";
          const img = el("img", "gt-dlg-banner");
          if (this.assets) bindRttexImg(this.assets, img, node.path);
          wrap.append(img);
          if (node.label) {
            const s = el("span");
            renderColoredTextInto(s, node.label, "#ffffff");
            wrap.append(s);
          }
          wrap.addEventListener("click", () => submitWith(node.name));
          body.append(wrap);
          break;
        }
        case "text_input": {
          const row = el("div", "gt-dlg-input-row");
          const lbl = el("label");
          renderColoredTextInto(lbl, node.label, dialog.defaultColor);
          const inp = el("input", "gt-input gt-input-light");
          inp.type = node.isPassword ? "password" : "text";
          inp.value = node.value;
          if (node.maxLength > 0) inp.maxLength = node.maxLength;
          inp.style.flex = "1";
          fieldGetters.set(node.name, () => inp.value);
          row.append(lbl, inp);
          body.append(row);
          break;
        }
        case "checkbox": {
          const lbl = el("label", "gt-dlg-checkbox");
          const cb = el("input");
          cb.type = "checkbox";
          cb.checked = node.checked;
          fieldGetters.set(node.name, () => (cb.checked ? "1" : "0"));
          const span = el("span");
          renderColoredTextInto(span, node.label, dialog.defaultColor);
          lbl.append(cb, span);
          body.append(lbl);
          break;
        }
        case "item_picker": {
          const row = el("div", "gt-dlg-input-row");
          const lbl = el("label");
          renderColoredTextInto(lbl, node.label || node.prompt, dialog.defaultColor);
          const inp = el("input", "gt-input gt-input-light");
          inp.type = "number";
          inp.placeholder = "Item ID (e.g. 2)";
          fieldGetters.set(node.name, () => inp.value.trim() || "0");
          row.append(lbl, inp);
          body.append(row);
          break;
        }
      }
    }
    flushIconGroup();

    const ftr = el("div", "gt-box-footer");
    if (dialog.cancelLabel) {
      const cb = el("button", "gt-btn gt-btn-dark");
      cb.type = "button";
      renderColoredTextInto(cb, dialog.cancelLabel, "#ffffff");
      cb.addEventListener("click", () => {
        this.dialogHostEl.innerHTML = "";
        this.actions.onDialogDismiss();
      });
      ftr.append(cb);
    }
    if (dialog.submitLabel) {
      const sb = el("button", "gt-btn gt-btn-green");
      sb.type = "submit";
      renderColoredTextInto(sb, dialog.submitLabel, "#ffffff");
      ftr.append(sb);
    }
    if (!dialog.cancelLabel && !dialog.submitLabel) {
      const ok = el("button", "gt-btn", "Close");
      ok.type = "button";
      ok.addEventListener("click", () => {
        this.dialogHostEl.innerHTML = "";
        this.actions.onDialogDismiss();
      });
      ftr.append(ok);
    }

    form.append(body, ftr);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      submitWith("");
    });
    overlay.append(form);
    if (dialog.quickExit) {
      overlay.addEventListener("click", (e) => {
        if (e.target === overlay) {
          this.dialogHostEl.innerHTML = "";
          this.actions.onDialogDismiss();
        }
      });
    }
    this.dialogHostEl.append(overlay);
  }

  // ---------------------------------------------------------------------------
  // Built-in Modals: Pause, Options (w/ Live Skin Picker), Players, Mailbox, Item Finder, About
  // ---------------------------------------------------------------------------

  private openCustomModal(
    titleText: string,
    iconSrc: string | null,
    buildBody: (body: HTMLDivElement, close: () => void) => void,
    wide = false,
  ): void {
    this.modalHostEl.innerHTML = "";
    const overlay = el("div", "gt-overlay");
    const box = el("div", `gt-box${wide ? " gt-box-wide" : ""}`);
    const close = () => {
      this.modalHostEl.innerHTML = "";
    };
    const hdr = el("div", "gt-box-header");
    const title = el("h3", "gt-box-title");
    if (iconSrc) {
      const img = el("img");
      img.src = iconSrc;
      img.alt = "";
      title.append(img);
    }
    title.append(el("span", "", titleText));
    hdr.append(title, this.makeCloseButton(close));
    const body = el("div", "gt-box-body");
    buildBody(body, close);
    box.append(hdr, body);
    overlay.append(box);
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close();
    });
    this.modalHostEl.append(overlay);
  }

  public openPauseModal(): void {
    this.openCustomModal("Pause Menu", "/branding/favicon.png", (body, close) => {
      const stack = el("div", "gt-pause-stack");
      const add = (label: string, cls: string, fn: () => void) => {
        const b = el("button", `gt-btn ${cls}`, label);
        b.type = "button";
        b.addEventListener("click", fn);
        stack.append(b);
      };
      add("Resume Game", "gt-btn-green", close);
      add("Respawn", "", () => {
        close();
        this.actions.onRespawn();
      });
      add("Growtopia Store", "gt-btn-yellow", () => {
        close();
        this.actions.onOpenStore();
      });
      add("Go to Home World", "", () => {
        close();
        this.actions.onGoHome();
      });
      add("Options & Skin Color", "", () => this.openOptionsModal());
      add("📸 Take Screenshot (PNG)", "gt-btn-dark", () => {
        close();
        void this.takeScreenshot();
      });
      if (this.recorder.isSupported()) {
        add(
          this.recorder.isRecording() ? "⏹ Stop Video Recording" : "⏺ Record Gameplay (WebM)",
          this.recorder.isRecording() ? "gt-btn-red" : "gt-btn-purple",
          () => {
            close();
            this.toggleRecording();
          },
        );
      }
      add("Fullscreen", "gt-btn-dark", () => toggleFullscreen());
      add("Exit World", "gt-btn-yellow", () => {
        close();
        this.actions.onLeaveWorld();
      });
      add("Controls & About", "gt-btn-dark", () => this.openAboutModal());
      add("Log Out", "gt-btn-red", () => {
        close();
        void this.actions.onLogout();
      });
      body.append(stack);
    });
  }

  public openOptionsModal(): void {
    this.openCustomModal("Options", "/branding/favicon.png", (body, close) => {
      const mkToggle = (title: string, sub: string, val: boolean, onChange: (v: boolean) => void) => {
        const row = el("div", "gt-opt-row");
        const left = el("div");
        left.innerHTML = `${title}<small>${sub}</small>`;
        const cb = el("input");
        cb.type = "checkbox";
        cb.checked = val;
        cb.style.cssText = "width:20px;height:20px;accent-color:#2ecc49;cursor:pointer;";
        cb.addEventListener("change", () => {
          onChange(cb.checked);
          this.persistSettings();
          this.applySettingsToDom();
        });
        row.append(left, cb);
        body.append(row);
      };

      // SFX volume slider
      const volRow = el("div", "gt-opt-row");
      const volLbl = el("div");
      volLbl.innerHTML = `Sound Volume<small>${this.settings.sfxMuted ? "Muted" : `${this.settings.sfxVolume}%`}</small>`;
      const volCtrl = el("div");
      volCtrl.style.cssText = "display:flex;align-items:center;gap:8px;";
      const slider = el("input");
      slider.type = "range";
      slider.min = "0";
      slider.max = "100";
      slider.value = `${this.settings.sfxVolume}`;
      slider.addEventListener("input", () => {
        this.settings.sfxVolume = Number(slider.value);
        if (this.settings.sfxVolume > 0) this.settings.sfxMuted = false;
        volLbl.innerHTML = `Sound Volume<small>${this.settings.sfxVolume}%</small>`;
        this.persistSettings();
        this.applySettingsToDom();
      });
      const muteBtn = el("button", "gt-btn gt-btn-dark gt-btn-sm", this.settings.sfxMuted ? "Unmute" : "Mute");
      muteBtn.type = "button";
      muteBtn.addEventListener("click", () => {
        this.settings.sfxMuted = !this.settings.sfxMuted;
        muteBtn.textContent = this.settings.sfxMuted ? "Unmute" : "Mute";
        volLbl.innerHTML = `Sound Volume<small>${this.settings.sfxMuted ? "Muted" : `${this.settings.sfxVolume}%`}</small>`;
        this.persistSettings();
        this.applySettingsToDom();
      });
      volCtrl.append(slider, muteBtn);
      volRow.append(volLbl, volCtrl);
      body.append(volRow);

      // HUD scale slider
      const scaleRow = el("div", "gt-opt-row");
      const scaleLbl = el("div");
      scaleLbl.innerHTML = `HUD Scale<small>${Math.round(this.settings.modernSidebarHudScale * 100)}%</small>`;
      const scaleInput = el("input");
      scaleInput.type = "range";
      scaleInput.min = "70";
      scaleInput.max = "120";
      scaleInput.value = `${Math.round(this.settings.modernSidebarHudScale * 100)}`;
      scaleInput.addEventListener("input", () => {
        this.settings.modernSidebarHudScale = Number(scaleInput.value) / 100;
        scaleLbl.innerHTML = `HUD Scale<small>${scaleInput.value}%</small>`;
        this.persistSettings();
        this.applySettingsToDom();
      });
      scaleRow.append(scaleLbl, scaleInput);
      body.append(scaleRow);

      // Zoom row (in-world)
      if (this.world) {
        const zRow = el("div", "gt-opt-row");
        zRow.innerHTML = `<div>Camera Zoom<small>Or scroll mouse wheel</small></div>`;
        const zBtns = el("div");
        zBtns.style.cssText = "display:flex;gap:6px;";
        const zOut = el("button", "gt-btn gt-btn-dark gt-btn-sm", "−");
        zOut.type = "button";
        zOut.addEventListener("click", () => this.actions.onZoom(-0.2));
        const zIn = el("button", "gt-btn gt-btn-dark gt-btn-sm", "+");
        zIn.type = "button";
        zIn.addEventListener("click", () => this.actions.onZoom(0.2));
        zBtns.append(zOut, zIn);
        zRow.append(zBtns);
        body.append(zRow);
      }

      mkToggle("Modern Sidebar HUD", "Show left shortcut icons (Quests, Store, Mail, Items)", this.settings.modernSidebarHud, (v) => {
        this.settings.modernSidebarHud = v;
      });
      mkToggle("Chat Heads", "Render mini player portraits next to chat messages", this.settings.chatHeads, (v) => {
        this.settings.chatHeads = v;
        this.renderChat();
      });
      mkToggle("Chat Autofill", "Show command, emote & item autocomplete menu", this.settings.autofill, (v) => {
        this.settings.autofill = v;
      });
      mkToggle("Health Bar", "Show classic Minecraft-style heart bar above hotbar", this.settings.minecraftHealthBar, (v) => {
        this.settings.minecraftHealthBar = v;
        this.renderHearts();
      });
      mkToggle("Show FPS & Ping", "Display frame rate and network latency pill", this.settings.showFpsPing, (v) => {
        this.settings.showFpsPing = v;
        this.updateWorldMiniInfo();
      });

      // Touch controls mode
      const tRow = el("div", "gt-opt-row");
      tRow.innerHTML = `<div>Touch Controls<small>On-screen buttons for phones &amp; tablets</small></div>`;
      const tSel = el("select", "gt-input");
      tSel.style.width = "auto";
      for (const m of ["auto", "on", "off"] as TouchMode[]) {
        const o = el("option", "", m.toUpperCase());
        o.value = m;
        if (this.settings.touchMode === m) o.selected = true;
        tSel.append(o);
      }
      tSel.addEventListener("change", () => {
        this.settings.touchMode = tSel.value as TouchMode;
        this.persistSettings();
        this.applySettingsToDom();
      });
      tRow.append(tSel);
      body.append(tRow);

      // DPR Cap (gt-localhost battery/perf setting)
      const dRow = el("div", "gt-opt-row");
      dRow.innerHTML = `<div>Render Sharpness (DPR)<small>1x saves battery on mobile devices</small></div>`;
      const dSel = el("select", "gt-input");
      dSel.style.width = "auto";
      for (const cap of [1, 2] as const) {
        const o = el("option", "", cap === 1 ? "1x (Fast)" : "2x (Crisp)");
        o.value = `${cap}`;
        if (this.settings.dprCap === cap) o.selected = true;
        dSel.append(o);
      }
      dSel.addEventListener("change", () => {
        this.settings.dprCap = Number(dSel.value) === 1 ? 1 : 2;
        this.persistSettings();
        this.applySettingsToDom();
      });
      dRow.append(dSel);
      body.append(dRow);

      // Live Skin Color Picker (exact GrowServer setSkin palette!)
      if (this.world) {
        const currentSkin = this.actions.getLocalAvatar()?.skinColor ?? 0x8295c3ff;
        const skinBlock = el("div", "gt-opt-row");
        skinBlock.style.cssText = "flex-direction:column;align-items:flex-start;gap:7px;";
        skinBlock.innerHTML = `<div>Skin Color<small>Basic palette (all players) + Supporter colors</small></div>`;
        const grid = el("div", "gt-skin-grid");
        for (const color of [...BASIC_SKINS, ...SUPPORTER_SKINS]) {
          const sw = el("button", `gt-skin-swatch${(color >>> 0) === (currentSkin >>> 0) ? " active" : ""}`);
          sw.type = "button";
          sw.style.background = skinCssRgb(color);
          sw.title = SUPPORTER_SKINS.includes(color) ? "Supporter / Staff skin color" : "Basic skin color";
          sw.addEventListener("click", () => {
            this.actions.onSetSkin(color);
            for (const s of grid.querySelectorAll(".gt-skin-swatch")) s.classList.remove("active");
            sw.classList.add("active");
            this.showToast("`2Skin color updated!", 1300);
          });
          grid.append(sw);
        }
        skinBlock.append(grid);
        body.append(skinBlock);
      }

      const done = el("button", "gt-btn gt-btn-green", "Done");
      done.type = "button";
      done.style.alignSelf = "flex-end";
      done.addEventListener("click", close);
      body.append(done);
    });
  }

  public openPlayersModal(): void {
    const players = this.actions.getPlayersInWorld();
    this.openCustomModal(
      `Players in ${this.world?.name ?? "WORLD"} (${players.length})`,
      "/branding/modern-ui/invite_friends.png",
      (body, close) => {
        if (players.length === 0) {
          body.append(el("div", "gt-dlg-text", "No players found in this world."));
          return;
        }
        for (const p of players) {
          const row = el("div", "gt-player-row");
          const img = el("img");
          if (this.assets && this.items) {
            img.src = renderAvatarPortraitUrl(this.assets, this.items, p.skinColor, p.clothes, 48);
          }
          const info = el("div", "gt-player-row-info");
          renderColoredTextInto(info, p.isLocal ? `${p.name} \`2(You)` : p.name, "#ffffff");
          const wBtn = el("button", "gt-btn gt-btn-sm", "Wrench");
          wBtn.type = "button";
          wBtn.addEventListener("click", () => {
            close();
            this.actions.onWrenchPlayer(p.netID);
          });
          row.append(img, info, wBtn);
          if (!p.isLocal) {
            const mBtn = el("button", "gt-btn gt-btn-purple gt-btn-sm", "Msg");
            mBtn.type = "button";
            mBtn.addEventListener("click", () => {
              close();
              this.focusChat(`/msg ${p.rawName.replace(/^@/, "")} `);
            });
            row.append(mBtn);
          }
          body.append(row);
        }
      },
    );
  }

  public openMailboxModal(): void {
    for (const m of this.mailList) m.read = true;
    this.syncMailBadge();
    this.openCustomModal("Mailbox & Broadcasts", "/branding/sidebar-hud/mailbox_empty.png", (body, close) => {
      if (this.mailList.length === 0) {
        body.append(el("div", "gt-dlg-text", "Your mailbox is empty."));
      } else {
        for (const m of this.mailList) {
          const card = el("div", "gt-opt-row");
          card.style.cssText = "flex-direction:column;align-items:flex-start;gap:3px;";
          const t = new Date(m.time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
          const head = el("div");
          head.style.cssText = "display:flex;justify-content:space-between;width:100%;color:#ffe675;font-size:12.5px;";
          head.append(el("span", "", m.title), el("span", "", t));
          const msg = el("div", "gt-dlg-small", m.body);
          card.append(head, msg);
          body.append(card);
        }
      }
      const f = el("div");
      f.style.cssText = "display:flex;justify-content:flex-end;gap:8px;";
      const clr = el("button", "gt-btn gt-btn-dark gt-btn-sm", "Clear");
      clr.type = "button";
      clr.addEventListener("click", () => {
        this.mailList = [];
        this.syncMailBadge();
        close();
      });
      const ok = el("button", "gt-btn gt-btn-green gt-btn-sm", "Close");
      ok.type = "button";
      ok.addEventListener("click", close);
      f.append(clr, ok);
      body.append(f);
    });
  }

  public openItemFinderModal(): void {
    this.openCustomModal(
      `Item Finder (${(this.items?.count ?? 0).toLocaleString()} items)`,
      "/branding/modern-ui/auction_block.png",
      (body, close) => {
        const search = el("input", "gt-input gt-input-light");
        search.type = "text";
        search.placeholder = "Search item name or ID (e.g. World Lock, Angel Wings, 242)...";
        const list = el("div");
        list.style.cssText = "display:flex;flex-direction:column;gap:5px;max-height:360px;overflow-y:auto;";
        list.className = "gt-scroll";

        const renderResults = () => {
          list.innerHTML = "";
          if (!this.items) return;
          const q = search.value.trim().toLowerCase();
          const numQ = /^\d+$/.test(q) ? Number(q) : -1;
          let shown = 0;
          for (const def of this.items.all()) {
            const itemId = def.id ?? 0;
            if (itemId <= 0 || !def.name || def.name.startsWith("null_")) continue;
            if (q && itemId !== numQ && !def.name.toLowerCase().includes(q)) continue;
            const row = el("div", "gt-player-row");
            const c = el("canvas");
            c.width = 32;
            c.height = 32;
            const ok = this.renderer?.drawItemIconToCanvas(c, itemId) ?? false;
            if (!ok && def.texture && this.assets) {
              void this.assets.getTexture(def.texture).then(() => this.renderer?.drawItemIconToCanvas(c, itemId));
            }
            const info = el("div", "gt-player-row-info");
            info.innerHTML = `${def.name}<div style="font-size:10.5px;color:#fce6ba;">ID #${itemId} · Rarity ${def.rarity}</div>`;
            const findBtn = el("button", "gt-btn gt-btn-green gt-btn-sm", "/find");
            findBtn.type = "button";
            findBtn.addEventListener("click", () => {
              close();
              this.actions.onSendChat(`/find ${def.name}`);
            });
            const infoBtn = el("button", "gt-btn gt-btn-dark gt-btn-sm", "Info");
            infoBtn.type = "button";
            infoBtn.addEventListener("click", () => {
              close();
              this.actions.onItemInfo(itemId);
            });
            row.append(c, info, findBtn, infoBtn);
            list.append(row);
            shown++;
            if (shown >= 40) break;
          }
          if (shown === 0) {
            list.append(el("div", "gt-dlg-text", "No matching items found."));
          }
        };

        search.addEventListener("input", renderResults);
        body.append(search, list);
        renderResults();
        window.setTimeout(() => search.focus(), 30);
      },
      true,
    );
  }

  public openAboutModal(): void {
    this.openCustomModal("Controls & About", "/branding/favicon.png", (body, close) => {
      const box = el("div", "gt-dlg-text");
      box.innerHTML = `
        <p style="margin:0 0 8px;"><strong>${this.meta?.serverName ?? "GrowServer"} Web Client</strong> — modern HTML5/Canvas client supporting real-time cross-play with native ENet &amp; Android clients using authentic v5.62 <code>.rttex</code> textures and audio.</p>
        <div class="gt-opt-row"><span>Move Left / Right</span><span style="color:#ffe675;">A / D or ← / →</span></div>
        <div class="gt-opt-row"><span>Jump / Double Jump</span><span style="color:#ffe675;">W / ↑ / Space</span></div>
        <div class="gt-opt-row"><span>Punch / Place / Wrench</span><span style="color:#ffe675;">Click or Hold on Tile</span></div>
        <div class="gt-opt-row"><span>Open Chat / Command</span><span style="color:#ffe675;">Enter / T / /</span></div>
        <div class="gt-opt-row"><span>Autofill Command</span><span style="color:#ffe675;">Tab + ↑ / ↓</span></div>
        <div class="gt-opt-row"><span>Hotbar / Backpack</span><span style="color:#ffe675;">Keys 1–9 / B or I</span></div>
        <div class="gt-opt-row"><span>Photo Mode / Record</span><span style="color:#ffe675;">F2 / F9</span></div>
        <div class="gt-opt-row"><span>Camera Zoom</span><span style="color:#ffe675;">Mouse Wheel</span></div>
        <div class="gt-opt-row"><span>Pause / Close Menu</span><span style="color:#ffe675;">Esc</span></div>
      `;
      const ok = el("button", "gt-btn gt-btn-green", "Got it!");
      ok.type = "button";
      ok.style.alignSelf = "flex-end";
      ok.addEventListener("click", close);
      body.append(box, ok);
    });
  }

  // ---------------------------------------------------------------------------
  // Settings / Viewport / Touch Helpers
  // ---------------------------------------------------------------------------

  private persistSettings(): void {
    saveSettings(this.settings);
    this.actions.onSettingsChanged(this.settings);
  }

  private applySettingsToDom(): void {
    document.documentElement.style.setProperty("--gt-hud-scale", `${this.settings.modernSidebarHudScale}`);
    this.worldHudEl.classList.toggle("sidebar-off", !this.settings.modernSidebarHud);
    this.renderHearts();
    this.syncTouchVisibility();
    this.updateWorldMiniInfo();
  }

  private syncTouchVisibility(): void {
    const show =
      this.world !== null &&
      (this.settings.touchMode === "on" || (this.settings.touchMode === "auto" && isTouchDevice()));
    this.touchLayerEl.classList.toggle("hidden", !show);
  }

  private checkRotateOverlay(): void {
    const show = !this.rotateDismissed && isPortraitPhone();
    this.rotateOverlayEl.classList.toggle("hidden", !show);
  }
}
