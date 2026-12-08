import { ACTION_TYPE, COLLISION_TYPE, TILE_FLAGS, TILE_SIZE } from "../protocol/constants";
import type { ItemDatabase } from "./items";
import type { AvatarEntity, InputState, WorldState } from "./types";

/** Player hitbox matches GrowServer's `OnSpawn` `colrect|0|0|20|30`. */
export const PLAYER_WIDTH = 20;
export const PLAYER_HEIGHT = 30;

export const DEFAULT_RUN_SPEED = 250; // px/s
export const DEFAULT_GRAVITY = 1000; // px/s^2
export const DEFAULT_JUMP_SPEED = 450; // px/s
const MAX_FALL_SPEED = 620;

export interface PhysicsStepResult {
  moved: boolean;
  jumped: boolean;
  landed: boolean;
  hitHazard: boolean;
  bounced: boolean;
  inWater: boolean;
}

function getTile(world: WorldState, tx: number, ty: number) {
  if (tx < 0 || ty < 0 || tx >= world.width || ty >= world.height) return undefined;
  return world.tiles[tx + ty * world.width];
}

/** Determines whether a tile acts as a solid wall for the local player. */
export function isTileSolid(world: WorldState, items: ItemDatabase, tx: number, ty: number): boolean {
  if (tx < 0 || ty < 0 || tx >= world.width || ty >= world.height) return true;
  const tile = getTile(world, tx, ty);
  if (!tile || tile.fg === 0) return false;
  const def = items.get(tile.fg);
  if (!def) return false;

  switch (def.collisionType ?? 0) {
    case COLLISION_TYPE.SOLID:
      return true;
    case COLLISION_TYPE.ENTRANCE:
      return (tile.flags & TILE_FLAGS.OPEN) === 0 && (tile.flags & TILE_FLAGS.PUBLIC) === 0;
    case COLLISION_TYPE.ON_TOGGLE:
      return (tile.flags & TILE_FLAGS.OPEN) !== 0;
    case COLLISION_TYPE.LOCKED_ENTRANCE:
    case COLLISION_TYPE.VIP_ENTRANCE:
      return (tile.flags & TILE_FLAGS.OPEN) === 0 && (tile.flags & TILE_FLAGS.PUBLIC) === 0;
    default:
      return false;
  }
}

/** Determines whether a tile acts as a one-way jump-through platform. */
export function isTilePlatform(world: WorldState, items: ItemDatabase, tx: number, ty: number): boolean {
  const tile = getTile(world, tx, ty);
  if (!tile || tile.fg === 0) return false;
  const def = items.get(tile.fg);
  if (!def) return false;
  const col = def.collisionType ?? 0;
  if (col === COLLISION_TYPE.PLATFORM) return true;
  if (col === COLLISION_TYPE.TOGGLE_PLATFORM) return (tile.flags & TILE_FLAGS.OPEN) !== 0;
  return def.type === ACTION_TYPE.PLATFORM;
}

