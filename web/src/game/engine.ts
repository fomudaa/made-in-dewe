import { SoundManager } from "../assets/audio";
import type { AssetProvider } from "../assets/provider";
import type { AuthSession, ServerMeta } from "../net/api";
import { GrowWebSocketClient, type ConnectionStatus } from "../net/client";
import { BinaryReader } from "../protocol/binary";
import {
  ACTION_TYPE,
  ITEM_ID,
  PACKET_TYPE,
  TANK_FLAG_FACING_LEFT,
  TANK_FLAG_JUMP,
  TANK_FLAG_ON_SOLID,
  TANK_FLAG_PUNCH,
  TANK_PACKET_TYPE,
  TILE_FLAGS,
  TILE_SIZE,
} from "../protocol/constants";
import {
  parseDialogMarkup,
  parseWorldSelectMenu,
  type ParsedDialog,
  type WorldMenuEntry,
} from "../protocol/dialog-parser";
import { parseStoreRequest, type ParsedStorePage } from "../protocol/store-parser";
import {
  decodeVariantList,
  parsePipeText,
  type IncomingPacket,
  type ParsedVariantList,
  type TankPacket,
} from "../protocol/packets";
import { parseWorldMapData, readSingleTile } from "../protocol/world-parser";
import type { ItemDatabase } from "./items";
import {
  DEFAULT_GRAVITY,
  DEFAULT_JUMP_SPEED,
  DEFAULT_RUN_SPEED,
  PLAYER_HEIGHT,
  PLAYER_WIDTH,
  stepLocalPhysics,
} from "./physics";
import { WorldRenderer } from "./renderer";
import {
  createDefaultClothes,
  type AvatarEntity,
  type ChatChannel,
  type ChatMessage,
  type InputState,
  type InventoryEntry,
  type TalkBubble,
  type WorldState,
} from "./types";

export interface EngineCallbacks {
  onStatus: (status: ConnectionStatus, detail?: string) => void;
  onRtt: (rttMs: number) => void;
  onAuthFailed: (reason: string) => void;
  onWorldMenu: (entries: WorldMenuEntry[]) => void;
  onWorldChanged: (world: WorldState | null) => void;
  onInventoryChanged: (items: InventoryEntry[], maxSlots: number, selectedItem: number) => void;
  onGemsChanged: (gems: number) => void;
  onChat: (messages: readonly ChatMessage[]) => void;
  onDialog: (dialog: ParsedDialog | null) => void;
  onStore?: (store: ParsedStorePage | null) => void;
  onTextOverlay?: (text: string) => void;
  onLocalAvatarChanged?: (avatar: AvatarEntity | null) => void;
  onHealthChanged?: (hearts: number, maxHearts: number) => void;
  onFps?: (fps: number) => void;
  onPlayerCountChanged: (inWorld: number) => void;
}

const FIXED_DT = 1 / 60;
const STATE_SEND_INTERVAL_MS = 55;
const ACTION_REPEAT_INTERVAL_MS = 185;
const COLLECT_RADIUS_PX = 34;

/** Core client simulation coordinating binary WS state, fixed-timestep physics, SFX, and 2D Canvas rendering. */
export class GameEngine {
  public readonly ws: GrowWebSocketClient;
  public readonly audio: SoundManager;
  public readonly renderer: WorldRenderer;

  public world: WorldState | null = null;
  public readonly avatars = new Map<number, AvatarEntity>();
  public localNetID = -1;
  public gems = 0;
  public maxInventorySlots = 16;
  public readonly inventory = new Map<number, InventoryEntry>();
  public selectedItem: number = ITEM_ID.FIST;

