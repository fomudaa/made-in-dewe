import type { ItemDefinition } from "grow-items";
import type { AssetProvider } from "../assets/provider";
import { parseGrowtopiaColors } from "../protocol/colors";
import { ACTION_TYPE, ITEM_ID, TILE_FLAGS, TILE_SIZE } from "../protocol/constants";
import { getIconSpriteCell, getWorldTileSpriteCell } from "./autotile";
import type { ItemDatabase } from "./items";
import { PLAYER_HEIGHT, PLAYER_WIDTH } from "./physics";
import type { AvatarEntity, TalkBubble, TileCell, WorldState } from "./types";

/** Weather sky gradients keyed by Growtopia weather ID. */
const WEATHER_SKY: Record<number, readonly [string, string, boolean]> = {
  0: ["#64c5ee", "#b8eafc", false], // Sunny clear (default)
  2: ["#0d152c", "#1e325c", true], // Night
  4: ["#ff7d47", "#ffd29d", false], // Sunset / Arid
  5: ["#10203a", "#2b4f74", false], // Rainy
  15: ["#0b0918", "#2d1b4e", true], // Spooky night
  22: ["#2f3b52", "#758aa2", false], // Snowy / Overcast
  41: ["#64c5ee", "#c2effd", false], // Default Sunny alt
};

/** Converts Growtopia packed skinColor (BGRA uint32: 0xBBGGRRAA, e.g. 0x8295c3ff) to RGB. */
function unpackSkinColor(packed: number): [number, number, number] {
  const u = packed >>> 0;
  const b = (u >>> 24) & 0xff;
  const g = (u >>> 16) & 0xff;
  const r = (u >>> 8) & 0xff;
  const a = u & 0xff;
  if (a === 0 || (r === 128 && g === 128 && b === 128)) {
    return [244, 196, 152];
  }
  return [r, g, b];
}

/** Converts Growtopia packed seedColor int32 to CSS hex tint. */
function unpackSeedColor(color: number | undefined): string {
  const u = (color ?? -1) >>> 0;
  const r = (u >>> 8) & 0xff;
  const g = (u >>> 16) & 0xff;
  const b = (u >>> 24) & 0xff;
  return `rgb(${r},${g},${b})`;
}

/**
 * 2D HTML5 Canvas renderer drawing real Growtopia v5.62 `.rttex` textures fetched
 * through the swappable `AssetProvider`. Never fabricates fake sprite textures when
 * a real asset is missing (missing paths are logged once by `AssetProvider`).
 */
export class WorldRenderer {
  public camX = 0;
  public camY = 0;
  public zoom = 1.65;

