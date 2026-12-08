import type { AssetProvider } from "../assets/provider";
import { getIconSpriteCell } from "../game/autotile";
import type { ItemDatabase } from "../game/items";
import type { AvatarClothes } from "../game/types";
import { TILE_SIZE } from "../protocol/constants";

/** Unpacks GrowServer BGRA `0xBBGGRRAA` uint32 skin color into RGB tuple. */
export function unpackSkinRgb(color: number): [number, number, number] {
  const u = color >>> 0;
  const r = (u >>> 8) & 0xff;
  const g = (u >>> 16) & 0xff;
  const b = (u >>> 24) & 0xff;
  if (r === 0 && g === 0 && b === 0) return [195, 149, 130];
  return [r, g, b];
}

export function skinCssRgb(color: number): string {
  const [r, g, b] = unpackSkinRgb(color);
  return `rgb(${r}, ${g}, ${b})`;
}

export function clothesKey(skinColor: number, clothes: AvatarClothes): string {
  return `${skinColor >>> 0}:${clothes.hair},${clothes.face},${clothes.mask},${clothes.shirt},${clothes.back},${clothes.necklace}`;
}

const portraitCache = new Map<string, string>();
let scratchTint: HTMLCanvasElement | null = null;
let scratchCtx: CanvasRenderingContext2D | null = null;

function tintSprite(
  source: CanvasImageSource,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  cssColor: string,
): HTMLCanvasElement | null {
  if (!scratchTint) {
    scratchTint = document.createElement("canvas");
    scratchTint.width = 32;
    scratchTint.height = 32;
    scratchCtx = scratchTint.getContext("2d");
  }
  if (!scratchCtx) return null;
  scratchCtx.globalCompositeOperation = "source-over";
  scratchCtx.clearRect(0, 0, 32, 32);
  scratchCtx.imageSmoothingEnabled = false;
  scratchCtx.drawImage(source, sx, sy, sw, sh, 0, 0, 32, 32);
  scratchCtx.globalCompositeOperation = "multiply";
  scratchCtx.fillStyle = cssColor;
  scratchCtx.fillRect(0, 0, 32, 32);
  scratchCtx.globalCompositeOperation = "destination-in";
  scratchCtx.drawImage(source, sx, sy, sw, sh, 0, 0, 32, 32);
  scratchCtx.globalCompositeOperation = "source-over";
  return scratchTint;
}

/**
 * Generates and caches a crisp pixelated Growtopia head/bust portrait from real v5.62
 * `player_*.rttex` sheets (skin-tinted) + equipped cosmetics.
 * Zero GPU readback stalls (replaces gt-localhost's WebGL gl.readPixels/gl.finish hook).
 */
export function renderAvatarPortraitUrl(
  assets: AssetProvider,
  items: ItemDatabase,
  skinColor: number,
  clothes: AvatarClothes,
  size = 64,
): string {
  const key = `${size}:${clothesKey(skinColor, clothes)}`;
  const cached = portraitCache.get(key);
  if (cached) return cached;

  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  ctx.imageSmoothingEnabled = false;

  const skinCss = skinCssRgb(skinColor);
  const bodyTex = assets.getTextureSync("game/player_body_only.rttex");
  const headTex = assets.getTextureSync("game/player_head.rttex");
  const eyesTex = assets.getTextureSync("game/player_eyes.rttex");

  let allReady = Boolean(bodyTex && headTex && eyesTex);
  if (!bodyTex) void assets.getTexture("game/player_body_only.rttex");
  if (!headTex) void assets.getTexture("game/player_head.rttex");
  if (!eyesTex) void assets.getTexture("game/player_eyes.rttex");

  const drawSlot = (itemId: number, dy: number): void => {
    if (!itemId) return;
    const def = items.get(itemId);
    if (!def?.texture) return;
    const tex = assets.getTextureSync(def.texture);
    if (!tex) {
      allReady = false;
      void assets.getTexture(def.texture);
      return;
    }
    const sx = (def.textureX ?? 0) * TILE_SIZE;
    const sy = (def.textureY ?? 0) * TILE_SIZE;
    const scale = size * 1.18;
    const ox = (size - scale) * 0.5;
    if (sx + TILE_SIZE <= tex.width && sy + TILE_SIZE <= tex.height) {
      ctx.drawImage(tex.source, sx, sy, TILE_SIZE, TILE_SIZE, ox, dy, scale, scale);
    } else {
      const [ix, iy] = getIconSpriteCell(def);
      if ((ix + 1) * TILE_SIZE <= tex.width && (iy + 1) * TILE_SIZE <= tex.height) {
        ctx.drawImage(tex.source, ix * TILE_SIZE, iy * TILE_SIZE, TILE_SIZE, TILE_SIZE, ox, dy, scale, scale);
      }
    }
  };

  const scale = size * 1.18;
  const ox = (size - scale) * 0.5;
  const headY = size * 0.04;
  const bodyY = size * 0.12;

  if (clothes.back) drawSlot(clothes.back, bodyY);

  if (bodyTex && headTex && eyesTex) {
    const tBody = tintSprite(bodyTex.source, 0, 0, 32, 32, skinCss);
    if (tBody) ctx.drawImage(tBody, ox, bodyY, scale, scale);
    if (clothes.shirt) drawSlot(clothes.shirt, bodyY);
    if (clothes.necklace) drawSlot(clothes.necklace, bodyY);

    const tHead = tintSprite(headTex.source, 0, 0, 32, 32, skinCss);
    if (tHead) ctx.drawImage(tHead, ox, headY, scale, scale);
    ctx.drawImage(eyesTex.source, 0, 0, 32, 32, ox, headY, scale, scale);
  } else {
    // Immediate tiny placeholder only during first millisecond before .rttex decodes
    const s = size / 32;
    ctx.fillStyle = "#161616";
    ctx.fillRect(6 * s, 6 * s, 20 * s, 20 * s);
    ctx.fillStyle = skinCss;
    ctx.fillRect(7 * s, 7 * s, 18 * s, 18 * s);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(10 * s, 13 * s, 5 * s, 5 * s);
    ctx.fillRect(18 * s, 13 * s, 5 * s, 5 * s);
    ctx.fillStyle = "#111111";
    ctx.fillRect(13 * s, 15 * s, 2 * s, 2 * s);
    ctx.fillRect(21 * s, 15 * s, 2 * s, 2 * s);
  }

  if (clothes.face) drawSlot(clothes.face, headY);
  if (clothes.mask) drawSlot(clothes.mask, headY);
  if (clothes.hair) drawSlot(clothes.hair, headY - size * 0.03);

  const url = canvas.toDataURL("image/png");
  if (allReady) {
    if (portraitCache.size > 160) portraitCache.clear();
    portraitCache.set(key, url);
  }
  return url;
}

export function clearPortraitCache(): void {
  portraitCache.clear();
}
