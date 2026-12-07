import type { GameEngine } from "../game/engine";
import type { ChatMessage, InventoryEntry, WorldState } from "../game/types";
import type { AuthSession, ServerMeta } from "../net/api";
import type { ConnectionStatus } from "../net/client";
import { renderColoredTextInto } from "../protocol/colors";
import { ACTION_TYPE, ITEM_ID } from "../protocol/constants";
import type { ParsedDialog, WorldMenuEntry } from "../protocol/dialog-parser";

export interface HudAuthHandlers {
  onLogin: (growId: string, password: string) => Promise<void>;
  onRegister: (growId: string, password: string, confirmPassword: string) => Promise<void>;
  onLogout: () => Promise<void>;
}

/** Manages all DOM overlays (boot, auth, world select, in-world HUD, chat, inventory, dialogs, touch controls). */
export class GameHud {
  private bootEl!: HTMLDivElement;
  private bootTextEl!: HTMLParagraphElement;

  private authEl!: HTMLDivElement;
  private authMode: "login" | "register" = "login";
  private authErrEl!: HTMLDivElement;
  private authGrowIdInput!: HTMLInputElement;
  private authPassInput!: HTMLInputElement;
  private authConfirmWrap!: HTMLDivElement;
  private authConfirmInput!: HTMLInputElement;
  private authSubmitBtn!: HTMLButtonElement;
  private authLoginTab!: HTMLButtonElement;
  private authRegTab!: HTMLButtonElement;
  private authMetaRow!: HTMLDivElement;

  private lobbyEl!: HTMLDivElement;
  private lobbyUserEl!: HTMLSpanElement;
  private lobbyStatusEl!: HTMLSpanElement;
  private lobbyWorldInput!: HTMLInputElement;
  private lobbyWorldGrid!: HTMLDivElement;

  private topBarEl!: HTMLDivElement;
  private worldNameChip!: HTMLSpanElement;
  private worldPlayersChip!: HTMLSpanElement;
  private gemsChip!: HTMLSpanElement;
  private pingChip!: HTMLSpanElement;
  private muteBtn!: HTMLButtonElement;
  private touchToggleBtn!: HTMLButtonElement;

  private statusBannerEl!: HTMLDivElement;

  private chatPanelEl!: HTMLDivElement;
  private chatMessagesEl!: HTMLDivElement;
  public chatInputEl!: HTMLInputElement;
  private chatCollapsed = false;

  private bottomDockEl!: HTMLDivElement;
  private selectedLabelEl!: HTMLDivElement;
  private hotbarEl!: HTMLDivElement;
  private backpackEl!: HTMLDivElement;
  private backpackSearchEl!: HTMLInputElement;
  private backpackGridEl!: HTMLDivElement;
  private backpackInfoEl!: HTMLSpanElement;
  private backpackEquipBtn!: HTMLButtonElement;
  private backpackDropBtn!: HTMLButtonElement;
  private backpackTrashBtn!: HTMLButtonElement;
  private backpackOpen = false;

  private touchEl!: HTMLDivElement;
  private showTouchControls = false;

  private dialogBackdropEl!: HTMLDivElement;

  private engine: GameEngine | null = null;
  private currentInventory: InventoryEntry[] = [];
  private currentMaxSlots = 16;
  private currentSelected: number = ITEM_ID.FIST;
  private readonly iconCanvases: Array<{ canvas: HTMLCanvasElement; itemId: number }> = [];
  private currentSession: AuthSession | null = null;
  private inWorld = false;

  constructor(
    private readonly root: HTMLElement,
    private readonly authHandlers: HudAuthHandlers,
  ) {
    this.showTouchControls =
      window.matchMedia("(pointer: coarse)").matches || window.innerWidth <= 820;
    this.buildDom();
  }

  public attachEngine(engine: GameEngine, meta: ServerMeta): void {
    this.engine = engine;
    this.updateMetaPills(meta);
    this.muteBtn.textContent = engine.audio.isMuted() ? "SFX: Off" : "SFX: On";
    engine.assets.onTextureLoaded(() => {
      this.redrawVisibleIcons();
    });
  }

  public showBoot(message: string): void {
    this.bootTextEl.textContent = message;
    this.bootEl.classList.remove("hidden");
    this.authEl.classList.add("hidden");
    this.lobbyEl.classList.add("hidden");
    this.setInWorldVisible(false);
  }

  public showAuth(errorMessage?: string): void {
    this.currentSession = null;
    this.inWorld = false;
    this.bootEl.classList.add("hidden");
    this.authEl.classList.remove("hidden");
    this.lobbyEl.classList.add("hidden");
    this.dialogBackdropEl.classList.add("hidden");
    this.statusBannerEl.classList.add("hidden");
    this.setInWorldVisible(false);
    this.setAuthError(errorMessage || "");
  }

