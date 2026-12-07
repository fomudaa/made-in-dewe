import "./style.css";
import { GrowtopiaCdnAssetProvider } from "./assets/provider";
import { GameEngine } from "./game/engine";
import { ItemDatabase } from "./game/items";
import {
  apiCheckSession,
  apiLogin,
  apiLogout,
  apiRegister,
  fetchServerMeta,
  loadStoredToken,
  saveStoredToken,
} from "./net/api";
import { GameHud } from "./ui/hud";

async function bootstrap(): Promise<void> {
  const canvas = document.getElementById("game-canvas") as HTMLCanvasElement | null;
  const hudRoot = document.getElementById("hud-root");
  if (!canvas || !hudRoot) {
    throw new Error("Missing #game-canvas or #hud-root element");
  }

  let engine: GameEngine | null = null;
  let activeToken: string | null = null;

  const hud = new GameHud(hudRoot, {
    async onLogin(growId, password) {
      const session = await apiLogin(growId, password);
      activeToken = session.sessionToken;
      saveStoredToken(activeToken);
      hud.showLobby(session);
      engine?.startSession(session);
    },
    async onRegister(growId, password, confirmPassword) {
      const session = await apiRegister(growId, password, confirmPassword);
      activeToken = session.sessionToken;
      saveStoredToken(activeToken);
      hud.showLobby(session);
      engine?.startSession(session);
    },
    async onLogout() {
      const tok = activeToken;
      activeToken = null;
      saveStoredToken(null);
      engine?.endSession();
      if (tok) await apiLogout(tok);
      hud.showAuth();
    },
  });

  hud.showBoot("Connecting to GrowServer...");

  let meta;
  try {
    meta = await fetchServerMeta();
  } catch (err) {
    hud.showBoot(
      `Unable to reach GrowServer API (${err instanceof Error ? err.message : String(err)}). Ensure WEB_CLIENT=1 is running and reload.`,
    );
    return;
  }

  const items = new ItemDatabase();
  try {
    await items.loadFromServer(meta, (stage) => hud.showBoot(stage));
  } catch (err) {
    hud.showBoot(
      `Failed to load items.dat (${err instanceof Error ? err.message : String(err)}). Please reload.`,
    );
    return;
  }

  // Swappable AssetProvider: currently loads real Growtopia v5.62 .rttex & audio from /cdn/growtopia.
  const assetProvider = new GrowtopiaCdnAssetProvider(meta.cdnBase, meta.items.modifiedHash);

  engine = new GameEngine(canvas, meta, items, assetProvider, {
    onStatus: (status, detail) => hud.updateStatus(status, detail),
    onRtt: (rtt) => hud.updateRtt(rtt),
    onAuthFailed: (reason) => {
      activeToken = null;
      saveStoredToken(null);
      hud.showAuth(reason);
    },
    onWorldMenu: (entries) => hud.updateWorldMenu(entries),
    onWorldChanged: (world) => hud.updateWorld(world),
    onInventoryChanged: (list, maxSlots, selected) => hud.updateInventory(list, maxSlots, selected),
    onGemsChanged: (gems) => hud.updateGems(gems),
    onChat: (messages) => hud.updateChat(messages),
    onDialog: (dialog) => hud.showDialog(dialog),
    onPlayerCountChanged: (count) => hud.updatePlayerCount(count),
  });

  hud.attachEngine(engine, meta);
  bindInput(canvas, engine, hud);
  engine.startLoop();

  window.addEventListener("resize", () => engine?.renderer.resize());

  // Attempt automatic session resume when a stored token exists.
  const saved = loadStoredToken();
  if (saved) {
    hud.showBoot("Resuming saved session...");
    const valid = await apiCheckSession(saved);
    if (valid) {
      activeToken = valid.sessionToken;
      hud.showLobby(valid);
      engine.startSession(valid);
      return;
    }
    saveStoredToken(null);
  }

  hud.showAuth();
}