/** Advances the local player by one fixed physics timestep `dt` (typically 1/60 s). */
export function stepLocalPhysics(
  avatar: AvatarEntity,
  world: WorldState,
  items: ItemDatabase,
  input: InputState,
  dt: number,
): PhysicsStepResult {
  const prevX = avatar.x;
  const prevY = avatar.y;
  const wasOnGround = avatar.onGround;
  let jumped = false;
  let bounced = false;
  let hitHazard = false;

  const centerTx = Math.floor((avatar.x + PLAYER_WIDTH * 0.5) / TILE_SIZE);
  const centerTy = Math.floor((avatar.y + PLAYER_HEIGHT * 0.5) / TILE_SIZE);
  const feetTy = Math.floor((avatar.y + PLAYER_HEIGHT + 1) / TILE_SIZE);

  const centerTile = getTile(world, centerTx, centerTy);
  const feetTile = getTile(world, centerTx, feetTy);
  const inWater = Boolean(centerTile && (centerTile.flags & TILE_FLAGS.WATER) !== 0);
  const feetDef = feetTile?.fg ? items.get(feetTile.fg) : undefined;
  const onIce = Boolean(avatar.onGround && feetDef?.type === ACTION_TYPE.ICE);

  const runSpeed = (avatar.maxSpeed || DEFAULT_RUN_SPEED) * (inWater ? 0.65 : 1);
  const accel = onIce ? 520 : avatar.onGround ? 2600 : 1850;
  const friction = onIce ? 260 : avatar.onGround ? 2400 : 900;

  let dir = 0;
  if (input.left) dir -= 1;
  if (input.right) dir += 1;

  if (dir !== 0) {
    avatar.vx += dir * accel * dt;
    if (Math.abs(avatar.vx) > runSpeed) {
      avatar.vx = dir * runSpeed;
    }
    avatar.facingLeft = dir < 0;
  } else {
    const drop = friction * dt;
    if (Math.abs(avatar.vx) <= drop) avatar.vx = 0;
    else avatar.vx -= Math.sign(avatar.vx) * drop;
  }

  // Jumping / swimming / double jump
  const jumpSpeed = avatar.jumpPower || DEFAULT_JUMP_SPEED;
  if (inWater && (input.jumpHeld || input.up)) {
    avatar.vy = Math.max(avatar.vy - 900 * dt, -220);
  } else if (input.jumpPressed) {
    if (avatar.onGround || avatar.jumpsUsed < avatar.maxJumps) {
      avatar.vy = -jumpSpeed * (avatar.onGround ? 1 : 0.9);
      avatar.onGround = false;
      avatar.jumpsUsed = wasOnGround ? 1 : avatar.jumpsUsed + 1;
      jumped = true;
    }
  }

  // Gravity (supports FloatingPhysics parity for negative gravity playmods like Das Red Balloon)
  const rawGrav = avatar.gravity === 0 ? DEFAULT_GRAVITY : avatar.gravity;
  if (rawGrav < 0) {
    // Lift gently upward while keeping vertical velocity bounded so collisions stop cleanly below ceilings.
    const liftAccel = Math.max(-420, rawGrav * 10);
    avatar.onGround = false;
    avatar.vy = Math.max(-165, avatar.vy + liftAccel * dt);
    if (input.down) {
      avatar.vy = Math.min(120, avatar.vy + 520 * dt);
    }
  } else {
    const grav = rawGrav * (inWater ? 0.35 : 1);
    avatar.vy = Math.min(inWater ? 200 : MAX_FALL_SPEED, avatar.vy + grav * dt);
  }

  // Ghost / noclip flag (bit 1 of Growtopia charState = walk-through)
  const ghost = (avatar.charFlags & 0x01) !== 0;

  // Horizontal resolution
  avatar.x += avatar.vx * dt;
  const maxX = world.width * TILE_SIZE - PLAYER_WIDTH;
  if (avatar.x < 0) {
    avatar.x = 0;
    avatar.vx = 0;
  } else if (avatar.x > maxX) {
    avatar.x = maxX;
    avatar.vx = 0;
  }

  if (!ghost && avatar.vx !== 0) {
    const topTy = Math.floor((avatar.y + 2) / TILE_SIZE);
    const botTy = Math.floor((avatar.y + PLAYER_HEIGHT - 2) / TILE_SIZE);
    if (avatar.vx > 0) {
      const rightTx = Math.floor((avatar.x + PLAYER_WIDTH) / TILE_SIZE);
      for (let ty = topTy; ty <= botTy; ty++) {
        if (isTileSolid(world, items, rightTx, ty)) {
          avatar.x = rightTx * TILE_SIZE - PLAYER_WIDTH - 0.01;
          avatar.vx = 0;
          break;
        }
      }
    } else {
      const leftTx = Math.floor(avatar.x / TILE_SIZE);
      for (let ty = topTy; ty <= botTy; ty++) {
        if (isTileSolid(world, items, leftTx, ty)) {
          avatar.x = (leftTx + 1) * TILE_SIZE + 0.01;
          avatar.vx = 0;
          break;
        }
      }
    }
  }

  // Vertical resolution
  const prevBottom = avatar.y + PLAYER_HEIGHT;
  avatar.y += avatar.vy * dt;
  avatar.onGround = false;

  const maxY = world.height * TILE_SIZE - PLAYER_HEIGHT;
  if (avatar.y < 0) {
    avatar.y = 0;
    avatar.vy = 0;
  } else if (avatar.y > maxY) {
    avatar.y = maxY;
    avatar.vy = 0;
    avatar.onGround = true;
    avatar.jumpsUsed = 0;
  }

  if (!ghost) {
    const leftTx = Math.floor((avatar.x + 2) / TILE_SIZE);
    const rightTx = Math.floor((avatar.x + PLAYER_WIDTH - 2) / TILE_SIZE);

    if (avatar.vy >= 0) {
      const botTy = Math.floor((avatar.y + PLAYER_HEIGHT) / TILE_SIZE);
      for (let tx = leftTx; tx <= rightTx; tx++) {
        const solid = isTileSolid(world, items, tx, botTy);
        const plat =
          !solid &&
          !input.down &&
          prevBottom <= botTy * TILE_SIZE + 4 &&
          isTilePlatform(world, items, tx, botTy);

        if (solid || plat) {
          avatar.y = botTy * TILE_SIZE - PLAYER_HEIGHT;
          const hitTile = getTile(world, tx, botTy);
          const hitDef = hitTile?.fg ? items.get(hitTile.fg) : undefined;
          if (hitDef?.type === ACTION_TYPE.TRAMPOLINE || hitDef?.type === ACTION_TYPE.BOUNCY) {
            avatar.vy = -jumpSpeed * 1.25;
            avatar.onGround = false;
            avatar.jumpsUsed = 1;
            bounced = true;
          } else {
            avatar.vy = 0;
            avatar.onGround = true;
            avatar.jumpsUsed = 0;
          }
          break;
        }
      }
    } else {
      const topTy = Math.floor(avatar.y / TILE_SIZE);
      for (let tx = leftTx; tx <= rightTx; tx++) {
        if (isTileSolid(world, items, tx, topTy)) {
          avatar.y = (topTy + 1) * TILE_SIZE + 0.01;
          avatar.vy = 0;
          break;
        }
      }
    }
  }

  // Check hazardous blocks (lava / deadly / spikes) overlapping torso.
  const bodyDef = centerTile?.fg ? items.get(centerTile.fg) : undefined;
  if (
    bodyDef &&
    (bodyDef.type === ACTION_TYPE.LAVA ||
      bodyDef.type === ACTION_TYPE.DEADLY_BLOCK ||
      bodyDef.type === ACTION_TYPE.POINTY)
  ) {
    hitHazard = true;
  }

  // Walk cycle animation
  if (Math.abs(avatar.vx) > 12 && avatar.onGround) {
    avatar.walkPhase += dt * Math.abs(avatar.vx) * 0.06;
  } else {
    avatar.walkPhase = 0;
  }

  return {
    moved: Math.abs(avatar.x - prevX) > 0.05 || Math.abs(avatar.y - prevY) > 0.05,
    jumped,
    landed: !wasOnGround && avatar.onGround,
    hitHazard,
    bounced,
    inWater,
  };
}
