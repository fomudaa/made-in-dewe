import "./style.css";

import { GrowtopiaCdnAssetProvider } from "./assets/provider";
import { GameEngine } from "./game/engine";
import { ItemDatabase } from "./game/items";
import type { InputState } from "./game/types";
import {
  apiCheckSession,
  apiLogin,
  apiLogout,
  apiRegister,
  fetchServerMeta,
  loadStoredToken,
  saveStoredToken,
  type AuthSession,
} from "./net/api";
import { GameHud } from "./ui/hud";
import type { ClientSettings } from "./ui/settings";
import { installViewportAndKeepaliveGuards } from "./ui/viewport";

async function bootstrap(): Promise<void> {
  installViewportAndKeepaliveGuards();

  const canvas = document.getElementById("game-canvas");
  const uiRoot = document.getElementById("ui-root");
  if (!(canvas instanceof HTMLCanvasElement) || !uiRoot) {
    throw new Error("Missing #game-canvas or #ui-root mount nodes");
  }

  let engine: GameEngine | null = null;
  let activeSession: AuthSession | null = null;

  const applyEngineSettings = (s: ClientSettings): void => {
    if (!engine) return;
    engine.audio.setMuted(s.sfxMuted);
    engine.audio.setVolume(s.sfxVolume / 100);
    engine.renderer.setDprCap(s.dprCap);
  };

  const placeholderInput: InputState = {
    left: false,
    right: false,
    up: false,
    down: false,
    jumpPressed: false,
    jumpHeld: false,
    punchHeld: false,
    pointerX: null,
    pointerY: null,
    pointerDown: false,
  };

  const hudActions = {
    touchInput: placeholderInput,
    onLogin: async (growId: string, password: string) => {
      const session = await apiLogin(growId, password);
      activeSession = session;
      saveStoredToken(session.sessionToken);
      hud.setSession(session);
      hud.showWorldSelect();
      engine?.startSession(session);
    },
    onRegister: async (growId: string, password: string, confirmPassword: string) => {
      const session = await apiRegister(growId, password, confirmPassword);
      activeSession = session;
      saveStoredToken(session.sessionToken);
      hud.setSession(session);
      hud.showWorldSelect();
      engine?.startSession(session);
    },
    onPlayOnline: () => {
      if (!activeSession) return;
      hud.showWorldSelect();
      engine?.startSession(activeSession);
    },
    onLogout: async () => {
      const token = activeSession?.sessionToken ?? loadStoredToken();
      if (token) await apiLogout(token);
      saveStoredToken(null);
      activeSession = null;
      engine?.endSession();
      hud.setSession(null);
      hud.showStartScreen();
    },
    onJoinWorld: (name: string) => engine?.joinWorld(name),
    onLeaveWorld: () => engine?.leaveWorld(),
    onGoHome: () => engine?.sendGoHome(),
    onSendChat: (text: string) => engine?.sendChat(text),
    onSelectItem: (itemId: number) => engine?.selectItem(itemId),
    onUseOrEquipItem: (itemId: number) => engine?.activateItem(itemId),
    onDropItem: (itemId: number) => engine?.dropItem(itemId),
    onTrashItem: (itemId: number) => engine?.trashItem(itemId),
    onItemInfo: (itemId: number) => engine?.sendItemInfo(itemId),
    onRespawn: () => engine?.requestRespawn(),
    onOpenSelfProfile: () => engine?.openSelfProfile(),
    onWrenchPlayer: (netId: number) => engine?.wrenchPlayer(netId),
    onOpenStore: () => engine?.openStore(),
    onStoreBuy: (button: string, selection?: string) => engine?.sendStoreBuy(button, selection),
    onCloseStore: () => engine?.closeStore(),
    onSetSkin: (color: number) => engine?.sendSetSkin(color),
    onDialogSubmit: (dialog: Parameters<GameEngine["submitDialog"]>[0], btn: string, fields: Record<string, string>) =>
      engine?.submitDialog(dialog, btn, fields),
    onDialogDismiss: () => hud.setDialog(null),
    onZoom: (delta: number) => engine?.renderer.adjustZoom(delta),
    onSettingsChanged: (s: ClientSettings) => applyEngineSettings(s),
    getPlayersInWorld: () => engine?.getPlayersInWorld() ?? [],
    getLocalAvatar: () => engine?.getLocalAvatar() ?? null,
    getAudioCaptureStream: () => engine?.audio.getCaptureStream() ?? null,
  };

  const hud = new GameHud(uiRoot, canvas, hudActions);

  try {
    hud.setLoading("Connecting to GrowServer…", 12);
    const meta = await fetchServerMeta();
    hud.setMeta(meta);
    document.title = `${meta.serverName} — Web Client`;

    const assets = new GrowtopiaCdnAssetProvider(meta.cdnBase, meta.items.modifiedHash || meta.items.hash);
    const items = new ItemDatabase();

    hud.setLoading(`Loading ${meta.items.count.toLocaleString()} items (v${meta.items.version})…`, 38);
    await items.loadFromServer(meta, (stage) => {
      if (stage.toLowerCase().includes("decompress")) hud.setLoading(stage, 62);
      else if (stage.toLowerCase().includes("pars")) hud.setLoading(stage, 78);
      else hud.setLoading(stage, 50);
    });

    engine = new GameEngine(canvas, meta, items, assets, {
      onStatus: (status, detail) => hud.setConnectionStatus(status, detail),
      onRtt: (rtt) => hud.setRtt(rtt),
      onAuthFailed: (reason) => {
        saveStoredToken(null);
        activeSession = null;
        hud.setSession(null);
        hud.showStartScreen();
        hud.showToast(`\`4Auth failed: ${reason}`);
      },
      onWorldMenu: (entries) => hud.setWorldMenu(entries),
      onWorldChanged: (world) => hud.setWorld(world),
      onInventoryChanged: (inv, max, sel) => hud.setInventory(inv, max, sel),
      onGemsChanged: (gems) => hud.setGems(gems),
      onChat: (messages) => hud.setChat(messages),
      onDialog: (dialog) => hud.setDialog(dialog),
      onStore: (store) => hud.setStore(store),
      onTextOverlay: (text) => hud.showToast(text),
      onLocalAvatarChanged: (av) => hud.setLocalAvatar(av),
      onHealthChanged: (h, max) => hud.setHealth(h, max),
      onFps: (fps) => hud.setFps(fps),
      onPlayerCountChanged: (count) => hud.setPlayerCount(count),
    });

    // Bind mobile touch buttons directly to engine.input
    hudActions.touchInput = engine.input;

    applyEngineSettings(hud.settings);
    hud.attachRuntime(assets, items, engine.renderer);

    hud.setLoading("Decoding official .rttex graphics…", 90);
    await Promise.race([
      assets.prefetch([
        "interface/large/game_title.rttex",
        "game/tiles_page1.rttex",
        "game/sun.rttex",
        "game/cloud.rttex",
        "game/hills.rttex",
      ]),
      new Promise((r) => window.setTimeout(r, 1500)),
    ]);

    engine.startLoop();

    // Check saved session token (display authentic StartScreen with "Logged in as" badge)
    const stored = loadStoredToken();
    if (stored) {
      hud.setLoading("Checking saved GrowID session…", 96);
      const restored = await apiCheckSession(stored);
      if (restored) {
        activeSession = restored;
        hud.setSession(restored);
      } else {
        saveStoredToken(null);
      }
    }

    hud.setLoading("Ready!", 100);
    hud.showStartScreen();
    hud.hideLoader();

    bindInputEvents(canvas, engine, hud);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    hud.setLoading(`Startup failed: ${msg} — refresh to retry.`);
  }
}