  public showLobby(session: AuthSession): void {
    this.currentSession = session;
    this.inWorld = false;
    this.bootEl.classList.add("hidden");
    this.authEl.classList.add("hidden");
    this.lobbyEl.classList.remove("hidden");
    this.setInWorldVisible(false);
    this.lobbyUserEl.textContent = session.player.displayName;
  }

  public updateWorld(world: WorldState | null): void {
    this.inWorld = world !== null;
    if (world) {
      this.bootEl.classList.add("hidden");
      this.authEl.classList.add("hidden");
      this.lobbyEl.classList.add("hidden");
      this.worldNameChip.textContent = world.name;
      this.setInWorldVisible(true);
    } else if (this.currentSession) {
      this.backpackOpen = false;
      this.backpackEl.classList.add("hidden");
      this.setInWorldVisible(false);
      this.lobbyEl.classList.remove("hidden");
    }
  }

  public updatePlayerCount(count: number): void {
    this.worldPlayersChip.textContent = `${count} here`;
  }

  public updateGems(gems: number): void {
    this.gemsChip.textContent = `${gems.toLocaleString()} Gems`;
  }

  public updateRtt(rttMs: number): void {
    this.pingChip.textContent = `${rttMs} ms`;
  }

  public updateStatus(status: ConnectionStatus, detail?: string): void {
    const labelMap: Record<ConnectionStatus, string> = {
      disconnected: "Offline",
      connecting: "Connecting...",
      authenticating: "Authenticating...",
      connected: "Connected",
      reconnecting: detail || "Reconnecting...",
    };
    this.lobbyStatusEl.textContent = labelMap[status];

    if (status === "reconnecting" || status === "connecting" || status === "authenticating") {
      if (this.inWorld) {
        this.statusBannerEl.textContent = labelMap[status];
        this.statusBannerEl.classList.remove("hidden");
      }
    } else {
      this.statusBannerEl.classList.add("hidden");
    }
  }

