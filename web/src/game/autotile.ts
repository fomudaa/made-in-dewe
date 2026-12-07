import type { ItemDefinition } from "grow-items";
import { ACTION_TYPE, TILE_FLAGS } from "../protocol/constants";
import type { TileCell, WorldState } from "./types";

/**
 * Compact 8-bit bitmask -> (dx, dy) sprite offset table for Growtopia's
 * classic 8x6 47-tile autotile layout (`storageType === 2`).
 * Bit order:
 *   1 = N, 2 = NE, 4 = E, 8 = SE, 16 = S, 32 = SW, 64 = W, 128 = NW
 * Diagonal bits are masked to only apply when both adjacent cardinals connect.
 */
const AUTOTILE_47_INDEX = new Map<number, number>([
  [255, 0],
  [254, 1],
  [251, 2],
  [250, 3],
  [127, 4],
  [126, 5],
  [123, 6],
  [122, 7],
  [223, 8],
  [222, 9],
  [219, 10],
  [218, 11],
  [95, 12],
  [94, 13],
  [91, 14],
  [90, 15],
  [248, 16],
  [240, 17],
  [120, 18],
  [112, 19],
  [62, 20],
  [30, 21],
  [58, 22],
  [26, 23],
  [227, 24],
  [195, 25],
  [225, 26],
  [193, 27],
  [143, 28],
  [135, 29],
  [15, 30],
  [7, 31],
  [208, 32],
  [192, 33],
  [80, 34],
  [16, 35],
  [200, 36],
  [104, 37],
  [22, 38],
  [21, 39],
  [68, 24],
  [17, 20],
  [64, 36],
  [4, 37],
  [1, 38],
  [0, 32],
]);

/** Clean 4-cardinal fallback offset `(dx, dy)` in an 8x6 Growtopia `storageType === 2` sheet. */
const CARDINAL_OFFSET: ReadonlyArray<readonly [number, number]> = [
  // bitmask: 1=N, 2=E, 4=S, 8=W
  [4, 3], // 0: isolated standalone block
  [3, 3], // 1: N only
  [0, 3], // 2: E only
  [4, 1], // 3: N+E
  [1, 3], // 4: S only
  [2, 3], // 5: N+S (vertical bar)
  [1, 1], // 6: E+S
  [2, 1], // 7: N+E+S (left edge)
  [2, 3], // 8: W only
  [5, 1], // 9: N+W
  [1, 3], // 10: E+W (horizontal bar)
  [3, 2], // 11: N+E+W (bottom edge)
  [3, 1], // 12: S+W
  [6, 1], // 13: N+S+W (right edge)
  [0, 2], // 14: E+S+W (top edge)
  [0, 0], // 15: all 4 cardinals surrounded
];

function matchesSame(world: WorldState, x: number, y: number, itemId: number, layer: "fg" | "bg"): boolean {
  if (x < 0 || y < 0 || x >= world.width || y >= world.height) return true;
  const tile = world.tiles[x + y * world.width];
  if (!tile) return false;
  return layer === "fg" ? tile.fg === itemId : tile.bg === itemId;
}

/**
 * Returns the `(cellX, cellY)` 32x32 sprite coordinate for an item when drawn as
 * a standalone inventory/backpack/drop icon.
 */
export function getIconSpriteCell(item: ItemDefinition): [number, number] {
  const tx = item.textureX ?? 0;
  const ty = item.textureY ?? 0;
  const storage = item.storageType ?? 1;

  if (storage === 2) {
    // Bottom-middle standalone full-bordered tile in the 8x6 block.
    return [tx + 4, ty + 3];
  }
  if (storage === 3) {
    return [tx + 3, ty];
  }
  if (storage === 5) {
    return [tx + 3, ty];
  }
  if (storage === 7) {
    return [tx + 3, ty];
  }
  return [tx, ty];
}

/**
 * Returns the `(cellX, cellY)` 32x32 sprite coordinate for a tile placed inside `world`.
 */