function bindInput(canvas: HTMLCanvasElement, engine: GameEngine, hud: GameHud): void {
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (hud.isDialogOpen()) {
        hud.showDialog(null);
        return;
      }
      if (hud.isTextInputFocused()) {
        (document.activeElement as HTMLElement | null)?.blur();
        return;
      }
    }

    if (e.key === "Enter" && engine.world && !hud.isDialogOpen() && !hud.isTextInputFocused()) {
      e.preventDefault();
      hud.chatInputEl.focus();
      return;
    }

    if (hud.isTextInputFocused() || hud.isDialogOpen()) return;
    engine.audio.unlock();

    switch (e.code) {
      case "KeyA":
      case "ArrowLeft":
        engine.input.left = true;
        break;
      case "KeyD":
      case "ArrowRight":
        engine.input.right = true;
        break;
      case "KeyW":
      case "ArrowUp":
        engine.input.up = true;
        if (!engine.input.jumpHeld) engine.input.jumpPressed = true;
        engine.input.jumpHeld = true;
        break;
      case "KeyS":
      case "ArrowDown":
        engine.input.down = true;
        break;
      case "Space":
        e.preventDefault();
        if (!engine.input.jumpHeld) engine.input.jumpPressed = true;
        engine.input.jumpHeld = true;
        break;
      case "KeyE":
        engine.tryEnterDoorAtFeet();
        break;
      case "KeyF":
        engine.input.punchHeld = true;
        break;
      case "KeyB":
      case "Tab":
        e.preventDefault();
        hud.toggleBackpack();
        break;
      case "Digit1":
      case "Digit2":
      case "Digit3":
      case "Digit4":
      case "Digit5":
      case "Digit6":
      case "Digit7":
      case "Digit8":
      case "Digit9": {
        const idx = Number.parseInt(e.code.slice(5), 10) - 1;
        hud.selectHotbarIndex(idx);
        break;
      }
      default:
        break;
    }
  });

  window.addEventListener("keyup", (e) => {
    switch (e.code) {
      case "KeyA":
      case "ArrowLeft":
        engine.input.left = false;
        break;
      case "KeyD":
      case "ArrowRight":
        engine.input.right = false;
        break;
      case "KeyW":
      case "ArrowUp":
        engine.input.up = false;
        engine.input.jumpHeld = false;
        break;
      case "KeyS":
      case "ArrowDown":
        engine.input.down = false;
        break;
      case "Space":
        engine.input.jumpHeld = false;
        break;
      case "KeyF":
        engine.input.punchHeld = false;
        break;
      default:
        break;
    }
  });

  window.addEventListener("blur", () => {
    engine.input.left = false;
    engine.input.right = false;
    engine.input.up = false;
    engine.input.down = false;
    engine.input.jumpHeld = false;
    engine.input.jumpPressed = false;
    engine.input.punchHeld = false;
    engine.input.pointerDown = false;
  });

  // Pointer (mouse & direct canvas touch-tap) to punch / place / wrench tiles
  let activePointerId: number | null = null;
  let lastTapTime = 0;
  let lastTapTile = "";

  canvas.addEventListener("pointerdown", (e) => {
    if (!engine.world || hud.isDialogOpen()) return;
    if (e.button === 2) return;
    engine.audio.unlock();
    activePointerId = e.pointerId;
    canvas.setPointerCapture(e.pointerId);
    engine.input.pointerX = e.clientX;
    engine.input.pointerY = e.clientY;
    engine.input.pointerDown = true;

    const hit = engine.renderer.screenToWorld(e.clientX, e.clientY);
    const key = `${hit.tx},${hit.ty}`;
    const now = performance.now();
    const isDoubleTap = key === lastTapTile && now - lastTapTime < 340;
    lastTapTile = key;
    lastTapTime = now;
    engine.interactAtTile(hit.tx, hit.ty, isDoubleTap);
  });

  canvas.addEventListener("pointermove", (e) => {
    engine.input.pointerX = e.clientX;
    engine.input.pointerY = e.clientY;
  });

  const endPointer = (e: PointerEvent) => {
    if (activePointerId === e.pointerId) {
      activePointerId = null;
      engine.input.pointerDown = false;
    }
  };
  canvas.addEventListener("pointerup", endPointer);
  canvas.addEventListener("pointercancel", endPointer);
  canvas.addEventListener("pointerleave", () => {
    if (activePointerId === null) {
      engine.input.pointerX = null;
      engine.input.pointerY = null;
    }
  });

  canvas.addEventListener("contextmenu", (e) => e.preventDefault());

  canvas.addEventListener(
    "wheel",
    (e) => {
      if (!engine.world) return;
      e.preventDefault();
      engine.renderer.adjustZoom(e.deltaY < 0 ? 0.14 : -0.14);
    },
    { passive: false },
  );
}

void bootstrap();