  private readonly ctx: CanvasRenderingContext2D;
  private width = 1;
  private height = 1;
  private dpr = 1;
  private dprCap: 1 | 2 = 2;
  private readonly particles: Array<{
    x: number;
    y: number;
    vx: number;
    vy: number;
    size: number;
    color: string;
    born: number;
    life: number;
  }> = [];
  private readonly tintCanvas = document.createElement("canvas");
  private readonly tintCtx = this.tintCanvas.getContext("2d")!;
  private readonly skinSpriteCache = new Map<string, HTMLCanvasElement>();

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly assets: AssetProvider,
    private readonly items: ItemDatabase,
  ) {
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error("2D canvas context unavailable");
    this.ctx = ctx;
    this.tintCanvas.width = 64;
    this.tintCanvas.height = 64;
    this.resize();
  }

  public setDprCap(cap: 1 | 2): void {
    if (this.dprCap === cap) return;
    this.dprCap = cap;
    this.resize();
  }

  public spawnTileParticles(tx: number, ty: number, color = "#c8a378", count = 7): void {
    const now = performance.now();
    const cx = tx * TILE_SIZE + TILE_SIZE * 0.5;
    const cy = ty * TILE_SIZE + TILE_SIZE * 0.5;
    for (let i = 0; i < count; i++) {
      const ang = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.7;
      const spd = 45 + Math.random() * 95;
      this.particles.push({
        x: cx + (Math.random() - 0.5) * 12,
        y: cy + (Math.random() - 0.5) * 12,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd - 65,
        size: 2.5 + Math.random() * 3,
        color,
        born: now,
        life: 320 + Math.random() * 240,
      });
    }
    if (this.particles.length > 140) {
      this.particles.splice(0, this.particles.length - 140);
    }
  }

  public resize(): void {
    this.dpr = Math.min(window.devicePixelRatio || 1, this.dprCap);
    this.width = Math.max(1, window.innerWidth);
    this.height = Math.max(1, window.innerHeight);
    this.canvas.width = Math.round(this.width * this.dpr);
    this.canvas.height = Math.round(this.height * this.dpr);
    this.canvas.style.width = `${this.width}px`;
    this.canvas.style.height = `${this.height}px`;
    // Adaptive zoom so phones and desktop monitors both show a comfortable field of view.
    if (this.width < 640) {
      this.zoom = Math.max(1.15, Math.min(1.5, this.width / 360));
    } else if (this.zoom < 1.0) {
      this.zoom = 1.65;
    }
  }

  public adjustZoom(delta: number): void {
    this.zoom = Math.max(0.85, Math.min(3.2, this.zoom + delta));
  }

  /** Converts canvas CSS pixel coordinates into world pixel coordinates. */
  public screenToWorld(sx: number, sy: number): { wx: number; wy: number; tx: number; ty: number } {
    const wx = (sx - this.width * 0.5) / this.zoom + this.camX;
    const wy = (sy - this.height * 0.5) / this.zoom + this.camY;
    return { wx, wy, tx: Math.floor(wx / TILE_SIZE), ty: Math.floor(wy / TILE_SIZE) };
  }

  /** Renders an item's real 32x32 `.rttex` sprite onto a small UI canvas (inventory / dialogs). */
  public drawItemIconToCanvas(target: HTMLCanvasElement, itemId: number): boolean {
    const def = this.items.get(itemId);
    const ctx = target.getContext("2d");
    if (!ctx) return false;
    ctx.clearRect(0, 0, target.width, target.height);
    ctx.imageSmoothingEnabled = false;
    if (!def) return false;

    if (def.type === ACTION_TYPE.SEED) {
      const seedTex = this.assets.getTextureSync("game/seed.rttex");
      if (!seedTex) return false;
      const baseIdx = (def.seedBase ?? 0) % 16;
      const ovIdx = (def.seedOverlay ?? 0) % 16;
      this.drawTintedCell(
        ctx,
        seedTex.source,
        baseIdx * 16,
        0,
        16,
        16,
        target.width * 0.12,
        target.height * 0.12,
        target.width * 0.76,
        target.height * 0.76,
        unpackSeedColor(def.seedColor),
      );
      if (ovIdx > 0) {
        this.drawTintedCell(
          ctx,
          seedTex.source,
          ovIdx * 16,
          16,
          16,
          16,
          target.width * 0.12,
          target.height * 0.12,
          target.width * 0.76,
          target.height * 0.76,
          unpackSeedColor(def.seedOverlayColor),
        );
      }
      return true;
    }

    if (!def.texture) return false;
    const tex = this.assets.getTextureSync(def.texture);
    if (!tex) return false;
    const [cx, cy] = getIconSpriteCell(def);
    const sx = cx * TILE_SIZE;
    const sy = cy * TILE_SIZE;
    if (sx + TILE_SIZE > tex.width || sy + TILE_SIZE > tex.height) return false;
    ctx.drawImage(tex.source, sx, sy, TILE_SIZE, TILE_SIZE, 2, 2, target.width - 4, target.height - 4);
    return true;
  }

  /** Renders a rich scrolling Growtopia horizon (sky, sun, clouds, hills, grass/dirt ground) for Start/Lobby screens. */
  public renderLobbyBackdrop(nowMs: number): void {
    const ctx = this.ctx;
    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.imageSmoothingEnabled = false;
    const scrollX = (nowMs * 0.022) % 4096;
    this.drawSkyAndParallax(0, nowMs, scrollX, 0, 0.025);

    // Classic Growtopia scrolling tiled dirt & grass horizon strip at the bottom
    const tilesTex = this.assets.getTextureSync("game/tiles_page1.rttex");
    const tileDraw = 40;
    const groundRows = 3;
    const groundTop = this.height - groundRows * tileDraw + 8;
    if (tilesTex) {
      const grassDef = this.items.get(2); // Dirt (grass-topped row)
      const rockDef = this.items.get(10); // Rock accent
      const gx = (grassDef?.textureX ?? 8) * TILE_SIZE;
      const gy = (grassDef?.textureY ?? 20) * TILE_SIZE;
      const offset = -((nowMs * 0.028) % tileDraw);
      for (let row = 0; row < groundRows; row++) {
        const sy = row === 0 ? gy : Math.min(tilesTex.height - 32, gy + 32);
        const sx = row === 0 ? Math.min(tilesTex.width - 32, gx + 128) : gx;
        for (let x = offset - tileDraw; x < this.width + tileDraw; x += tileDraw) {
          ctx.drawImage(tilesTex.source, sx, sy, 32, 32, Math.floor(x), Math.floor(groundTop + row * tileDraw), tileDraw, tileDraw);
        }
      }
      if (rockDef && rockDef.texture === "tiles_page1.rttex") {
        const rx = (rockDef.textureX ?? 0) * TILE_SIZE;
        const ry = (rockDef.textureY ?? 0) * TILE_SIZE;
        ctx.globalAlpha = 0.92;
        const rockStep = tileDraw * 9;
        const rockOff = -((nowMs * 0.028) % rockStep);
        for (let x = rockOff; x < this.width + tileDraw; x += rockStep) {
          ctx.drawImage(tilesTex.source, rx, ry, 32, 32, Math.floor(x), Math.floor(groundTop - tileDraw + 2), tileDraw, tileDraw);
        }
        ctx.globalAlpha = 1;
      }
    } else {
      ctx.fillStyle = "#4d9e3f";
      ctx.fillRect(0, groundTop, this.width, 10);
      ctx.fillStyle = "#6e4728";
      ctx.fillRect(0, groundTop + 10, this.width, this.height - groundTop);
    }
    ctx.restore();
  }

  /** Full frame render for an active world. */
  public renderWorld(
    world: WorldState,
    avatars: Iterable<AvatarEntity>,
    localAvatar: AvatarEntity | null,
    bubbles: readonly TalkBubble[],
    hoverTile: { tx: number; ty: number; inRange: boolean } | null,
    nowMs: number,
  ): void {
    // Smooth follow camera clamped to world bounds.
    if (localAvatar) {
      const targetX = localAvatar.x + PLAYER_WIDTH * 0.5;
      const targetY = localAvatar.y + PLAYER_HEIGHT * 0.5 - 12;
      this.camX += (targetX - this.camX) * 0.22;
      this.camY += (targetY - this.camY) * 0.22;
    }

    const worldPxW = world.width * TILE_SIZE;
    const worldPxH = world.height * TILE_SIZE;
    const halfViewW = (this.width * 0.5) / this.zoom;
    const halfViewH = (this.height * 0.5) / this.zoom;

    if (worldPxW > halfViewW * 2) {
      this.camX = Math.max(halfViewW, Math.min(worldPxW - halfViewW, this.camX));
    } else {
      this.camX = worldPxW * 0.5;
    }
    if (worldPxH > halfViewH * 2) {
      this.camY = Math.max(halfViewH, Math.min(worldPxH - halfViewH, this.camY));
    } else {
      this.camY = worldPxH * 0.5;
    }

    const ctx = this.ctx;
    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.imageSmoothingEnabled = false;

    // 1. Sky + sun/moon + clouds + real Growtopia parallax hills.
    this.drawSkyAndParallax(world.weatherId, nowMs, this.camX, this.camY, 1);

    // 2. World camera transform.
    ctx.translate(Math.round(this.width * 0.5), Math.round(this.height * 0.5));
    ctx.scale(this.zoom, this.zoom);
    ctx.translate(-Math.round(this.camX), -Math.round(this.camY));
    ctx.imageSmoothingEnabled = false;

    const minTx = Math.max(0, Math.floor((this.camX - halfViewW) / TILE_SIZE) - 1);
    const maxTx = Math.min(world.width - 1, Math.ceil((this.camX + halfViewW) / TILE_SIZE) + 1);
    const minTy = Math.max(0, Math.floor((this.camY - halfViewH) / TILE_SIZE) - 1);
    const maxTy = Math.min(world.height - 1, Math.ceil((this.camY + halfViewH) / TILE_SIZE) + 1);

    // 3. Background tiles.
    for (let ty = minTy; ty <= maxTy; ty++) {
      const rowOffset = ty * world.width;
      for (let tx = minTx; tx <= maxTx; tx++) {
        const cell = world.tiles[rowOffset + tx]!;
        if (cell.bg > 0) {
          this.drawTile(world, cell, cell.bg, "bg", nowMs);
        }
      }
    }

    // 4. Foreground tiles + water overlay + damage indicators + labels.
    for (let ty = minTy; ty <= maxTy; ty++) {
      const rowOffset = ty * world.width;
      for (let tx = minTx; tx <= maxTx; tx++) {
        const cell = world.tiles[rowOffset + tx]!;
        if (cell.fg > 0) {
          this.drawTile(world, cell, cell.fg, "fg", nowMs);
        }
        if ((cell.flags & TILE_FLAGS.WATER) !== 0) {
          ctx.fillStyle = "rgba(40, 155, 235, 0.34)";
          ctx.fillRect(tx * TILE_SIZE, ty * TILE_SIZE, TILE_SIZE, TILE_SIZE);
        }
        if (cell.damage > 0 && cell.damageResetAt > nowMs) {
          this.drawDamageOverlay(cell);
        }
      }
    }

    // 5. Dropped objects (using real pickup_box.rttex + real item sprite).
    this.drawDrops(world, minTx, maxTx, minTy, maxTy, nowMs);

    // 6. Subtle tile target highlight under cursor / touch aim.
    if (hoverTile && hoverTile.tx >= 0 && hoverTile.ty >= 0 && hoverTile.tx < world.width && hoverTile.ty < world.height) {
      ctx.save();
      ctx.strokeStyle = hoverTile.inRange ? "rgba(255, 240, 120, 0.85)" : "rgba(255, 110, 110, 0.5)";
      ctx.lineWidth = 1.5;
      ctx.strokeRect(hoverTile.tx * TILE_SIZE + 0.75, hoverTile.ty * TILE_SIZE + 0.75, TILE_SIZE - 1.5, TILE_SIZE - 1.5);
      ctx.restore();
    }

    // 7. Avatars (remote first, local on top).
    const sorted = Array.from(avatars).sort((a, b) => (a.isLocal ? 1 : b.isLocal ? -1 : a.netID - b.netID));
    const avatarByNetId = new Map<number, AvatarEntity>();
    for (const av of sorted) {
      avatarByNetId.set(av.netID, av);
      if (av.invis && !av.isLocal) continue;
      this.drawAvatar(av, nowMs);
    }

    // 8. Tile hit / break debris particles.
    if (this.particles.length > 0) {
      this.drawParticles(nowMs);
    }

    // 9. Sign / door labels near local player.
    if (localAvatar) {
      this.drawNearbyLabels(world, localAvatar);
    }

    // 10. Talk bubbles above speakers.
    for (const bubble of bubbles) {
      if (bubble.expiresAt <= nowMs) continue;
      const speaker = avatarByNetId.get(bubble.netID);
      if (!speaker) continue;
      this.drawTalkBubble(speaker, bubble, nowMs);
    }

    ctx.restore();
  }

  private drawParticles(nowMs: number): void {
    const ctx = this.ctx;
    ctx.save();
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i]!;
      const age = nowMs - p.born;
      if (age >= p.life) {
        this.particles.splice(i, 1);
        continue;
      }
      const t = age / 1000;
      const px = p.x + p.vx * t;
      const py = p.y + p.vy * t + 260 * t * t;
      ctx.globalAlpha = Math.max(0, 1 - age / p.life);
      ctx.fillStyle = p.color;
      ctx.fillRect(px - p.size * 0.5, py - p.size * 0.5, p.size, p.size);
    }
    ctx.restore();
  }

  private drawSkyAndParallax(
    weatherId: number,
    nowMs: number,
    camX: number,
    camY: number,
    camScale: number,
  ): void {
    const ctx = this.ctx;
    const [topColor, botColor, isNight] = WEATHER_SKY[weatherId] ?? WEATHER_SKY[0]!;
    const grad = ctx.createLinearGradient(0, 0, 0, this.height);
    grad.addColorStop(0, topColor);
    grad.addColorStop(1, botColor);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, this.width, this.height);

    // Sun or Moon real .rttex texture
    const orbTex = this.assets.getTextureSync(isNight ? "game/moon.rttex" : "game/sun.rttex");
    if (orbTex) {
      const size = Math.min(this.width, this.height) * 0.2;
      ctx.drawImage(orbTex.source, this.width * 0.76, this.height * 0.08, size, size);
    }

    // Drifting real cloud.rttex sprites
    const cloudTex = this.assets.getTextureSync("game/cloud.rttex");
    if (cloudTex) {
      ctx.save();
      ctx.globalAlpha = isNight ? 0.28 : 0.85;
      const drift = (nowMs * 0.014) % (this.width + 320);
      const positions = [
        [0.08, 0.14, 0.72],
        [0.36, 0.09, 0.92],
        [0.64, 0.19, 0.65],
        [0.89, 0.12, 0.8],
      ] as const;
      for (const [fx, fy, sc] of positions) {
        const cw = cloudTex.width * sc;
        const ch = cloudTex.height * sc;
        const rawX = fx * (this.width + 320) + drift - camX * 0.04 * camScale;
        const x = ((rawX % (this.width + 320)) + (this.width + 320)) % (this.width + 320) - 180;
        const y = this.height * fy;
        ctx.drawImage(cloudTex.source, x, y, cw, ch);
      }
      ctx.restore();
    }

    // Layered parallax hills from growserver-cache (hills3 = far, hills2 = mid, hills1 = near)
    const hillLayers = [
      ["game/hills3_growtopia.rttex", 0.05, 0.56, isNight ? 0.45 : 0.85],
      ["game/hills2_growtopia.rttex", 0.1, 0.66, isNight ? 0.55 : 0.92],
      ["game/hills1_growtopia.rttex", 0.18, 0.79, isNight ? 0.65 : 1.0],
    ] as const;

    const vertShift = Math.max(-90, Math.min(90, (camY - 580) * 0.08 * camScale));
    for (const [path, factor, yFrac, alpha] of hillLayers) {
      const tex = this.assets.getTextureSync(path);
      if (!tex) continue;
      ctx.save();
      ctx.globalAlpha = alpha;
      const scale = Math.max(0.55, this.height / 920);
      const dw = tex.width * scale;
      const dh = tex.height * scale;
      const offsetX = -(((camX * factor * camScale + (camScale < 0.5 ? nowMs * 0.015 * factor * 10 : 0)) % dw + dw) % dw);
      const dy = this.height * yFrac - dh * 0.38 - vertShift;
      for (let x = offsetX; x < this.width; x += dw) {
        ctx.drawImage(tex.source, x, dy, dw, dh);
      }
      ctx.restore();
    }
  }

  private drawTile(world: WorldState, cell: TileCell, itemId: number, layer: "fg" | "bg", nowMs: number): void {
    const def = this.items.get(itemId);
    if (!def) return;
    const px = cell.x * TILE_SIZE;
    const py = cell.y * TILE_SIZE;

    // Seed / growing tree tile
    if (layer === "fg" && def.type === ACTION_TYPE.SEED) {
      this.drawSeedTile(cell, def, px, py, nowMs);
      return;
    }

    if (!def.texture) return;
    const tex = this.assets.getTextureSync(def.texture);
    if (!tex) return;

    const [cx, cy] = getWorldTileSpriteCell(world, cell, def, layer);
    const sx = cx * TILE_SIZE;
    const sy = cy * TILE_SIZE;
    if (sx + TILE_SIZE > tex.width || sy + TILE_SIZE > tex.height) return;

    const ctx = this.ctx;
    const flipped = layer === "fg" && (cell.flags & TILE_FLAGS.FLIPPED) !== 0;

    if (flipped) {
      ctx.save();
      ctx.translate(px + TILE_SIZE, py);
      ctx.scale(-1, 1);
      ctx.drawImage(tex.source, sx, sy, TILE_SIZE, TILE_SIZE, 0, 0, TILE_SIZE, TILE_SIZE);
      ctx.restore();
    } else {
      ctx.drawImage(tex.source, sx, sy, TILE_SIZE, TILE_SIZE, px, py, TILE_SIZE, TILE_SIZE);
    }

    // Paint color tints (RED / GREEN / BLUE tile flags)
    const rFlag = (cell.flags & TILE_FLAGS.RED) !== 0;
    const gFlag = (cell.flags & TILE_FLAGS.GREEN) !== 0;
    const bFlag = (cell.flags & TILE_FLAGS.BLUE) !== 0;
    if (layer === "fg" && (rFlag || gFlag || bFlag)) {
      ctx.fillStyle = `rgba(${rFlag ? 255 : 0},${gFlag ? 255 : 0},${bFlag ? 255 : 0},0.25)`;
      ctx.fillRect(px, py, TILE_SIZE, TILE_SIZE);
    }

    // Displayed item inside Display Block / Vending Machine / Magplant
    const shownItem = cell.displayedItem || cell.vendingItem;
    if (layer === "fg" && shownItem && shownItem > 0) {
      const subDef = this.items.get(shownItem);
      if (subDef?.texture) {
        const subTex = this.assets.getTextureSync(subDef.texture);
        if (subTex) {
          const [scx, scy] = getIconSpriteCell(subDef);
          ctx.drawImage(
            subTex.source,
            scx * TILE_SIZE,
            scy * TILE_SIZE,
            TILE_SIZE,
            TILE_SIZE,
            px + 8,
            py + 6,
            16,
            16,
          );
        }
      }
    }
  }

  private drawSeedTile(cell: TileCell, def: ItemDefinition, px: number, py: number, nowMs: number): void {
    const seedTex = this.assets.getTextureSync("game/seed.rttex");
    if (!seedTex) return;
    const growTimeSec = Math.max(1, def.growTime ?? 30);
    const elapsedSec = cell.tree ? Math.max(0, (nowMs - cell.tree.plantedAtMs) / 1000) : growTimeSec;
    const progress = Math.min(1, elapsedSec / growTimeSec);

    const scale = 0.55 + progress * 0.45;
    const dw = TILE_SIZE * scale;
    const dh = TILE_SIZE * scale;
    const dx = px + (TILE_SIZE - dw) * 0.5;
    const dy = py + (TILE_SIZE - dh);

    const baseIdx = (def.seedBase ?? 0) % 16;
    const ovIdx = (def.seedOverlay ?? 0) % 16;
    this.drawTintedCell(this.ctx, seedTex.source, baseIdx * 16, 0, 16, 16, dx, dy, dw, dh, unpackSeedColor(def.seedColor));
    if (ovIdx > 0) {
      this.drawTintedCell(this.ctx, seedTex.source, ovIdx * 16, 16, 16, 16, dx, dy, dw, dh, unpackSeedColor(def.seedOverlayColor));
    }

    // Ready-to-harvest indicator dots using the fruit item's real color/icon.
    if (progress >= 1 && (cell.tree?.fruitCount ?? 0) > 0) {
      const blockDef = this.items.get((def.id ?? 1) - 1);
      if (blockDef?.texture) {
        const bTex = this.assets.getTextureSync(blockDef.texture);
        if (bTex) {
          const [bx, by] = getIconSpriteCell(blockDef);
          const count = Math.min(4, cell.tree?.fruitCount ?? 1);
          const offsets = [
            [4, 4],
            [18, 5],
            [8, 15],
            [17, 16],
          ] as const;
          for (let i = 0; i < count; i++) {
            const [ox, oy] = offsets[i]!;
            this.ctx.drawImage(bTex.source, bx * TILE_SIZE, by * TILE_SIZE, TILE_SIZE, TILE_SIZE, px + ox, py + oy, 10, 10);
          }
        }
      }
    }
  }

  private drawDamageOverlay(cell: TileCell): void {
    const def = this.items.get(cell.fg || cell.bg);
    const maxHits = Math.max(1, def?.breakHits ?? 3);
    const ratio = Math.min(1, cell.damage / maxHits);
    if (ratio <= 0) return;

    const px = cell.x * TILE_SIZE;
    const py = cell.y * TILE_SIZE;
    const ctx = this.ctx;
    ctx.save();
    ctx.fillStyle = `rgba(0, 0, 0, ${0.12 + ratio * 0.25})`;
    ctx.fillRect(px, py, TILE_SIZE, TILE_SIZE);
    ctx.strokeStyle = "rgba(25, 18, 12, 0.85)";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(px + 16, py + 16);
    ctx.lineTo(px + 16 - 10 * ratio, py + 16 - 11 * ratio);
    ctx.moveTo(px + 16, py + 16);
    ctx.lineTo(px + 16 + 11 * ratio, py + 16 - 6 * ratio);
    if (ratio > 0.35) {
      ctx.moveTo(px + 16, py + 16);
      ctx.lineTo(px + 16 + 8 * ratio, py + 16 + 12 * ratio);
      ctx.moveTo(px + 16, py + 16);
      ctx.lineTo(px + 16 - 12 * ratio, py + 16 + 7 * ratio);
    }
    ctx.stroke();
    ctx.restore();
  }

  private drawDrops(
    world: WorldState,
    minTx: number,
    maxTx: number,
    minTy: number,
    maxTy: number,
    nowMs: number,
  ): void {
    const boxTex = this.assets.getTextureSync("game/pickup_box.rttex");
    const ctx = this.ctx;

    for (const drop of world.drops.values()) {
      const tx = Math.floor(drop.x / TILE_SIZE);
      const ty = Math.floor(drop.y / TILE_SIZE);
      if (tx < minTx - 1 || tx > maxTx + 1 || ty < minTy - 1 || ty > maxTy + 1) continue;

      const bob = Math.sin(nowMs * 0.004 + drop.uid) * 1.8;
      const dx = drop.x;
      const dy = drop.y + bob;
      const isGem = drop.itemId === ITEM_ID.GEMS;

      if (!isGem && boxTex) {
        ctx.drawImage(boxTex.source, 0, 0, 32, 32, dx - 2, dy - 2, 22, 22);
      }

      const def = this.items.get(drop.itemId);
      if (def) {
        if (def.type === ACTION_TYPE.SEED) {
          const seedTex = this.assets.getTextureSync("game/seed.rttex");
          if (seedTex) {
            const baseIdx = (def.seedBase ?? 0) % 16;
            this.drawTintedCell(ctx, seedTex.source, baseIdx * 16, 0, 16, 16, dx + 2, dy + 2, 14, 14, unpackSeedColor(def.seedColor));
          }
        } else if (def.texture) {
          const tex = this.assets.getTextureSync(def.texture);
          if (tex) {
            const [cx, cy] = getIconSpriteCell(def);
            const size = isGem ? 16 : 14;
            ctx.drawImage(tex.source, cx * TILE_SIZE, cy * TILE_SIZE, TILE_SIZE, TILE_SIZE, dx + 2, dy + 2, size, size);
          }
        }
      }

      if (!isGem && drop.amount > 1) {
        ctx.save();
        ctx.font = "bold 8px sans-serif";
        ctx.textAlign = "right";
        ctx.strokeStyle = "rgba(0,0,0,0.9)";
        ctx.lineWidth = 2;
        ctx.strokeText(String(drop.amount), dx + 19, dy + 18);
        ctx.fillStyle = "#ffffff";
        ctx.fillText(String(drop.amount), dx + 19, dy + 18);
        ctx.restore();
      }
    }
  }

  /** Renders a player avatar from genuine `player_*.rttex` sheets tinted by skinColor + equipped clothes. */
  private drawAvatar(av: AvatarEntity, nowMs: number): void {
    const ctx = this.ctx;
    const [sr, sg, sb] = unpackSkinColor(av.skinColor);
    const skinCss = `rgb(${sr},${sg},${sb})`;
    const drawX = av.x - 6; // center 32px sprite over 20px hitbox
    const drawY = av.y - 2; // align feet over 30px hitbox

    const activeEmote = av.emote && av.emoteUntil > nowMs ? av.emote : "";
    const emoteBob =
      activeEmote === "dance" || activeEmote === "dance2" || activeEmote === "cheer"
        ? Math.abs(Math.sin(nowMs * 0.014)) * 3.5
        : activeEmote === "yes"
          ? Math.sin(nowMs * 0.018) * 1.8
          : 0;
    const walkBob = (av.onGround && Math.abs(av.vx) > 12 ? Math.abs(Math.sin(av.walkPhase)) * 2 : 0) + emoteBob;
    const walkFrame = av.onGround && Math.abs(av.vx) > 12 ? (Math.floor(av.walkPhase / 1.6) % 2) + 1 : 0;

    ctx.save();
    if (av.invis) ctx.globalAlpha = 0.45;
    ctx.translate(drawX + 16, drawY + 16 - walkBob);
    if (activeEmote === "dance" || activeEmote === "troll") {
      ctx.rotate(Math.sin(nowMs * 0.012) * 0.14);
    }
    if (av.facingLeft) ctx.scale(-1, 1);

    // Back item (wings / cape) behind body
    if (av.clothes.back > 0) this.drawClothingItem(av.clothes.back, -18, -16, 32, 32);

    // Base body (`player_body_only.rttex` is 128x64 = 4x2 grid of 32x32 frames)
    const bodyTex = this.assets.getTextureSync("game/player_body_only.rttex");
    const headTex = this.assets.getTextureSync("game/player_head.rttex");
    const eyesTex = this.assets.getTextureSync("game/player_eyes.rttex");
    const armTex = this.assets.getTextureSync("game/player_arm.rttex");

    if (bodyTex) {
      const tinted = this.getTintedSheet("body", bodyTex.source, walkFrame * 32, 0, 32, 32, skinCss);
      ctx.drawImage(tinted, -16, -16, 32, 32);
    }
    if (headTex) {
      const tintedHead = this.getTintedSheet("head", headTex.source, 0, 0, 32, 32, skinCss);
      ctx.drawImage(tintedHead, -16, -18, 32, 32);
    }
    if (eyesTex) {
      const blink = Math.floor(nowMs / 3500) % 2 === 1 && nowMs % 3500 < 120;
      const eyeCellX = blink ? 1 : 0;
      ctx.drawImage(eyesTex.source, eyeCellX * 32, 0, 32, 32, -16, -18, 32, 32);
    }

    // Equipped clothes layers using their real `player_*.rttex` sheets from items.dat
    if (av.clothes.feet > 0) this.drawClothingItem(av.clothes.feet, -16, -16, 32, 32);
    if (av.clothes.pants > 0) this.drawClothingItem(av.clothes.pants, -16, -16, 32, 32);
    if (av.clothes.shirt > 0) this.drawClothingItem(av.clothes.shirt, -16, -16, 32, 32);
    if (av.clothes.necklace > 0) this.drawClothingItem(av.clothes.necklace, -16, -16, 32, 32);
    if (av.clothes.face > 0) this.drawClothingItem(av.clothes.face, -16, -18, 32, 32);
    if (av.clothes.mask > 0) this.drawClothingItem(av.clothes.mask, -16, -18, 32, 32);
    if (av.clothes.hair > 0) this.drawClothingItem(av.clothes.hair, -16, -19, 32, 32);

    // Arm + punch animation (`player_arm.rttex` is 6x10 unpadded)
    const isPunching = av.punchTimer > 0;
    if (armTex) {
      ctx.save();
      ctx.translate(4, 2);
      if (isPunching) {
        ctx.rotate(-1.35 * Math.sin(Math.min(1, av.punchTimer * 6) * Math.PI));
        ctx.translate(4, -2);
      } else if (Math.abs(av.vx) > 12) {
        ctx.rotate(Math.sin(av.walkPhase) * 0.45);
      }
      const tintedArm = this.getTintedSheet("arm", armTex.source, 0, 0, armTex.width, armTex.height, skinCss);
      ctx.drawImage(tintedArm, -3, -2, armTex.width, armTex.height);
      ctx.restore();
    }

    if (av.clothes.hand > 0) {
      this.drawClothingItem(av.clothes.hand, isPunching ? -10 : -14, -15, 32, 32);
    }

    ctx.restore();

    // Name tag above head with optional country flag & authentic Growtopia backtick role colors
    const labelCx = av.x + PLAYER_WIDTH * 0.5;
    const labelY = av.y - 8;
    const flagTex = av.country ? this.assets.getTextureSync(`interface/flags/${av.country}.rttex`) : null;
    if (av.country && !flagTex) {
      void this.assets.getTexture(`interface/flags/${av.country}.rttex`);
    }
    const labelW = this.drawColoredCenteredLabel(av.name || av.rawName, labelCx + (flagTex ? 6 : 0), labelY, 9.5);
    if (flagTex) {
      ctx.drawImage(flagTex.source, 0, 0, flagTex.width, flagTex.height, labelCx - labelW * 0.5 - 7, labelY - 7.5, 10, 7);
    }
    if (activeEmote) {
      const iconMap: Record<string, string> = {
        wave: "👋", cheer: "🙌", dance: "♪", dance2: "♫", love: "❤", dab: "★",
        wink: "😉", yes: "✔", no: "✖", omg: "!", sad: "💧", shy: "♥",
        sleep: "zZ", shrug: "?", troll: "😏", furious: "💢", grumpy: "…",
      };
      const badge = iconMap[activeEmote] ?? `/${activeEmote}`;
      ctx.save();
      ctx.font = "700 8.5px 'CenturyGothicBold', 'Century Gothic', sans-serif";
      ctx.textAlign = "center";
      ctx.fillStyle = "#ffe675";
      ctx.strokeStyle = "rgba(0,0,0,0.9)";
      ctx.lineWidth = 2.2;
      const by = av.y - 21 - Math.sin(nowMs * 0.008) * 2;
      ctx.strokeText(badge, labelCx, by);
      ctx.fillText(badge, labelCx, by);
      ctx.restore();
    }
  }

  private drawClothingItem(itemId: number, dx: number, dy: number, dw: number, dh: number): void {
    const def = this.items.get(itemId);
    if (!def?.texture) return;
    const tex = this.assets.getTextureSync(def.texture);
    if (!tex) return;
    const sx = (def.textureX ?? 0) * TILE_SIZE;
    const sy = (def.textureY ?? 0) * TILE_SIZE;
    if (sx + TILE_SIZE > tex.width || sy + TILE_SIZE > tex.height) return;
    this.ctx.drawImage(tex.source, sx, sy, TILE_SIZE, TILE_SIZE, dx, dy, dw, dh);
  }

  private getTintedSheet(
    tag: string,
    source: CanvasImageSource,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    cssColor: string,
  ): HTMLCanvasElement {
    const key = `${tag}:${sx}:${sy}:${cssColor}`;
    const cached = this.skinSpriteCache.get(key);
    if (cached) return cached;

    const c = document.createElement("canvas");
    c.width = sw;
    c.height = sh;
    const g = c.getContext("2d")!;
    g.imageSmoothingEnabled = false;
    g.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);
    g.globalCompositeOperation = "multiply";
    g.fillStyle = cssColor;
    g.fillRect(0, 0, sw, sh);
    g.globalCompositeOperation = "destination-in";
    g.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);

    if (this.skinSpriteCache.size > 256) {
      this.skinSpriteCache.clear();
    }
    this.skinSpriteCache.set(key, c);
    return c;
  }

  private drawTintedCell(
    target: CanvasRenderingContext2D,
    source: CanvasImageSource,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
    tint: string,
  ): void {
    const g = this.tintCtx;
    g.clearRect(0, 0, sw, sh);
    g.globalCompositeOperation = "source-over";
    g.imageSmoothingEnabled = false;
    g.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);
    g.globalCompositeOperation = "multiply";
    g.fillStyle = tint;
    g.fillRect(0, 0, sw, sh);
    g.globalCompositeOperation = "destination-in";
    g.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);
    g.globalCompositeOperation = "source-over";
    target.drawImage(this.tintCanvas, 0, 0, sw, sh, dx, dy, dw, dh);
  }

  private drawNearbyLabels(world: WorldState, local: AvatarEntity): void {
    const ptx = Math.floor((local.x + PLAYER_WIDTH * 0.5) / TILE_SIZE);
    const pty = Math.floor((local.y + PLAYER_HEIGHT * 0.5) / TILE_SIZE);
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -3; dx <= 3; dx++) {
        const tx = ptx + dx;
        const ty = pty + dy;
        if (tx < 0 || ty < 0 || tx >= world.width || ty >= world.height) continue;
        const cell = world.tiles[tx + ty * world.width];
        if (!cell?.label) continue;
        this.drawSignBanner(cell.label, tx * TILE_SIZE + 16, ty * TILE_SIZE - 8);
      }
    }
  }

  private drawSignBanner(text: string, cx: number, cy: number): void {
    const segments = parseGrowtopiaColors(text, "#fce6ba");
    const ctx = this.ctx;
    ctx.save();
    ctx.font = "700 8.5px 'CenturyGothicBold', 'Century Gothic', 'Trebuchet MS', sans-serif";
    const totalW = segments.reduce((sum, s) => sum + ctx.measureText(s.text).width, 0);
    const padX = 5;
    const h = 14;
    const x = cx - totalW * 0.5 - padX;
    const y = cy - h;

    ctx.fillStyle = "rgba(42, 92, 124, 0.9)";
    ctx.strokeStyle = "#bee8f1";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(x, y, totalW + padX * 2, h, 3.5);
    ctx.fill();
    ctx.stroke();

    let cursor = cx - totalW * 0.5;
    ctx.textBaseline = "middle";
    for (const seg of segments) {
      ctx.fillStyle = "rgba(0,0,0,0.75)";
      ctx.fillText(seg.text, cursor + 0.6, y + h * 0.5 + 1.1);
      ctx.fillStyle = seg.color;
      ctx.fillText(seg.text, cursor, y + h * 0.5 + 0.5);
      cursor += ctx.measureText(seg.text).width;
    }
    ctx.restore();
  }

  private drawTalkBubble(speaker: AvatarEntity, bubble: TalkBubble, nowMs: number): void {
    const remaining = bubble.expiresAt - nowMs;
    const alpha = remaining < 500 ? Math.max(0, remaining / 500) : 1;
    const segments = parseGrowtopiaColors(bubble.text, "#ffffff");
    const ctx = this.ctx;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.font = "700 9px 'CenturyGothicBold', 'Century Gothic', 'Trebuchet MS', sans-serif";
    const totalW = Math.min(210, segments.reduce((sum, s) => sum + ctx.measureText(s.text).width, 0));
    const padX = 6;
    const h = 15.5;
    const cx = speaker.x + PLAYER_WIDTH * 0.5;
    const bx = cx - totalW * 0.5 - padX;
    const bw = totalW + padX * 2;
    const y = speaker.y - 35;

    ctx.fillStyle = "rgba(18, 28, 38, 0.84)";
    ctx.strokeStyle = "rgba(190, 232, 241, 0.85)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(bx, y, bw, h, 5);
    ctx.fill();
    ctx.stroke();

    // Classic speech bubble pointer tail
    ctx.beginPath();
    ctx.moveTo(cx - 3, y + h - 0.5);
    ctx.lineTo(cx, y + h + 3.5);
    ctx.lineTo(cx + 3, y + h - 0.5);
    ctx.closePath();
    ctx.fill();

    let cursor = cx - totalW * 0.5;
    ctx.textBaseline = "middle";
    for (const seg of segments) {
      ctx.fillStyle = "rgba(0,0,0,0.75)";
      ctx.fillText(seg.text, cursor + 0.6, y + h * 0.5 + 1.1, 210);
      ctx.fillStyle = seg.color;
      ctx.fillText(seg.text, cursor, y + h * 0.5 + 0.5, 210);
      cursor += ctx.measureText(seg.text).width;
    }
    ctx.restore();
  }

  private drawColoredCenteredLabel(text: string, cx: number, baselineY: number, fontSize: number): number {
    const segments = parseGrowtopiaColors(text, "#ffffff");
    const ctx = this.ctx;
    ctx.save();
    ctx.font = `700 ${fontSize}px 'CenturyGothicBold', 'Century Gothic', 'Trebuchet MS', sans-serif`;
    const totalW = segments.reduce((sum, s) => sum + ctx.measureText(s.text).width, 0);
    let cursor = cx - totalW * 0.5;
    ctx.lineWidth = 2.6;
    ctx.lineJoin = "round";
    ctx.strokeStyle = "rgba(0, 0, 0, 0.9)";
    for (const seg of segments) {
      ctx.strokeText(seg.text, cursor, baselineY);
      ctx.fillStyle = seg.color;
      ctx.fillText(seg.text, cursor, baselineY);
      cursor += ctx.measureText(seg.text).width;
    }
    ctx.restore();
    return totalW;
  }
}