export function getWorldTileSpriteCell(
  world: WorldState,
  cell: TileCell,
  item: ItemDefinition,
  layer: "fg" | "bg",
): [number, number] {
  const tx = item.textureX ?? 0;
  const ty = item.textureY ?? 0;
  const storage = item.storageType ?? 1;
  const itemId = item.id ?? 0;

  if (layer === "fg") {
    const isAlt = (cell.flags & TILE_FLAGS.OPEN) !== 0 || (cell.flags & TILE_FLAGS.ALT_MODE) !== 0;
    if (
      isAlt &&
      (item.type === ACTION_TYPE.SWITCHEROO ||
        item.type === ACTION_TYPE.BOOMBOX ||
        item.type === ACTION_TYPE.SFX_WITH_EXTRA_FRAME ||
        item.type === ACTION_TYPE.FOREGROUND_WITH_EXTRA_FRAME ||
        item.type === ACTION_TYPE.WEATHER_MACHINE ||
        item.type === ACTION_TYPE.WEATHER_SPECIAL ||
        item.type === ACTION_TYPE.CHECKPOINT ||
        item.type === ACTION_TYPE.GATEWAY)
    ) {
      return [tx + 1, ty];
    }
    if (cell.diceSymbol !== undefined && cell.diceSymbol >= 0 && cell.diceSymbol <= 5) {
      return [tx + cell.diceSymbol, ty];
    }
  }

  switch (storage) {
    case 1:
      return [tx, ty];
    case 2: {
      const n = matchesSame(world, cell.x, cell.y - 1, itemId, layer);
      const e = matchesSame(world, cell.x + 1, cell.y, itemId, layer);
      const s = matchesSame(world, cell.x, cell.y + 1, itemId, layer);
      const w = matchesSame(world, cell.x - 1, cell.y, itemId, layer);
      const cardinal = (n ? 1 : 0) | (e ? 2 : 0) | (s ? 4 : 0) | (w ? 8 : 0);

      if (cardinal === 15) {
        const ne = matchesSame(world, cell.x + 1, cell.y - 1, itemId, layer);
        const se = matchesSame(world, cell.x + 1, cell.y + 1, itemId, layer);
        const sw = matchesSame(world, cell.x - 1, cell.y + 1, itemId, layer);
        const nw = matchesSame(world, cell.x - 1, cell.y - 1, itemId, layer);
        const full =
          1 | 4 | 16 | 64 | (ne ? 2 : 0) | (se ? 8 : 0) | (sw ? 32 : 0) | (nw ? 128 : 0);
        const idx = AUTOTILE_47_INDEX.get(full) ?? 0;
        return [tx + (idx % 8), ty + Math.floor(idx / 8)];
      }

      const [dx, dy] = CARDINAL_OFFSET[cardinal] ?? [4, 3];
      return [tx + dx, ty + dy];
    }
    case 3: {
      // Horizontal left / middle / right / single (e.g. wooden platforms)
      const w = matchesSame(world, cell.x - 1, cell.y, itemId, layer);
      const e = matchesSame(world, cell.x + 1, cell.y, itemId, layer);
      if (w && e) return [tx + 1, ty];
      if (e) return [tx, ty];
      if (w) return [tx + 2, ty];
      return [tx + 3, ty];
    }
    case 4: {
      // 4-frame tiled / 2x2 repeating texture
      return [tx + (cell.x & 1), ty + (cell.y & 1)];
    }
    case 5: {
      // 4-state horizontal/vertical join
      const l = matchesSame(world, cell.x - 1, cell.y, itemId, layer);
      const r = matchesSame(world, cell.x + 1, cell.y, itemId, layer);
      if (l && r) return [tx + 1, ty];
      if (r) return [tx, ty];
      if (l) return [tx + 2, ty];
      return [tx + 3, ty];
    }
    case 7: {
      // Vertical pillar: top / middle / bottom / single
      const n = matchesSame(world, cell.x, cell.y - 1, itemId, layer);
      const s = matchesSame(world, cell.x, cell.y + 1, itemId, layer);
      if (n && s) return [tx + 1, ty];
      if (s) return [tx, ty];
      if (n) return [tx + 2, ty];
      return [tx + 3, ty];
    }
    case 9: {
      // 4x1 horizontal variants by x position
      return [tx + (cell.x & 3), ty];
    }
    default:
      return [tx, ty];
  }
}