function bindInputEvents(canvas: HTMLCanvasElement, engine: GameEngine, hud: GameHud): void {
  const unlockAudio = () => engine.audio.unlock();
  window.addEventListener("pointerdown", unlockAudio, { passive: true });
  window.addEventListener("keydown", unlockAudio, { passive: true });
  window.addEventListener("resize", () => engine.renderer.resize());

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      hud.handleEscapeKey();
      return;
    }
    if (e.key === "F2") {
      e.preventDefault();
      hud.togglePhotoMode();
      return;
    }
    if (e.key === "F9") {
      e.preventDefault();
      hud.toggleRecording();
      return;
    }
    if (hud.isInputFocused() || hud.hasOpenOverlay()) return;

    if (e.key === "Enter" || e.key === "t" || e.key === "T") {
      if (engine.world) {
        e.preventDefault();
        hud.focusChat();
      }
      return;
    }
    if (e.key === "/") {
      if (engine.world) {
        e.preventDefault();
        hud.focusChat("/");
      }
      return;
    }
    if (e.key === "b" || e.key === "B" || e.key === "i" || e.key === "I") {
      if (engine.world) {
        e.preventDefault();
        hud.toggleInventory();
      }
      return;
    }
    if (e.key === "e" || e.key === "E") {
      if (engine.world) {
        e.preventDefault();
        engine.tryEnterDoorAtFeet();
      }
      return;
    }
    if (e.key >= "1" && e.key <= "9") {
      hud.selectHotbarSlot(Number.parseInt(e.key, 10) - 1);
      return;
    }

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
      case "Space":
        e.preventDefault();
        if (!engine.input.jumpHeld) engine.input.jumpPressed = true;
        engine.input.jumpHeld = true;
        engine.input.up = true;
        break;
      case "KeyS":
      case "ArrowDown":
        engine.input.down = true;
        break;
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
      case "Space":
        engine.input.jumpHeld = false;
        engine.input.up = false;
        break;
      case "KeyS":
      case "ArrowDown":
        engine.input.down = false;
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
    engine.input.punchHeld = false;
    engine.input.pointerDown = false;
  });

  // Pointer tile interaction (click/hold to punch/place/wrench, pinch-to-zoom on touch)
  const activePointers = new Map<number, { x: number; y: number }>();
  let primaryPointerId: number | null = null;
  let lastPinchDist = 0;

  const rectPos = (ev: PointerEvent) => {
    const r = canvas.getBoundingClientRect();
    return { x: ev.clientX - r.left, y: ev.clientY - r.top };
  };

  canvas.addEventListener("pointerdown", (e) => {
    if (e.button === 2) return;
    if (hud.hasOpenOverlay()) return;
    const pos = rectPos(e);
    activePointers.set(e.pointerId, pos);
    canvas.setPointerCapture(e.pointerId);

    if (activePointers.size === 2) {
      const pts = Array.from(activePointers.values());
      lastPinchDist = Math.hypot(pts[0]!.x - pts[1]!.x, pts[0]!.y - pts[1]!.y);
      engine.input.pointerDown = false;
      primaryPointerId = null;
      return;
    }

    primaryPointerId = e.pointerId;
    engine.input.pointerX = pos.x;
    engine.input.pointerY = pos.y;
    engine.input.pointerDown = true;
    const hit = engine.renderer.screenToWorld(pos.x, pos.y);
    engine.interactAtTile(hit.tx, hit.ty);
  });

  canvas.addEventListener("pointermove", (e) => {
    const pos = rectPos(e);
    if (activePointers.has(e.pointerId)) {
      activePointers.set(e.pointerId, pos);
    }
    if (activePointers.size === 2) {
      const pts = Array.from(activePointers.values());
      const dist = Math.hypot(pts[0]!.x - pts[1]!.x, pts[0]!.y - pts[1]!.y);
      if (lastPinchDist > 0) {
        engine.renderer.adjustZoom((dist - lastPinchDist) * 0.006);
      }
      lastPinchDist = dist;
      return;
    }
    engine.input.pointerX = pos.x;
    engine.input.pointerY = pos.y;
  });

  const endPointer = (e: PointerEvent) => {
    activePointers.delete(e.pointerId);
    if (activePointers.size < 2) lastPinchDist = 0;
    if (primaryPointerId === e.pointerId) {
      primaryPointerId = null;
      engine.input.pointerDown = false;
    }
  };
  canvas.addEventListener("pointerup", endPointer);
  canvas.addEventListener("pointercancel", endPointer);
  canvas.addEventListener("pointerleave", () => {
    if (primaryPointerId === null) {
      engine.input.pointerX = null;
      engine.input.pointerY = null;
    }
  });

  canvas.addEventListener(
    "wheel",
    (e) => {
      if (!engine.world || hud.hasOpenOverlay()) return;
      e.preventDefault();
      engine.renderer.adjustZoom(e.deltaY < 0 ? 0.14 : -0.14);
    },
    { passive: false },
  );
}

void bootstrap();