  public readonly input: InputState = {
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

  private readonly chatLog: ChatMessage[] = [];
  private chatSeq = 1;
  private readonly bubbles: TalkBubble[] = [];
  private readonly pendingCollect = new Map<number, number>();
  private worldMenuEntries: WorldMenuEntry[] = [];
  private lastWorldName = "";
  private activeSession: AuthSession | null = null;
  private rafId: number | null = null;
  private lastFrameMs = 0;
  private accumulator = 0;
  private lastStateSentMs = 0;
  private lastSentX = -9999;
  private lastSentY = -9999;
  private lastSentFlags = 0;
  private lastActionMs = 0;
  private lastHazardMs = 0;
  private health = 10;
  private readonly maxHealth = 10;
  private lastHealMs = 0;
  private fpsFrames = 0;
  private fpsLastMs = 0;
  private enteredGameSent = false;

  constructor(
    canvas: HTMLCanvasElement,
    public readonly meta: ServerMeta,
    public readonly items: ItemDatabase,
    public readonly assets: AssetProvider,
    private readonly cb: EngineCallbacks,
  ) {
    this.audio = new SoundManager(assets);
    this.renderer = new WorldRenderer(canvas, assets, items);
    this.ws = new GrowWebSocketClient({
      onStatus: (status, detail) => {
        if (status === "reconnecting") {
          this.enteredGameSent = false;
        }
        this.cb.onStatus(status, detail);
      },
      onPacket: (packet) => this.handlePacket(packet),
      onRtt: (rtt) => this.cb.onRtt(rtt),
      onAuthFailed: (reason) => this.cb.onAuthFailed(reason),
    });

    // Ensure essential lobby/world sprites begin downloading immediately.
    void this.assets.prefetch([
      "game/tiles_page1.rttex",
      "game/seed.rttex",
      "game/pickup_box.rttex",
      "game/player_body_only.rttex",
      "game/player_head.rttex",
      "game/player_eyes.rttex",
      "game/player_arm.rttex",
      "game/cloud.rttex",
      "game/sun.rttex",
      "game/hills1_growtopia.rttex",
      "game/hills2_growtopia.rttex",
      "game/hills3_growtopia.rttex",
    ]);
  }

  public startLoop(): void {
    if (this.rafId !== null) return;
    this.lastFrameMs = performance.now();
    this.fpsLastMs = this.lastFrameMs;
    this.fpsFrames = 0;
    const tick = (now: number) => {
      const dt = Math.min(0.1, Math.max(0, (now - this.lastFrameMs) / 1000));
      this.lastFrameMs = now;
      this.accumulator += dt;

      while (this.accumulator >= FIXED_DT) {
        this.fixedUpdate(FIXED_DT, now);
        this.accumulator -= FIXED_DT;
      }

      if (this.health < this.maxHealth && now - this.lastHazardMs > 3000 && now - this.lastHealMs > 1800) {
        this.health = Math.min(this.maxHealth, this.health + 1);
        this.lastHealMs = now;
        this.cb.onHealthChanged?.(this.health, this.maxHealth);
      }

      this.render(now);
      this.fpsFrames++;
      if (now - this.fpsLastMs >= 1000) {
        const fps = Math.round((this.fpsFrames * 1000) / Math.max(1, now - this.fpsLastMs));
        this.fpsFrames = 0;
        this.fpsLastMs = now;
        this.cb.onFps?.(fps);
      }
      this.rafId = window.requestAnimationFrame(tick);
    };
    this.rafId = window.requestAnimationFrame(tick);
  }

  public stopLoop(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  public startSession(session: AuthSession): void {
    this.activeSession = session;
    this.gems = session.player.gems;
    this.enteredGameSent = false;
    this.world = null;
    this.avatars.clear();
    this.localNetID = -1;
    this.cb.onGemsChanged(this.gems);
    this.cb.onWorldChanged(null);
    this.ws.connect(session.sessionToken, session.wsPath || this.meta.wsPath, this.meta.protocol);
  }

  public endSession(): void {
    this.activeSession = null;
    this.lastWorldName = "";
    this.enteredGameSent = false;
    this.world = null;
    this.avatars.clear();
    this.inventory.clear();
    this.localNetID = -1;
    this.ws.disconnect();
    this.cb.onWorldChanged(null);
    this.cb.onDialog(null);
  }

  public getLocalAvatar(): AvatarEntity | null {
    return this.localNetID >= 0 ? (this.avatars.get(this.localNetID) ?? null) : null;
  }

  public joinWorld(worldName: string): void {
    const clean = worldName.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!clean) {
      this.pushLocalChat("`4Please enter a valid alphanumeric world name.``");
      return;
    }
    this.lastWorldName = clean;
    this.cb.onDialog(null);
    this.ws.sendAction("action|join_request", `name|${clean}`, "invitedWorld|0");
  }

  public leaveWorld(): void {
    if (!this.world) return;
    this.lastWorldName = "";
    this.ws.sendAction("action|quit_to_exit");
    this.world = null;
    this.avatars.clear();
    this.localNetID = -1;
    this.bubbles.length = 0;
    this.cb.onWorldChanged(null);
    this.cb.onWorldMenu(this.worldMenuEntries);
  }

  public sendChat(rawText: string): void {
    const text = rawText.replace(/[\r\n\0]/g, "").trim();
    if (!text) return;
    this.ws.sendAction("action|input", `text|${text}`);
  }

  public requestRespawn(): void {
    if (!this.world) return;
    this.ws.sendAction("action|respawn");
  }

  public selectItem(itemId: number): void {
    if (itemId !== ITEM_ID.FIST && itemId !== ITEM_ID.WRENCH && !this.inventory.has(itemId)) {
      itemId = ITEM_ID.FIST;
    }
    this.selectedItem = itemId;
    const local = this.getLocalAvatar();
    if (local) {
      local.selectedItem = itemId;
      this.ws.sendTank({
        type: TANK_PACKET_TYPE.SET_ICON_STATE,
        netID: local.netID,
        itemID: itemId,
        flags: local.facingLeft ? TANK_FLAG_FACING_LEFT : 0,
      });
    }
    this.emitInventory();
  }

  /** Equips/unequips clothing, converts locks, or uses a consumable from backpack. */
  public activateItem(itemId: number): void {
    const def = this.items.get(itemId);
    if (!def || !this.inventory.has(itemId)) return;
    this.ws.sendTank({
      type: TANK_PACKET_TYPE.ITEM_ACTIVATE_REQUEST,
      itemID: itemId,
    });
  }

  public dropItem(itemId: number): void {
    if (itemId === ITEM_ID.FIST || itemId === ITEM_ID.WRENCH) return;
    this.ws.sendAction("action|drop", `itemID|${itemId}`);
  }

  public trashItem(itemId: number): void {
    if (itemId === ITEM_ID.FIST || itemId === ITEM_ID.WRENCH) return;
    this.ws.sendAction("action|trash", `itemID|${itemId}`);
  }

  public openSelfProfile(): void {
    const local = this.getLocalAvatar();
    this.ws.sendAction("action|wrench", `netid|${local?.netID ?? 0}`);
  }

  public wrenchPlayer(netId: number): void {
    this.ws.sendAction("action|wrench", `netid|${netId}`);
  }

  public openStore(): void {
    this.ws.sendAction("action|store");
  }

  public sendStoreBuy(itemButton: string, selection?: string): void {
    if (selection !== undefined) {
      // Official Growtopia strips the trailing `_menu` suffix from `add_tab_button` IDs
      // (e.g. `locks_menu` -> `locks`, matching GrowServer's `STORE_TAB_BUTTONS`).
      const tabKey = itemButton.replace(/_menu$/, "");
      this.ws.sendAction("action|storenavigate", `item|${tabKey}`, `selection|${selection}`);
    } else {
      this.ws.sendAction("action|buy", `item|${itemButton}`);
    }
  }

  public closeStore(): void {
    this.ws.sendAction("action|killstore");
    this.cb.onStore?.(null);
  }

  public sendItemInfo(itemId: number): void {
    this.ws.sendAction("action|info", `itemID|${itemId}`);
  }

  public sendSetSkin(colorUint32: number): void {
    const u = colorUint32 >>> 0;
    this.ws.sendAction("action|setSkin", `color|${u}`);
    const local = this.getLocalAvatar();
    if (local) {
      local.skinColor = u;
      this.cb.onLocalAvatarChanged?.(local);
    }
  }

  public sendGoHome(): void {
    this.ws.sendAction("action|gohomeworld");
  }

  public getPlayersInWorld(): AvatarEntity[] {
    return Array.from(this.avatars.values()).sort((a, b) => (a.isLocal ? -1 : b.isLocal ? 1 : a.rawName.localeCompare(b.rawName)));
  }

  public getWorldMenuEntries(): WorldMenuEntry[] {
    return this.worldMenuEntries;
  }

  public submitDialog(dialog: ParsedDialog, buttonClicked: string, values: Record<string, string>): void {
    const lines = ["action|dialog_return", `dialog_name|${dialog.name}`];
    for (const emb of dialog.embedded) {
      lines.push(`${emb.key}|${emb.value}`);
    }
    if (buttonClicked) {
      lines.push(`buttonClicked|${buttonClicked}`);
    }
    for (const [k, v] of Object.entries(values)) {
      lines.push(`${k}|${v.replace(/[\r\n\0]/g, "")}`);
    }
    this.ws.sendAction(...lines);
    this.cb.onDialog(null);
  }

  /** Interacts with a specific tile using the currently selected item (or double-tapped door). */
  public interactAtTile(tx: number, ty: number, forceDoor = false): void {
    const world = this.world;
    const local = this.getLocalAvatar();
    if (!world || !local) return;
    if (tx < 0 || ty < 0 || tx >= world.width || ty >= world.height) return;

    const tile = world.tiles[tx + ty * world.width];
    if (!tile) return;

    // Entering a door / portal when pressing W/Up or tapping a door directly with Fist.
    const fgDef = tile.fg ? this.items.get(tile.fg) : undefined;
    if (
      forceDoor &&
      fgDef &&
      (fgDef.type === ACTION_TYPE.DOOR || fgDef.type === ACTION_TYPE.MAIN_DOOR || fgDef.type === ACTION_TYPE.PORTAL)
    ) {
      this.ws.sendTank({
        type: TANK_PACKET_TYPE.TILE_ACTIVATE_REQUEST,
        tileX: tx,
        tileY: ty,
        posX: local.x,
        posY: local.y,
      });
      return;
    }

    // Wrenching an avatar opens profile / player dialog.
    if (this.selectedItem === ITEM_ID.WRENCH) {
      for (const av of this.avatars.values()) {
        const atx = Math.floor((av.x + PLAYER_WIDTH * 0.5) / TILE_SIZE);
        const aty = Math.floor((av.y + PLAYER_HEIGHT * 0.5) / TILE_SIZE);
        if (atx === tx && aty === ty) {
          this.ws.sendAction("action|wrench", `netid|${av.netID}`);
          return;
        }
      }
    }

    if (!this.isTileInRange(local, tx, ty, this.selectedItem)) return;

    const tileCenterX = tx * TILE_SIZE + TILE_SIZE * 0.5;
    local.facingLeft = tileCenterX < local.x + PLAYER_WIDTH * 0.5;
    local.punchTimer = 0.16;
    local.punchTileX = tx;
    local.punchTileY = ty;

    this.ws.sendTank({
      type: TANK_PACKET_TYPE.TILE_CHANGE_REQUEST,
      netID: local.netID,
      itemID: this.selectedItem,
      tileX: tx,
      tileY: ty,
      posX: local.x,
      posY: local.y,
      flags: (local.facingLeft ? TANK_FLAG_FACING_LEFT : 0) | TANK_FLAG_PUNCH,
    });

    if (this.selectedItem === ITEM_ID.FIST) {
      this.audio.play("audio/punch_locked.wav", 0, 0.25);
    }
  }

  /** Attempts to enter a door the local player is currently standing on. */
  public tryEnterDoorAtFeet(): void {
    const local = this.getLocalAvatar();
    const world = this.world;
    if (!local || !world) return;
    const tx = Math.floor((local.x + PLAYER_WIDTH * 0.5) / TILE_SIZE);
    const ty = Math.floor((local.y + PLAYER_HEIGHT * 0.5) / TILE_SIZE);
    this.interactAtTile(tx, ty, true);
  }

  private isTileInRange(local: AvatarEntity, tx: number, ty: number, itemId: number): boolean {
    const ptx = (local.x + PLAYER_WIDTH * 0.5) / TILE_SIZE;
    const pty = (local.y + PLAYER_HEIGHT * 0.5) / TILE_SIZE;
    const maxRange = itemId === ITEM_ID.FIST ? local.punchRange : local.buildRange;
    return Math.hypot(tx + 0.5 - ptx, ty + 0.5 - pty) <= maxRange + 0.75;
  }

  private fixedUpdate(dt: number, nowMs: number): void {
    const world = this.world;
    const local = this.getLocalAvatar();

    // Animate & interpolate remote avatars
    for (const av of this.avatars.values()) {
      if (av.punchTimer > 0) av.punchTimer = Math.max(0, av.punchTimer - dt);
      if (av.isLocal) continue;
      const dx = av.targetX - av.x;
      const dy = av.targetY - av.y;
      if (Math.hypot(dx, dy) > 256) {
        av.x = av.targetX;
        av.y = av.targetY;
      } else {
        av.x += dx * 0.32;
        av.y += dy * 0.32;
      }
      if (Math.abs(dx) > 0.6) {
        av.walkPhase += dt * 11;
      } else {
        av.walkPhase = 0;
      }
    }

    if (!world || !local) {
      this.input.jumpPressed = false;
      return;
    }

    const res = stepLocalPhysics(local, world, this.items, this.input, dt);
    this.input.jumpPressed = false;

    if (res.jumped) this.audio.play("audio/jump.wav", 0, 0.35);
    if (res.bounced) this.audio.play("audio/boing.wav", 0, 0.45);
    if (res.hitHazard && nowMs - this.lastHazardMs > 1200) {
      this.lastHazardMs = nowMs;
      this.health = Math.max(0, this.health - 3);
      this.cb.onHealthChanged?.(this.health, this.maxHealth);
      this.audio.play("audio/hurt.wav", 0, 0.45);
      if (this.health <= 0) {
        this.health = this.maxHealth;
        this.cb.onHealthChanged?.(this.health, this.maxHealth);
      }
      this.requestRespawn();
    }

    // Keyboard / mobile hold-to-punch in facing direction
    if (this.input.punchHeld && nowMs - this.lastActionMs >= ACTION_REPEAT_INTERVAL_MS) {
      this.lastActionMs = nowMs;
      const baseTx = Math.floor((local.x + PLAYER_WIDTH * 0.5) / TILE_SIZE);
      const baseTy = Math.floor((local.y + PLAYER_HEIGHT * 0.5) / TILE_SIZE);
      let dx = local.facingLeft ? -1 : 1;
      let dy = 0;
      if (this.input.up) {
        dx = 0;
        dy = -1;
      } else if (this.input.down) {
        dx = 0;
        dy = 1;
      }
      this.interactAtTile(baseTx + dx, baseTy + dy);
    }

    // Pointer hold-to-punch / place on hovered world tile
    if (
      this.input.pointerDown &&
      this.input.pointerX !== null &&
      this.input.pointerY !== null &&
      nowMs - this.lastActionMs >= ACTION_REPEAT_INTERVAL_MS
    ) {
      this.lastActionMs = nowMs;
      const hit = this.renderer.screenToWorld(this.input.pointerX, this.input.pointerY);
      this.interactAtTile(hit.tx, hit.ty);
    }

    // Auto-collect dropped objects within pickup range
    const cx = local.x + PLAYER_WIDTH * 0.5;
    const cy = local.y + PLAYER_HEIGHT * 0.5;
    for (const drop of world.drops.values()) {
      const dist = Math.hypot(drop.x + 8 - cx, drop.y + 8 - cy);
      if (dist <= COLLECT_RADIUS_PX) {
        const lastTry = this.pendingCollect.get(drop.uid) ?? 0;
        if (nowMs - lastTry > 450) {
          this.pendingCollect.set(drop.uid, nowMs);
          this.ws.sendTank({
            type: TANK_PACKET_TYPE.ITEM_ACTIVATE_OBJECT_REQUEST,
            itemID: drop.uid,
            posX: local.x,
            posY: local.y,
          });
        }
      }
    }

    // Stream authoritative movement STATE packets at <= ~18 Hz when moving or flags change
    const stateFlags =
      (local.facingLeft ? TANK_FLAG_FACING_LEFT : 0) |
      (local.onGround ? TANK_FLAG_ON_SOLID : 0) |
      (res.jumped ? TANK_FLAG_JUMP : 0);

    const movedEnough = Math.abs(local.x - this.lastSentX) > 0.8 || Math.abs(local.y - this.lastSentY) > 0.8;
    const flagsChanged = stateFlags !== this.lastSentFlags;
    if ((movedEnough || flagsChanged) && nowMs - this.lastStateSentMs >= STATE_SEND_INTERVAL_MS) {
      this.lastStateSentMs = nowMs;
      this.lastSentX = local.x;
      this.lastSentY = local.y;
      this.lastSentFlags = stateFlags;
      this.ws.sendTank({
        type: TANK_PACKET_TYPE.STATE,
        netID: local.netID,
        flags: stateFlags,
        posX: local.x,
        posY: local.y,
        speedX: local.vx,
        speedY: local.vy,
        tileX: -1,
        tileY: -1,
      });
    }

    // Prune expired talk bubbles
    while (this.bubbles.length > 0 && this.bubbles[0]!.expiresAt <= nowMs) {
      this.bubbles.shift();
    }
  }

  private render(nowMs: number): void {
    if (!this.world) {
      this.renderer.renderLobbyBackdrop(nowMs);
      return;
    }

    const local = this.getLocalAvatar();
    let hoverTile: { tx: number; ty: number; inRange: boolean } | null = null;
    if (local && this.input.pointerX !== null && this.input.pointerY !== null) {
      const hit = this.renderer.screenToWorld(this.input.pointerX, this.input.pointerY);
      hoverTile = {
        tx: hit.tx,
        ty: hit.ty,
        inRange: this.isTileInRange(local, hit.tx, hit.ty, this.selectedItem),
      };
    }

    this.renderer.renderWorld(this.world, this.avatars.values(), local, this.bubbles, hoverTile, nowMs);
  }

  private handlePacket(packet: IncomingPacket): void {
    if (packet.kind === "text") {
      const action = packet.map.get("action")?.[0];
      if (action === "play_sfx") {
        const file = packet.map.get("file")?.[0] ?? "";
        const delayMs = Number.parseInt(packet.map.get("delayMS")?.[0] ?? "0", 10) || 0;
        if (file) this.audio.play(file, delayMs);
      } else if (action === "log") {
        const msg = packet.map.get("msg")?.[0];
        if (msg) this.pushLocalChat(msg);
      }
      return;
    }

    if (packet.kind !== "tank") return;
    const tank = packet.tank;

    switch (tank.type) {
      case TANK_PACKET_TYPE.CALL_FUNCTION: {
        const variant = decodeVariantList(tank);
        if (variant) this.handleVariant(variant);
        break;
      }
      case TANK_PACKET_TYPE.SEND_MAP_DATA: {
        const parsed = parseWorldMapData(tank.extraData);
        this.world = parsed;
        this.avatars.clear();
        this.localNetID = -1;
        this.pendingCollect.clear();
        this.bubbles.length = 0;
        this.prefetchWorldTextures(parsed);
        this.cb.onWorldChanged(parsed);
        this.cb.onPlayerCountChanged(0);
        break;
      }
      case TANK_PACKET_TYPE.SEND_TILE_UPDATE_DATA: {
        if (!this.world || tank.extraData.byteLength < 8) break;
        const { tileX, tileY } = tank;
        if (tileX < 0 || tileY < 0 || tileX >= this.world.width || tileY >= this.world.height) break;
        const reader = new BinaryReader(tank.extraData);
        const updated = readSingleTile(reader, tileX, tileY, this.world.version);
        this.world.tiles[tileX + tileY * this.world.width] = updated;
        this.prefetchTileTextures(updated.fg, updated.bg);
        break;
      }
      case TANK_PACKET_TYPE.TILE_CHANGE_REQUEST: {
        this.handleTileChangeEcho(tank);
        break;
      }
      case TANK_PACKET_TYPE.TILE_APPLY_DAMAGE: {
        if (!this.world) break;
        const idx = tank.tileX + tank.tileY * this.world.width;
        const cell = this.world.tiles[idx];
        if (!cell) break;
        const now = performance.now();
        if (cell.damageResetAt <= now) cell.damage = 0;
        // GrowServer PUNCH_DAMAGE = 6 hits-per-unit byte convention (6 -> 1 hit).
        cell.damage += Math.max(0.25, tank.itemID / 6);
        const def = this.items.get(cell.fg || cell.bg);
        cell.damageResetAt = now + (def?.resetStateAfter ?? 4) * 1000;
        const puncher = this.avatars.get(tank.netID);
        if (puncher && !puncher.isLocal) {
          puncher.punchTimer = 0.16;
          puncher.punchTileX = tank.tileX;
          puncher.punchTileY = tank.tileY;
        }
        this.renderer.spawnTileParticles(tank.tileX, tank.tileY, "#e5cba3", 5);
        this.audio.play("audio/tile_hit.wav", 0, 0.35);
        break;
      }
      case TANK_PACKET_TYPE.STATE: {
        const av = this.avatars.get(tank.netID);
        if (!av || av.isLocal) break;
        av.targetX = tank.posX;
        av.targetY = tank.posY;
        av.vx = tank.speedX;
        av.vy = tank.speedY;
        av.facingLeft = (tank.flags & TANK_FLAG_FACING_LEFT) !== 0;
        av.onGround = (tank.flags & TANK_FLAG_ON_SOLID) !== 0;
        if ((tank.flags & TANK_FLAG_PUNCH) !== 0) {
          av.punchTimer = 0.16;
        }
        break;
      }
      case TANK_PACKET_TYPE.SET_ICON_STATE: {
        const av = this.avatars.get(tank.netID);
        if (av && !av.isLocal) av.selectedItem = tank.itemID;
        break;
      }
      case TANK_PACKET_TYPE.SEND_INVENTORY_STATE: {
        this.parseInventoryState(tank.extraData);
        break;
      }
      case TANK_PACKET_TYPE.MODIFY_ITEM_INVENTORY: {
        const removed = tank.jumpCount;
        const added = tank.buildRange;
        if (added > 0) this.adjustLocalInventory(tank.itemID, added);
        if (removed > 0) this.adjustLocalInventory(tank.itemID, -removed);
        break;
      }
      case TANK_PACKET_TYPE.ITEM_CHANGE_OBJECT: {
        this.handleItemChangeObject(tank);
        break;
      }
      case TANK_PACKET_TYPE.SET_CHARACTER_STATE: {
        const av = this.avatars.get(tank.netID);
        if (!av) break;
        av.charFlags = tank.itemID;
        if (tank.speedX > 40 && tank.speedX < 1200) av.maxSpeed = tank.speedX;
        if ((tank.speedY > 100 && tank.speedY < 3000) || (tank.speedY < 0 && tank.speedY > -1000)) {
          av.gravity = tank.speedY;
        }
        if (tank.buildRange > 0) av.buildRange = Math.max(2, tank.buildRange - 126 > 0 ? tank.buildRange - 126 : 3);
        if (tank.jumpCount > 0) av.punchRange = Math.max(2, tank.jumpCount - 126 > 0 ? tank.jumpCount - 126 : 3);
        break;
      }
      case TANK_PACKET_TYPE.SEND_TILE_TREE_STATE: {
        if (!this.world) break;
        const cell = this.world.tiles[tank.tileX + tank.tileY * this.world.width];
        if (cell) {
          cell.fg = 0;
          delete cell.tree;
          cell.flags &= TILE_FLAGS.LOCKED | TILE_FLAGS.WATER;
        }
        break;
      }
      default:
        break;
    }
  }

  private handleTileChangeEcho(tank: TankPacket): void {
    const world = this.world;
    if (!world) return;
    if (tank.tileX < 0 || tank.tileY < 0 || tank.tileX >= world.width || tank.tileY >= world.height) return;
    const cell = world.tiles[tank.tileX + tank.tileY * world.width]!;

    if (tank.itemID === ITEM_ID.FIST) {
      // Block destroyed
      if (cell.fg !== 0) cell.fg = 0;
      else cell.bg = 0;
      cell.damage = 0;
      cell.damageResetAt = 0;
      cell.flags &= TILE_FLAGS.LOCKED | TILE_FLAGS.WATER;
      delete cell.label;
      delete cell.tree;
      delete cell.displayedItem;
      delete cell.vendingItem;
      this.audio.play("audio/tile_destroyed.wav", 0, 0.45);
      return;
    }

    if (tank.itemID === 0) {
      cell.fg = 0;
      return;
    }

    const def = this.items.get(tank.itemID);
    if (!def) return;
    if (def.type === ACTION_TYPE.BACKGROUND) {
      cell.bg = tank.itemID;
      if (cell.fg === 0) cell.damage = 0;
    } else {
      cell.fg = tank.itemID;
      cell.damage = 0;
      cell.damageResetAt = 0;
      if ((tank.flags & TANK_FLAG_FACING_LEFT) !== 0) {
        cell.flags |= TILE_FLAGS.FLIPPED;
      } else {
        cell.flags &= ~TILE_FLAGS.FLIPPED;
      }
      if (def.type === ACTION_TYPE.SEED) {
        cell.tree = { plantedAtMs: Date.now(), fruitCount: 1 };
      }
    }
    this.prefetchTileTextures(cell.fg, cell.bg);
    this.audio.play("audio/place_tile.wav", 0, 0.4);

    // Server relies on the placing client to subtract 1 from backpack when netID echoes localNetID.
    if (tank.netID === this.localNetID && tank.itemID !== ITEM_ID.WRENCH) {
      this.adjustLocalInventory(tank.itemID, -1);
    }
  }

  private handleItemChangeObject(tank: TankPacket): void {
    const world = this.world;
    if (!world) return;

    if (tank.netID === -1) {
      // Spawn new dropped object
      const uid = ++world.lastDropUid;
      const amount = Math.max(1, Math.round(tank.floatVar || 1));
      world.drops.set(uid, {
        uid,
        itemId: tank.itemID,
        x: tank.posX,
        y: tank.posY,
        amount,
      });
      this.prefetchTileTextures(tank.itemID, 0);
      return;
    }

    if (tank.netID === -3) {
      // Merge into existing stack
      const existing = world.drops.get(tank.targetNetID);
      if (existing) {
        existing.amount = Math.max(1, Math.round(tank.floatVar || existing.amount));
        existing.x = tank.posX;
        existing.y = tank.posY;
      }
      return;
    }

    // Collected or removed drop (`tank.itemID` carries drop UID)
    const removed = world.drops.get(tank.itemID);
    world.drops.delete(tank.itemID);
    this.pendingCollect.delete(tank.itemID);
    if (removed && tank.netID === this.localNetID) {
      if (removed.itemId === ITEM_ID.GEMS) {
        this.audio.play("audio/gem_pickup.wav", 0, 0.45);
      } else {
        this.adjustLocalInventory(removed.itemId, removed.amount);
        this.audio.play("audio/pickup.wav", 0, 0.4);
      }
    }
  }

  private handleVariant(variant: ParsedVariantList): void {
    switch (variant.name) {
      case "OnSuperMainStartAcceptLogonHrdxs47254722215a": {
        this.ws.markAuthenticated();
        if (!this.enteredGameSent) {
          this.enteredGameSent = true;
          this.ws.sendText(PACKET_TYPE.GENERIC_TEXT, "action|enter_game");
          // If auto-reconnecting from an active world, rejoin cleanly once lobby responds.
          if (this.lastWorldName) {
            const target = this.lastWorldName;
            window.setTimeout(() => {
              if (!this.world && this.ws.isConnected() && this.lastWorldName === target) {
                this.joinWorld(target);
              }
            }, 300);
          }
        }
        break;
      }
      case "OnConsoleMessage": {
        const msg = typeof variant.args[0] === "string" ? variant.args[0] : "";
        if (msg) this.pushLocalChat(msg);
        break;
      }
      case "OnTalkBubble": {
        const speakerNetId = typeof variant.args[0] === "number" ? variant.args[0] : variant.netID;
        const text = typeof variant.args[1] === "string" ? variant.args[1] : "";
        if (!text) break;
        const now = performance.now();
        // Replace existing bubble from same speaker to keep view uncluttered
        for (let i = this.bubbles.length - 1; i >= 0; i--) {
          if (this.bubbles[i]!.netID === speakerNetId) this.bubbles.splice(i, 1);
        }
        this.bubbles.push({ netID: speakerNetId, text, createdAt: now, expiresAt: now + 4600 });
        break;
      }
      case "OnRequestWorldSelectMenu": {
        const raw = typeof variant.args[0] === "string" ? variant.args[0] : "";
        this.worldMenuEntries = parseWorldSelectMenu(raw);
        this.world = null;
        this.avatars.clear();
        this.localNetID = -1;
        this.cb.onWorldChanged(null);
        this.cb.onWorldMenu(this.worldMenuEntries);
        break;
      }
      case "OnDialogRequest": {
        const raw = typeof variant.args[0] === "string" ? variant.args[0] : "";
        if (!raw) break;
        const parsed = parseDialogMarkup(raw);
        this.cb.onDialog(parsed);
        break;
      }
      case "OnSpawn": {
        const raw = typeof variant.args[0] === "string" ? variant.args[0] : "";
        const data = parsePipeText(raw);
        const netID = Number.parseInt(data.get("netID")?.[0] ?? "-1", 10);
        if (netID < 0) break;
        const userID = Number.parseInt(data.get("userID")?.[0] ?? "0", 10);
        const pos = data.get("posXY") ?? ["0", "0"];
        const x = Number.parseFloat(pos[0] ?? "0") || 0;
        const y = Number.parseFloat(pos[1] ?? "0") || 0;
        const isLocal = data.get("type")?.[0] === "local";
        const name = data.get("name")?.[0] ?? this.activeSession?.player.displayName ?? "Player";
        const invis = data.get("invis")?.[0] === "1";
        const country = (data.get("country")?.[0] ?? "").trim().toLowerCase();

        const avatar: AvatarEntity = {
          netID,
          userID,
          name,
          rawName: name.replace(/`./g, ""),
          isLocal,
          invis,
          x,
          y,
          vx: 0,
          vy: 0,
          targetX: x,
          targetY: y,
          facingLeft: false,
          onGround: false,
          walkPhase: 0,
          punchTimer: 0,
          punchTileX: 0,
          punchTileY: 0,
          skinColor: this.activeSession?.player.skinColor ?? 0x8295c3ff,
          clothes: createDefaultClothes(),
          selectedItem: ITEM_ID.FIST,
          maxSpeed: DEFAULT_RUN_SPEED,
          gravity: DEFAULT_GRAVITY,
          jumpPower: DEFAULT_JUMP_SPEED,
          charFlags: 0,
          jumpsUsed: 0,
          maxJumps: 2,
          buildRange: 3,
          punchRange: 3,
          country,
          emote: "",
          emoteUntil: 0,
        };
        this.avatars.set(netID, avatar);
        if (isLocal) {
          this.localNetID = netID;
          this.renderer.camX = x + PLAYER_WIDTH * 0.5;
          this.renderer.camY = y + PLAYER_HEIGHT * 0.5;
          this.lastSentX = x;
          this.lastSentY = y;
          this.health = this.maxHealth;
          this.cb.onHealthChanged?.(this.health, this.maxHealth);
          this.cb.onLocalAvatarChanged?.(avatar);
        }
        this.cb.onPlayerCountChanged(this.avatars.size);
        break;
      }
      case "OnRemove": {
        const raw = typeof variant.args[0] === "string" ? variant.args[0] : "";
        const data = parsePipeText(raw);
        const netID = Number.parseInt(data.get("netID")?.[0] ?? "-1", 10);
        if (netID >= 0) {
          this.avatars.delete(netID);
          this.cb.onPlayerCountChanged(this.avatars.size);
        }
        break;
      }
      case "OnSetPos": {
        const av = this.avatars.get(variant.netID);
        const vec = variant.args[0];
        if (av && Array.isArray(vec) && vec.length >= 2) {
          av.x = vec[0];
          av.y = vec[1];
          av.targetX = vec[0];
          av.targetY = vec[1];
          av.vx = 0;
          av.vy = 0;
        }
        break;
      }
      case "OnNameChanged": {
        const av = this.avatars.get(variant.netID);
        if (av && typeof variant.args[0] === "string") {
          av.name = variant.args[0];
          av.rawName = av.name.replace(/`./g, "");
          if (av.isLocal) this.cb.onLocalAvatarChanged?.(av);
        }
        break;
      }
      case "OnChangeSkin": {
        const av = this.avatars.get(variant.netID);
        if (av && typeof variant.args[0] === "number") {
          av.skinColor = variant.args[0] >>> 0;
          if (av.isLocal) this.cb.onLocalAvatarChanged?.(av);
        }
        break;
      }
      case "OnCountryState": {
        const av = this.avatars.get(variant.netID);
        if (av && typeof variant.args[0] === "string") {
          av.country = variant.args[0].split("|")[0]?.trim().toLowerCase() ?? "";
        }
        break;
      }
      case "OnAction": {
        const av = this.avatars.get(variant.netID);
        const act = typeof variant.args[0] === "string" ? variant.args[0].trim() : "";
        if (av && act.startsWith("/")) {
          av.emote = act.slice(1).toLowerCase();
          av.emoteUntil = performance.now() + 2600;
        }
        break;
      }
      case "OnStoreRequest": {
        const raw = typeof variant.args[0] === "string" ? variant.args[0] : "";
        if (raw) {
          this.cb.onStore?.(parseStoreRequest(raw));
        }
        break;
      }
      case "OnTextOverlay": {
        const msg = typeof variant.args[0] === "string" ? variant.args[0] : "";
        if (msg) this.cb.onTextOverlay?.(msg);
        break;
      }
      case "OnSetClothing": {
        const av = this.avatars.get(variant.netID);
        if (!av) break;
        const v1 = variant.args[0];
        const v2 = variant.args[1];
        const v3 = variant.args[2];
        const skin = variant.args[3];
        const v4 = variant.args[4];
        if (Array.isArray(v1)) {
          av.clothes.hair = Math.round(v1[0] ?? 0);
          av.clothes.shirt = Math.round(v1[1] ?? 0);
          av.clothes.pants = Math.round(v1[2] ?? 0);
        }
        if (Array.isArray(v2)) {
          av.clothes.feet = Math.round(v2[0] ?? 0);
          av.clothes.face = Math.round(v2[1] ?? 0);
          av.clothes.hand = Math.round(v2[2] ?? 0);
        }
        if (Array.isArray(v3)) {
          av.clothes.back = Math.round(v3[0] ?? 0);
          av.clothes.mask = Math.round(v3[1] ?? 0);
          av.clothes.necklace = Math.round(v3[2] ?? 0);
        }
        if (typeof skin === "number") av.skinColor = skin >>> 0;
        if (Array.isArray(v4)) av.clothes.ances = Math.round(v4[0] ?? 0);

        const toPrefetch: string[] = [];
        for (const id of Object.values(av.clothes)) {
          if (id > 0) {
            const t = this.items.get(id)?.texture;
            if (t) toPrefetch.push(t);
          }
        }
        if (toPrefetch.length > 0) void this.assets.prefetch(toPrefetch);
        if (av.isLocal) this.cb.onLocalAvatarChanged?.(av);
        break;
      }
      case "OnSetBux": {
        if (typeof variant.args[0] === "number") {
          this.gems = Math.max(0, Math.round(variant.args[0]));
          this.cb.onGemsChanged(this.gems);
        }
        break;
      }
      case "OnSetCurrentWeather": {
        if (this.world && typeof variant.args[0] === "number") {
          this.world.weatherId = Math.round(variant.args[0]);
        }
        break;
      }
      case "OnPlayPositioned": {
        const file = typeof variant.args[0] === "string" ? variant.args[0] : "";
        if (file) this.audio.play(file, 0, 0.55);
        break;
      }
      case "OnKilled": {
        this.health = 0;
        this.cb.onHealthChanged?.(this.health, this.maxHealth);
        this.lastHazardMs = performance.now();
        this.audio.play("audio/hurt.wav", 0, 0.5);
        window.setTimeout(() => {
          this.health = this.maxHealth;
          this.cb.onHealthChanged?.(this.health, this.maxHealth);
        }, 700);
        break;
      }
      case "OnFailedToEnterWorld": {
        this.lastWorldName = "";
        break;
      }
      default:
        break;
    }
  }

  private parseInventoryState(extraData: Uint8Array): void {
    if (extraData.byteLength < 7) return;
    const reader = new BinaryReader(extraData);
    reader.readU8(); // version (0x01)
    this.maxInventorySlots = reader.readU32();
    const count = reader.readU16();

    this.inventory.clear();
    const toPrefetch: string[] = [];
    for (let i = 0; i < count && reader.remaining >= 4; i++) {
      const itemId = reader.readU16();
      const packed = reader.readU16();
      const amount = packed & 0xff;
      const equipped = (packed & (1 << 8)) !== 0;
      if (amount > 0) {
        this.inventory.set(itemId, { itemId, amount, equipped });
        const tex = this.items.get(itemId)?.texture;
        if (tex) toPrefetch.push(tex);
      }
    }

    if (!this.inventory.has(this.selectedItem)) {
      this.selectedItem = ITEM_ID.FIST;
    }
    if (toPrefetch.length > 0) void this.assets.prefetch(toPrefetch);
    this.emitInventory();
  }

  private adjustLocalInventory(itemId: number, delta: number): void {
    if (itemId <= 0) return;
    const existing = this.inventory.get(itemId);
    const nextAmount = (existing?.amount ?? 0) + delta;
    if (nextAmount <= 0) {
      if (itemId === ITEM_ID.FIST || itemId === ITEM_ID.WRENCH) return;
      this.inventory.delete(itemId);
      if (this.selectedItem === itemId) this.selectedItem = ITEM_ID.FIST;
    } else {
      this.inventory.set(itemId, {
        itemId,
        amount: Math.min(200, nextAmount),
        equipped: existing?.equipped ?? false,
      });
      const tex = this.items.get(itemId)?.texture;
      if (tex) void this.assets.prefetch([tex]);
    }
    this.emitInventory();
  }

  private emitInventory(): void {
    const list = Array.from(this.inventory.values()).sort((a, b) => {
      if (a.itemId === ITEM_ID.FIST) return -1;
      if (b.itemId === ITEM_ID.FIST) return 1;
      if (a.itemId === ITEM_ID.WRENCH) return -1;
      if (b.itemId === ITEM_ID.WRENCH) return 1;
      return a.itemId - b.itemId;
    });
    this.cb.onInventoryChanged(list, this.maxInventorySlots, this.selectedItem);
  }

  private pushLocalChat(text: string): void {
    const plain = text.replace(/`./g, "");
    let channel: ChatChannel = "system";
    let senderNetID: number | undefined;
    let senderName: string | undefined;
    let senderSkin: number | undefined;
    let senderClothes: AvatarEntity["clothes"] | undefined;

    if (/^CP:|^\[SB\]|^\[SDB\]|>>\s*from\s*\(/i.test(plain) || /Super-?Broadcast/i.test(plain)) {
      channel = "global";
    } else if (/^>>|^\[MSG\]|whispers? to you|^\(from /i.test(plain)) {
      channel = "private";
    } else {
      const chatMatch = /^(?:CP:\d+_PL:\d+_OID:_CT:\[\w+\]_|)\s*(?:<([^>]+)>|\[([^\]]+)\])\s+(.+)$/.exec(plain);
      const rawSpeaker = (chatMatch?.[1] ?? chatMatch?.[2] ?? "").replace(/^\W+|\W+$/g, "").trim();
      if (rawSpeaker && !/^(DEBUG|SYSTEM|SERVER|INFO|WARN|ERROR)$/i.test(rawSpeaker)) {
        channel = "world";
        senderName = rawSpeaker;
        const lower = rawSpeaker.toLowerCase();
        for (const av of this.avatars.values()) {
          const avClean = av.rawName.replace(/^@/, "").trim().toLowerCase();
          if (avClean === lower || lower.endsWith(avClean)) {
            senderNetID = av.netID;
            senderSkin = av.skinColor;
            senderClothes = { ...av.clothes };
            break;
          }
        }
      }
    }

    // Strip internal Growtopia `CP:0_PL:0_OID:_CT:[W]_` console prefix if present
    const cleaned = text.replace(/^CP:\d+_PL:\d+_OID:[^_]*_(?:CT:\[[^\]]+\]_)?/, "");

    this.chatLog.push({
      id: this.chatSeq++,
      text: cleaned,
      timestamp: Date.now(),
      channel,
      senderNetID,
      senderName,
      senderSkin,
      senderClothes,
    });
    if (this.chatLog.length > 150) this.chatLog.shift();
    this.cb.onChat(this.chatLog);
  }

  private prefetchWorldTextures(world: WorldState): void {
    const paths = new Set<string>();
    for (const tile of world.tiles) {
      if (tile.fg > 0) {
        const t = this.items.get(tile.fg)?.texture;
        if (t) paths.add(t);
      }
      if (tile.bg > 0) {
        const t = this.items.get(tile.bg)?.texture;
        if (t) paths.add(t);
      }
    }
    for (const drop of world.drops.values()) {
      const t = this.items.get(drop.itemId)?.texture;
      if (t) paths.add(t);
    }
    if (paths.size > 0) {
      void this.assets.prefetch(Array.from(paths));
    }
  }

  private prefetchTileTextures(fg: number, bg: number): void {
    const paths: string[] = [];
    if (fg > 0) {
      const t = this.items.get(fg)?.texture;
      if (t) paths.push(t);
    }
    if (bg > 0) {
      const t = this.items.get(bg)?.texture;
      if (t) paths.push(t);
    }
    if (paths.length > 0) void this.assets.prefetch(paths);
  }
}