  public updateWorldMenu(entries: WorldMenuEntry[]): void {
    this.lobbyWorldGrid.textContent = "";
    const list =
      entries.length > 0
        ? entries
        : [{ name: "START", count: 0, category: "Starter", color: "#0284c7" }];

    for (const entry of list) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "world-chip";
      const nameSpan = document.createElement("span");
      nameSpan.textContent = entry.name;
      const countSpan = document.createElement("span");
      countSpan.className = "count";
      countSpan.textContent = String(entry.count);
      btn.append(nameSpan, countSpan);
      btn.addEventListener("click", () => {
        this.engine?.audio.unlock();
        this.engine?.joinWorld(entry.name);
      });
      this.lobbyWorldGrid.appendChild(btn);
    }
  }

  public updateChat(messages: readonly ChatMessage[]): void {
    this.chatMessagesEl.textContent = "";
    for (const msg of messages) {
      const line = document.createElement("div");
      line.className = "chat-line";
      renderColoredTextInto(line, msg.text);
      this.chatMessagesEl.appendChild(line);
    }
    this.chatMessagesEl.scrollTop = this.chatMessagesEl.scrollHeight;
  }

  public updateInventory(items: InventoryEntry[], maxSlots: number, selectedItem: number): void {
    this.currentInventory = items;
    this.currentMaxSlots = maxSlots;
    this.currentSelected = selectedItem;
    this.renderInventoryUi();
  }

  public showDialog(dialog: ParsedDialog | null): void {
    this.dialogBackdropEl.textContent = "";
    if (!dialog) {
      this.dialogBackdropEl.classList.add("hidden");
      return;
    }

    const card = document.createElement("form");
    card.className = "dialog-card";
    const fieldValues = new Map<string, () => string>();

    const collectValues = (): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const [k, getter] of fieldValues) {
        out[k] = getter();
      }
      return out;
    };

    for (const node of dialog.nodes) {
      if (node.kind === "label") {
        const row = document.createElement("div");
        row.className = `dialog-label ${node.size}`;
        if (node.itemId && this.engine) {
          const ic = document.createElement("canvas");
          ic.width = 32;
          ic.height = 32;
          this.engine.renderer.drawItemIconToCanvas(ic, node.itemId);
          row.appendChild(ic);
        }
        const span = document.createElement("span");
        renderColoredTextInto(span, node.text, "#ffffff");
        row.appendChild(span);
        card.appendChild(row);
      } else if (node.kind === "textbox" || node.kind === "smalltext") {
        const p = document.createElement("div");
        p.className = node.kind === "textbox" ? "dialog-text" : "dialog-smalltext";
        renderColoredTextInto(p, node.text, dialog.defaultColor);
        card.appendChild(p);
      } else if (node.kind === "spacer") {
        const sp = document.createElement("div");
        sp.style.height = node.size === "big" ? "12px" : "5px";
        card.appendChild(sp);
      } else if (node.kind === "image_button" && this.engine) {
        const imgCanvas = document.createElement("canvas");
        imgCanvas.className = "dialog-banner";
        void this.engine.assets.getTexture(node.path).then((tex) => {
          if (!tex) {
            imgCanvas.remove();
            return;
          }
          imgCanvas.width = tex.width;
          imgCanvas.height = tex.height;
          const g = imgCanvas.getContext("2d");
          g?.drawImage(tex.source, 0, 0);
        });
        card.appendChild(imgCanvas);
      } else if (node.kind === "text_input") {
        const wrap = document.createElement("div");
        wrap.className = "field";
        if (node.label) {
          const lbl = document.createElement("label");
          renderColoredTextInto(lbl, node.label, "#d7ebff");
          wrap.appendChild(lbl);
        }
        const inp = document.createElement("input");
        inp.type = node.isPassword ? "password" : "text";
        inp.className = "gt-input";
        inp.value = node.value;
        inp.maxLength = node.maxLength;
        wrap.appendChild(inp);
        fieldValues.set(node.name, () => inp.value);
        card.appendChild(wrap);
      } else if (node.kind === "checkbox") {
        const lbl = document.createElement("label");
        lbl.className = "dialog-check";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = node.checked;
        const txt = document.createElement("span");
        renderColoredTextInto(txt, node.label, "#ffffff");
        lbl.append(cb, txt);
        fieldValues.set(node.name, () => (cb.checked ? "1" : "0"));
        card.appendChild(lbl);
      } else if (node.kind === "button") {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "dialog-inline-btn";
        if (node.itemId && this.engine) {
          const ic = document.createElement("canvas");
          ic.width = 32;
          ic.height = 32;
          this.engine.renderer.drawItemIconToCanvas(ic, node.itemId);
          btn.appendChild(ic);
        }
        const txt = document.createElement("span");
        renderColoredTextInto(txt, node.label || node.name, "#ffffff");
        btn.appendChild(txt);
        btn.addEventListener("click", () => {
          this.engine?.submitDialog(dialog, node.name, collectValues());
        });
        card.appendChild(btn);
      } else if (node.kind === "item_picker") {
        const wrap = document.createElement("div");
        wrap.className = "field";
        const lbl = document.createElement("label");
        lbl.textContent = node.label;
        const sel = document.createElement("select");
        sel.className = "gt-input";
        for (const inv of this.currentInventory) {
          if (inv.itemId === ITEM_ID.FIST || inv.itemId === ITEM_ID.WRENCH) continue;
          const opt = document.createElement("option");
          opt.value = String(inv.itemId);
          const def = this.engine?.items.get(inv.itemId);
          opt.textContent = `${def?.name ?? `Item ${inv.itemId}`} (${inv.amount})`;
          sel.appendChild(opt);
        }
        const pickBtn = document.createElement("button");
        pickBtn.type = "button";
        pickBtn.className = "dialog-inline-btn";
        pickBtn.textContent = `Confirm ${node.label}`;
        pickBtn.addEventListener("click", () => {
          const vals = collectValues();
          vals[node.name] = sel.value || "0";
          this.engine?.submitDialog(dialog, node.name, vals);
        });
        wrap.append(lbl, sel, pickBtn);
        card.appendChild(wrap);
      }
    }

    const footer = document.createElement("div");
    footer.className = "dialog-btn-row";

    if (dialog.cancelLabel || dialog.quickExit || !dialog.submitLabel) {
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "gt-btn secondary";
      cancelBtn.textContent = dialog.cancelLabel || "Close";
      cancelBtn.addEventListener("click", () => this.showDialog(null));
      footer.appendChild(cancelBtn);
    }

    if (dialog.submitLabel) {
      const okBtn = document.createElement("button");
      okBtn.type = "submit";
      okBtn.className = "gt-btn";
      okBtn.textContent = dialog.submitLabel;
      footer.appendChild(okBtn);
    }

    card.addEventListener("submit", (e) => {
      e.preventDefault();
      if (dialog.name) {
        this.engine?.submitDialog(dialog, "", collectValues());
      } else {
        this.showDialog(null);
      }
    });

    card.appendChild(footer);
    this.dialogBackdropEl.appendChild(card);
    this.dialogBackdropEl.classList.remove("hidden");
  }

  public isTextInputFocused(): boolean {
    const el = document.activeElement;
    if (!el) return false;
    const tag = el.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  }

  public isDialogOpen(): boolean {
    return !this.dialogBackdropEl.classList.contains("hidden");
  }

  public selectHotbarIndex(idx: number): void {
    const item = this.currentInventory[idx];
    if (item && this.engine) {
      this.engine.selectItem(item.itemId);
    }
  }

  public toggleBackpack(): void {
    this.backpackOpen = !this.backpackOpen;
    this.backpackEl.classList.toggle("hidden", !this.backpackOpen);
    if (this.backpackOpen) this.renderInventoryUi();
  }

  private setInWorldVisible(visible: boolean): void {
    this.topBarEl.classList.toggle("hidden", !visible);
    this.chatPanelEl.classList.toggle("hidden", !visible);
    this.bottomDockEl.classList.toggle("hidden", !visible);
    this.touchEl.classList.toggle("hidden", !visible || !this.showTouchControls);
  }

  private setAuthError(msg: string): void {
    this.authErrEl.textContent = msg;
    this.authErrEl.classList.toggle("hidden", !msg);
  }

  private setAuthMode(mode: "login" | "register"): void {
    this.authMode = mode;
    this.authLoginTab.classList.toggle("active", mode === "login");
    this.authRegTab.classList.toggle("active", mode === "register");
    this.authConfirmWrap.classList.toggle("hidden", mode === "login");
    this.authSubmitBtn.textContent = mode === "login" ? "Login & Play" : "Create GrowID";
    this.setAuthError("");
  }

  private updateMetaPills(meta: ServerMeta): void {
    this.authMetaRow.textContent = "";
    const pills = [
      `items.dat v${meta.items.version}`,
      `${meta.items.count.toLocaleString()} items`,
      `${meta.onlinePlayers} online`,
      "APK + Web Cross-Play",
    ];
    for (const label of pills) {
      const span = document.createElement("span");
      span.className = "meta-pill";
      span.textContent = label;
      this.authMetaRow.appendChild(span);
    }
  }

  private renderInventoryUi(): void {
    this.iconCanvases.length = 0;
    this.hotbarEl.textContent = "";

    const selectedDef = this.engine?.items.get(this.currentSelected);
    const selectedEntry = this.currentInventory.find((i) => i.itemId === this.currentSelected);
    this.selectedLabelEl.textContent = selectedDef
      ? `${selectedDef.name}${selectedEntry && selectedEntry.itemId !== ITEM_ID.FIST && selectedEntry.itemId !== ITEM_ID.WRENCH ? ` ×${selectedEntry.amount}` : ""}`
      : "Fist";

    const maxHotbar = window.innerWidth < 560 ? 6 : 9;
    const hotbarItems = this.currentInventory.slice(0, maxHotbar);
    // Keep currently selected item visible in the hotbar if chosen from backpack.
    if (
      selectedEntry &&
      !hotbarItems.some((entry) => entry.itemId === selectedEntry.itemId) &&
      hotbarItems.length > 0
    ) {
      hotbarItems[hotbarItems.length - 1] = selectedEntry;
    }

    hotbarItems.forEach((entry, index) => {
      this.hotbarEl.appendChild(this.createSlotButton(entry, index + 1));
    });

    const bagBtn = document.createElement("button");
    bagBtn.type = "button";
    bagBtn.className = `inv-slot ${this.backpackOpen ? "selected" : ""}`;
    bagBtn.title = "Open Backpack (B)";
    bagBtn.textContent = "Bag";
    bagBtn.style.color = "#bae6fd";
    bagBtn.style.fontWeight = "800";
    bagBtn.style.fontSize = "11px";
    bagBtn.addEventListener("click", () => this.toggleBackpack());
    this.hotbarEl.appendChild(bagBtn);

    if (this.backpackOpen) {
      this.backpackGridEl.textContent = "";
      const query = this.backpackSearchEl.value.trim().toLowerCase();
      for (const entry of this.currentInventory) {
        const def = this.engine?.items.get(entry.itemId);
        if (query && !(def?.name ?? "").toLowerCase().includes(query)) continue;
        this.backpackGridEl.appendChild(this.createSlotButton(entry));
      }

      this.backpackInfoEl.textContent = `${this.currentInventory.length}/${this.currentMaxSlots} slots · ${selectedDef?.name ?? "None"}`;
      const isTool = this.currentSelected === ITEM_ID.FIST || this.currentSelected === ITEM_ID.WRENCH;
      const canActivate =
        selectedDef?.type === ACTION_TYPE.CLOTHES ||
        selectedDef?.type === ACTION_TYPE.ANCES ||
        selectedDef?.type === ACTION_TYPE.CONSUMABLE ||
        selectedDef?.type === ACTION_TYPE.LOCK;
      this.backpackEquipBtn.disabled = !canActivate;
      this.backpackEquipBtn.textContent = selectedEntry?.equipped
        ? "Unequip"
        : selectedDef?.type === ACTION_TYPE.CLOTHES || selectedDef?.type === ACTION_TYPE.ANCES
          ? "Equip"
          : "Use";
      this.backpackDropBtn.disabled = isTool;
      this.backpackTrashBtn.disabled = isTool;
    }
  }

  private createSlotButton(entry: InventoryEntry, hotkey?: number): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "inv-slot";
    if (entry.itemId === this.currentSelected) btn.classList.add("selected");
    if (entry.equipped) btn.classList.add("equipped");

    const def = this.engine?.items.get(entry.itemId);
    btn.title = `${def?.name ?? `Item ${entry.itemId}`} (${entry.amount})`;

    const ic = document.createElement("canvas");
    ic.width = 32;
    ic.height = 32;
    this.engine?.renderer.drawItemIconToCanvas(ic, entry.itemId);
    this.iconCanvases.push({ canvas: ic, itemId: entry.itemId });
    btn.appendChild(ic);

    if (hotkey !== undefined && hotkey <= 9) {
      const hk = document.createElement("span");
      hk.className = "hotkey";
      hk.textContent = String(hotkey);
      btn.appendChild(hk);
    }

    if (entry.itemId !== ITEM_ID.FIST && entry.itemId !== ITEM_ID.WRENCH) {
      const qty = document.createElement("span");
      qty.className = "qty";
      qty.textContent = String(entry.amount);
      btn.appendChild(qty);
    }

    btn.addEventListener("click", () => {
      this.engine?.audio.unlock();
      if (this.currentSelected === entry.itemId) {
        const type = def?.type;
        if (type === ACTION_TYPE.CLOTHES || type === ACTION_TYPE.ANCES) {
          this.engine?.activateItem(entry.itemId);
          return;
        }
      }
      this.engine?.selectItem(entry.itemId);
    });

    return btn;
  }

  private redrawVisibleIcons(): void {
    if (!this.engine) return;
    for (const entry of this.iconCanvases) {
      this.engine.renderer.drawItemIconToCanvas(entry.canvas, entry.itemId);
    }
  }

  private bindTouchHold(btn: HTMLButtonElement, onChange: (down: boolean) => void): void {
    const down = (e: PointerEvent) => {
      e.preventDefault();
      this.engine?.audio.unlock();
      btn.setPointerCapture(e.pointerId);
      btn.classList.add("pressed");
      onChange(true);
    };
    const up = (e: PointerEvent) => {
      e.preventDefault();
      btn.classList.remove("pressed");
      onChange(false);
    };
    btn.addEventListener("pointerdown", down);
    btn.addEventListener("pointerup", up);
    btn.addEventListener("pointercancel", up);
  }

  private buildDom(): void {
    this.root.textContent = "";

    // 1. Boot overlay
    this.bootEl = document.createElement("div");
    this.bootEl.className = "center-overlay";
    const bootCard = document.createElement("div");
    bootCard.className = "gt-card";
    bootCard.style.textAlign = "center";
    const spin = document.createElement("div");
    spin.className = "spinner";
    const bootTitle = document.createElement("h1");
    bootTitle.className = "brand-title";
    bootTitle.textContent = "GrowServer Web";
    this.bootTextEl = document.createElement("p");
    this.bootTextEl.className = "brand-sub";
    this.bootTextEl.textContent = "Loading game data...";
    bootCard.append(spin, bootTitle, this.bootTextEl);
    this.bootEl.appendChild(bootCard);

    // 2. Auth overlay
    this.authEl = document.createElement("div");
    this.authEl.className = "center-overlay hidden";
    const authCard = document.createElement("div");
    authCard.className = "gt-card";

    const h1 = document.createElement("h1");
    h1.className = "brand-title";
    h1.textContent = "GrowServer";
    const sub = document.createElement("p");
    sub.className = "brand-sub";
    sub.textContent = "Play in your browser — same worlds & accounts as native APK/PC";

    const tabs = document.createElement("div");
    tabs.className = "tab-row";
    this.authLoginTab = document.createElement("button");
    this.authLoginTab.type = "button";
    this.authLoginTab.className = "tab-btn active";
    this.authLoginTab.textContent = "Login";
    this.authLoginTab.addEventListener("click", () => this.setAuthMode("login"));

    this.authRegTab = document.createElement("button");
    this.authRegTab.type = "button";
    this.authRegTab.className = "tab-btn";
    this.authRegTab.textContent = "Register";
    this.authRegTab.addEventListener("click", () => this.setAuthMode("register"));
    tabs.append(this.authLoginTab, this.authRegTab);

    this.authErrEl = document.createElement("div");
    this.authErrEl.className = "error-box hidden";

    const form = document.createElement("form");
    const fId = document.createElement("div");
    fId.className = "field";
    const lId = document.createElement("label");
    lId.textContent = "GrowID";
    this.authGrowIdInput = document.createElement("input");
    this.authGrowIdInput.className = "gt-input";
    this.authGrowIdInput.placeholder = "3–18 letters, numbers, or _";
    this.authGrowIdInput.autocomplete = "username";
    this.authGrowIdInput.maxLength = 18;
    this.authGrowIdInput.required = true;
    fId.append(lId, this.authGrowIdInput);

    const fPw = document.createElement("div");
    fPw.className = "field";
    const lPw = document.createElement("label");
    lPw.textContent = "Password";
    this.authPassInput = document.createElement("input");
    this.authPassInput.type = "password";
    this.authPassInput.className = "gt-input";
    this.authPassInput.placeholder = "At least 6 characters";
    this.authPassInput.autocomplete = "current-password";
    this.authPassInput.maxLength = 128;
    this.authPassInput.required = true;
    fPw.append(lPw, this.authPassInput);

    this.authConfirmWrap = document.createElement("div");
    this.authConfirmWrap.className = "field hidden";
    const lCf = document.createElement("label");
    lCf.textContent = "Confirm Password";
    this.authConfirmInput = document.createElement("input");
    this.authConfirmInput.type = "password";
    this.authConfirmInput.className = "gt-input";
    this.authConfirmInput.placeholder = "Repeat your password";
    this.authConfirmInput.autocomplete = "new-password";
    this.authConfirmInput.maxLength = 128;
    this.authConfirmWrap.append(lCf, this.authConfirmInput);

    this.authSubmitBtn = document.createElement("button");
    this.authSubmitBtn.type = "submit";
    this.authSubmitBtn.className = "gt-btn full";
    this.authSubmitBtn.textContent = "Login & Play";

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      this.engine?.audio.unlock();
      this.setAuthError("");
      this.authSubmitBtn.disabled = true;
      try {
        const id = this.authGrowIdInput.value.trim();
        const pw = this.authPassInput.value;
        if (this.authMode === "login") {
          await this.authHandlers.onLogin(id, pw);
        } else {
          await this.authHandlers.onRegister(id, pw, this.authConfirmInput.value);
        }
      } catch (err) {
        this.setAuthError(err instanceof Error ? err.message : "Authentication failed.");
      } finally {
        this.authSubmitBtn.disabled = false;
      }
    });

    form.append(fId, fPw, this.authConfirmWrap, this.authSubmitBtn);
    this.authMetaRow = document.createElement("div");
    this.authMetaRow.className = "meta-pill-row";
    authCard.append(h1, sub, tabs, this.authErrEl, form, this.authMetaRow);
    this.authEl.appendChild(authCard);

    // 3. World Select Lobby
    this.lobbyEl = document.createElement("div");
    this.lobbyEl.className = "center-overlay hidden";
    const lobbyCard = document.createElement("div");
    lobbyCard.className = "gt-card wide";

    const lHead = document.createElement("div");
    lHead.className = "lobby-header";
    const lUserWrap = document.createElement("div");
    lUserWrap.className = "lobby-user";
    lUserWrap.textContent = "GrowID: ";
    this.lobbyUserEl = document.createElement("strong");
    lUserWrap.appendChild(this.lobbyUserEl);
    this.lobbyStatusEl = document.createElement("span");
    this.lobbyStatusEl.className = "meta-pill";
    this.lobbyStatusEl.textContent = "Connecting...";
    const lLogout = document.createElement("button");
    lLogout.type = "button";
    lLogout.className = "gt-btn secondary";
    lLogout.textContent = "Logout";
    lLogout.addEventListener("click", () => void this.authHandlers.onLogout());
    lHead.append(lUserWrap, this.lobbyStatusEl, lLogout);

    const lTitle = document.createElement("h2");
    lTitle.className = "brand-title";
    lTitle.style.fontSize = "22px";
    lTitle.style.marginBottom = "12px";
    lTitle.textContent = "Select a World";

    const joinForm = document.createElement("form");
    joinForm.className = "world-join-row";
    this.lobbyWorldInput = document.createElement("input");
    this.lobbyWorldInput.className = "gt-input";
    this.lobbyWorldInput.placeholder = "Enter world name (e.g. START)";
    this.lobbyWorldInput.maxLength = 24;
    this.lobbyWorldInput.value = "START";
    const joinBtn = document.createElement("button");
    joinBtn.type = "submit";
    joinBtn.className = "gt-btn";
    joinBtn.textContent = "Enter World";
    joinForm.addEventListener("submit", (e) => {
      e.preventDefault();
      this.engine?.audio.unlock();
      this.engine?.joinWorld(this.lobbyWorldInput.value);
    });
    joinForm.append(this.lobbyWorldInput, joinBtn);

    const secLbl = document.createElement("div");
    secLbl.className = "section-label";
    secLbl.textContent = "Active & Recommended Worlds";

    this.lobbyWorldGrid = document.createElement("div");
    this.lobbyWorldGrid.className = "world-grid";

    const hint = document.createElement("div");
    hint.className = "controls-hint";
    hint.textContent = "Desktop: A/D or Arrows to move · W/Space to jump · Click tile to punch/place · Enter to chat · B for backpack · Scroll to zoom";

    lobbyCard.append(lHead, lTitle, joinForm, secLbl, this.lobbyWorldGrid, hint);
    this.lobbyEl.appendChild(lobbyCard);

    // 4. Top In-World HUD Bar
    this.topBarEl = document.createElement("div");
    this.topBarEl.className = "top-bar hidden";

    const leftGrp = document.createElement("div");
    leftGrp.className = "hud-group interactive";
    this.worldNameChip = document.createElement("span");
    this.worldNameChip.className = "hud-chip";
    this.worldPlayersChip = document.createElement("span");
    this.worldPlayersChip.className = "hud-chip";
    this.worldPlayersChip.textContent = "1 here";
    this.gemsChip = document.createElement("span");
    this.gemsChip.className = "hud-chip gems";
    this.gemsChip.textContent = "0 Gems";
    this.pingChip = document.createElement("span");
    this.pingChip.className = "hud-chip ping";
    this.pingChip.textContent = "-- ms";
    leftGrp.append(this.worldNameChip, this.worldPlayersChip, this.gemsChip, this.pingChip);

    const rightGrp = document.createElement("div");
    rightGrp.className = "hud-group interactive";
    const zoomOutBtn = this.makeHudBtn("−", () => this.engine?.renderer.adjustZoom(-0.2));
    const zoomInBtn = this.makeHudBtn("+", () => this.engine?.renderer.adjustZoom(0.2));
    const chatToggleBtn = this.makeHudBtn("Chat", () => {
      this.chatCollapsed = !this.chatCollapsed;
      this.chatMessagesEl.classList.toggle("collapsed", this.chatCollapsed);
    });
    const doorBtn = this.makeHudBtn("Door", () => this.engine?.tryEnterDoorAtFeet());
    const respawnBtn = this.makeHudBtn("Respawn", () => this.engine?.requestRespawn());
    const profileBtn = this.makeHudBtn("Profile", () => this.engine?.openSelfProfile());
    this.muteBtn = this.makeHudBtn("SFX: On", () => {
      if (!this.engine) return;
      this.engine.audio.unlock();
      const muted = this.engine.audio.toggleMute();
      this.muteBtn.textContent = muted ? "SFX: Off" : "SFX: On";
    });
    this.touchToggleBtn = this.makeHudBtn("Pad", () => {
      this.showTouchControls = !this.showTouchControls;
      this.touchToggleBtn.classList.toggle("active", this.showTouchControls);
      this.touchEl.classList.toggle("hidden", !this.inWorld || !this.showTouchControls);
    });
    this.touchToggleBtn.classList.toggle("active", this.showTouchControls);
    const exitWorldBtn = this.makeHudBtn("Worlds", () => this.engine?.leaveWorld());
    const logoutBtn = this.makeHudBtn("Logout", () => void this.authHandlers.onLogout());
    rightGrp.append(
      zoomOutBtn,
      zoomInBtn,
      chatToggleBtn,
      doorBtn,
      respawnBtn,
      profileBtn,
      this.muteBtn,
      this.touchToggleBtn,
      exitWorldBtn,
      logoutBtn,
    );

    this.topBarEl.append(leftGrp, rightGrp);

    // 5. Status banner
    this.statusBannerEl = document.createElement("div");
    this.statusBannerEl.className = "status-banner hidden";

    // 6. Chat Console
    this.chatPanelEl = document.createElement("div");
    this.chatPanelEl.className = "chat-panel hidden";
    this.chatMessagesEl = document.createElement("div");
    this.chatMessagesEl.className = "chat-messages";

    const chatForm = document.createElement("form");
    chatForm.className = "chat-form";
    this.chatInputEl = document.createElement("input");
    this.chatInputEl.className = "gt-input";
    this.chatInputEl.placeholder = "Press Enter to chat or type /help...";
    this.chatInputEl.maxLength = 120;
    const chatSendBtn = document.createElement("button");
    chatSendBtn.type = "submit";
    chatSendBtn.className = "gt-btn";
    chatSendBtn.textContent = "Send";
    chatForm.addEventListener("submit", (e) => {
      e.preventDefault();
      this.engine?.audio.unlock();
      const msg = this.chatInputEl.value.trim();
      if (msg) {
        this.engine?.sendChat(msg);
        this.chatInputEl.value = "";
      }
      this.chatInputEl.blur();
    });
    chatForm.append(this.chatInputEl, chatSendBtn);
    this.chatPanelEl.append(this.chatMessagesEl, chatForm);

    // 7. Bottom Dock (Backpack Drawer + Selected Item + Hotbar)
    this.bottomDockEl = document.createElement("div");
    this.bottomDockEl.className = "bottom-dock hidden";

    this.backpackEl = document.createElement("div");
    this.backpackEl.className = "backpack-drawer interactive hidden";
    const bpHead = document.createElement("div");
    bpHead.className = "backpack-head";
    this.backpackSearchEl = document.createElement("input");
    this.backpackSearchEl.className = "gt-input";
    this.backpackSearchEl.placeholder = "Search backpack items...";
    this.backpackSearchEl.addEventListener("input", () => this.renderInventoryUi());
    const bpClose = document.createElement("button");
    bpClose.type = "button";
    bpClose.className = "gt-btn secondary";
    bpClose.textContent = "Close";
    bpClose.addEventListener("click", () => this.toggleBackpack());
    bpHead.append(this.backpackSearchEl, bpClose);

    this.backpackGridEl = document.createElement("div");
    this.backpackGridEl.className = "backpack-grid";

    const bpAct = document.createElement("div");
    bpAct.className = "backpack-actions";
    this.backpackInfoEl = document.createElement("span");
    const bpBtns = document.createElement("div");
    bpBtns.className = "hud-group";
    this.backpackEquipBtn = document.createElement("button");
    this.backpackEquipBtn.type = "button";
    this.backpackEquipBtn.className = "gt-btn";
    this.backpackEquipBtn.textContent = "Equip";
    this.backpackEquipBtn.addEventListener("click", () => {
      this.engine?.activateItem(this.currentSelected);
    });
    this.backpackDropBtn = document.createElement("button");
    this.backpackDropBtn.type = "button";
    this.backpackDropBtn.className = "gt-btn secondary";
    this.backpackDropBtn.textContent = "Drop";
    this.backpackDropBtn.addEventListener("click", () => {
      this.engine?.dropItem(this.currentSelected);
    });
    this.backpackTrashBtn = document.createElement("button");
    this.backpackTrashBtn.type = "button";
    this.backpackTrashBtn.className = "gt-btn danger";
    this.backpackTrashBtn.textContent = "Trash";
    this.backpackTrashBtn.addEventListener("click", () => {
      this.engine?.trashItem(this.currentSelected);
    });
    bpBtns.append(this.backpackEquipBtn, this.backpackDropBtn, this.backpackTrashBtn);
    bpAct.append(this.backpackInfoEl, bpBtns);
    this.backpackEl.append(bpHead, this.backpackGridEl, bpAct);

    this.selectedLabelEl = document.createElement("div");
    this.selectedLabelEl.className = "selected-item-label";
    this.selectedLabelEl.textContent = "Fist";

    this.hotbarEl = document.createElement("div");
    this.hotbarEl.className = "hotbar interactive";

    this.bottomDockEl.append(this.backpackEl, this.selectedLabelEl, this.hotbarEl);

    // 8. Mobile Touch Controls
    this.touchEl = document.createElement("div");
    this.touchEl.className = "touch-controls hidden";

    const dpad = document.createElement("div");
    dpad.className = "touch-cluster";
    const leftBtn = document.createElement("button");
    leftBtn.type = "button";
    leftBtn.className = "touch-btn";
    leftBtn.textContent = "◀";
    this.bindTouchHold(leftBtn, (d) => {
      if (this.engine) this.engine.input.left = d;
    });
    const rightBtn = document.createElement("button");
    rightBtn.type = "button";
    rightBtn.className = "touch-btn";
    rightBtn.textContent = "▶";
    this.bindTouchHold(rightBtn, (d) => {
      if (this.engine) this.engine.input.right = d;
    });
    dpad.append(leftBtn, rightBtn);

    const actions = document.createElement("div");
    actions.className = "touch-cluster";
    const actBtn = document.createElement("button");
    actBtn.type = "button";
    actBtn.className = "touch-btn action";
    actBtn.textContent = "USE";
    this.bindTouchHold(actBtn, (d) => {
      if (this.engine) this.engine.input.punchHeld = d;
    });
    const jumpBtn = document.createElement("button");
    jumpBtn.type = "button";
    jumpBtn.className = "touch-btn";
    jumpBtn.textContent = "▲";
    this.bindTouchHold(jumpBtn, (d) => {
      if (!this.engine) return;
      if (d && !this.engine.input.jumpHeld) this.engine.input.jumpPressed = true;
      this.engine.input.jumpHeld = d;
    });
    actions.append(actBtn, jumpBtn);
    this.touchEl.append(dpad, actions);

    // 9. Dialog Modal
    this.dialogBackdropEl = document.createElement("div");
    this.dialogBackdropEl.className = "dialog-backdrop hidden";

    this.root.append(
      this.topBarEl,
      this.statusBannerEl,
      this.chatPanelEl,
      this.touchEl,
      this.bottomDockEl,
      this.lobbyEl,
      this.authEl,
      this.bootEl,
      this.dialogBackdropEl,
    );
  }

  private makeHudBtn(label: string, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "hud-icon-btn";
    btn.textContent = label;
    btn.addEventListener("click", onClick);
    return btn;
  }
}
