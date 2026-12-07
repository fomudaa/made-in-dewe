import type { DroppedObject, TileCell, WorldState } from "../game/types";
import { BinaryReader } from "./binary";
import { TILE_FLAGS } from "./constants";

/** Parses a single serialized tile header + optional TileExtra block. */
export function readSingleTile(reader: BinaryReader, x: number, y: number, worldVersion = 0x19): TileCell {
  const fg = reader.readU16();
  const bg = reader.readU16();
  const lockIndex = reader.readU16();
  const flags = reader.readU16();

  if ((flags & TILE_FLAGS.LOCKED) !== 0) {
    reader.readU16(); // parent lock tile index duplicate emitted by GrowServer
  }

  const cell: TileCell = {
    x,
    y,
    fg,
    bg,
    lockIndex,
    flags,
    damage: 0,
    damageResetAt: 0,
  };

  if ((flags & TILE_FLAGS.TILEEXTRA) !== 0 && reader.remaining > 0) {
    readTileExtra(reader, cell, worldVersion);
  }

  return cell;
}

/**
 * Parses the exact TileExtra layouts produced by GrowServer's `src/game/world/tiles/*`.
 */
function readTileExtra(reader: BinaryReader, cell: TileCell, worldVersion: number): void {
  const extraType = reader.readU8();

  switch (extraType) {
    case 0:
      break;
    case 1: {
      // DOOR
      cell.label = reader.readStringU16();
      reader.readU8(); // door flags (0x8 locked)
      break;
    }
    case 2: // SIGN
    case 6: // MAILBOX
    case 7: // BULLETIN
    case 12: {
      // DONATION_BLOCK
      cell.label = reader.readStringU16();
      reader.readI32(); // end marker (-1)
      break;
    }
    case 3: {
      // LOCK
      reader.readU8(); // settings
      cell.lockOwnerId = reader.readU32();
      const accessCount = reader.readU32();
      for (let i = 0; i < accessCount; i++) {
        reader.readU32();
      }
      if (worldVersion >= 0x19) {
        reader.skip(8); // u8 minLevel + u8 + u16 + u32 bpm
      } else {
        if (worldVersion > 11) reader.skip(4);
        if (worldVersion > 12) reader.skip(4);
      }
      break;
    }
    case 4: {
      // SEED / TREE
      const age = reader.readU32();
      const fruitCount = reader.readU8();
      cell.tree = {
        plantedAtMs: Date.now() - age * 1000,
        fruitCount,
      };
      break;
    }
    case 8: // DICE
      cell.diceSymbol = reader.readU8();
      break;
    case 9: // PROVIDER
    case 15: // MAGIC_EGG
    case 27: // FORGE
    case 38: // STEAM_ENGINE
    case 39: // LOCKBOT
    case 40: // WEATHER_SPECIAL
    case 41: // SPIRIT_STORAGE
    case 50: // FOSSIL_PREP
    case 57: // GEIGER_CHARGER
    case 73: // PHASED_BLOCK
      reader.skip(4);
      break;
    case 10: // ACHIEVEMENT
    case 18: // XENONITE
    case 26: // SOLAR
    case 30: // STEAM_ORGAN
    case 60: // FACTION
      reader.skip(5);
      break;
    case 11: // HEART_MONITOR
      reader.readU32();
      cell.label = reader.readStringU16();
      break;
    case 14: // MANNEQUIN
      cell.label = reader.readStringU16();
      reader.skip(1 + 4 + 18);
      break;
    case 19: // DRESSUP
      reader.skip(18);
      break;
    case 20: // CRYSTAL
    case 33: // FLAG
      cell.label = reader.readStringU16();
      break;
    case 21: // BURGLAR
    case 47: // FISH_MOUNT
      cell.label = reader.readStringU16();
      reader.skip(5);
      break;
    case 22: // SPOTLIGHT
    case 34: // LOBSTER_TRAP
    case 45: // CHALLENGE_TIMER
    case 51: // DNA_MACHINE
    case 52: // BLASTER
    case 58: // ADVENTURE_RESET
    case 59: // TOMB_ROBBER
    case 74: // PASSWORD_STORAGE
      break;
    case 23: // DISPLAY_BLOCK
      cell.displayedItem = reader.readU32();
      break;
    case 24: // VENDING_MACHINE
      cell.vendingItem = reader.readU32();
      cell.vendingPrice = reader.readI32();
      break;
    case 25: {
      // FISHTANK
      reader.readU8();
      const count = reader.readU32();
      reader.skip(count * 4);
      break;
    }
    case 28: // GIVING_TREE
      reader.skip(6);
      break;
    case 31: // TAMAGOTCHI
      reader.readU8();
      reader.readStringU16();
      reader.skip(12 + 1 + 16);
      break;
    case 35: // ART_CANVAS
      cell.displayedItem = reader.readU32();
      cell.label = reader.readStringU16();
      break;
    case 36: // BATTLE_CAGE
      reader.readStringU16();
      reader.skip(12);
      break;
    case 37: // PET_TRAINER
      reader.readStringU16();
      reader.skip(8);
      break;
    case 42: // DATA_BEDROCK
      reader.skip(21);
      break;
    case 43: // DISPLAY_SHELF
      reader.skip(16);
      break;
    case 44: {
      // VIP_ENTRANCE
      reader.readU8();
      cell.lockOwnerId = reader.readU32();
      const count = reader.readU32();
      reader.skip(count * 4);
      break;
    }
    case 49: // WEATHER_SPECIAL2
      reader.skip(9);
      break;
    case 53: // CHEMTANK
    case 67: // FIELD_NODE
    case 80: // KRANKENS_BLOCK
      reader.skip(8);
      break;
    case 54: {
      // STORAGE
      const byteLen = reader.readU16();
      reader.skip(byteLen);
      break;
    }
    case 55: {
      // OVEN
      reader.readU32(); // heatRate
      const count = reader.readU32();
      reader.skip(count * 4);
      reader.skip(12);
      break;
    }
    case 56: // SUPER_MUSIC
      reader.readStringU16();
      reader.skip(4);
      break;
    case 61: // TRAINING_PORT
      reader.skip(35);
      break;
    case 62: // MAGPLANT / ITEM_SUCKER
      cell.displayedItem = reader.readU32();
      reader.skip(10); // u32 count + u8 collecting + u8 planting + u8 + u16 capacity + u8
      break;
    case 63: // ROBOT
    case 68: // OUIJA_BOARD
    case 72: // LIGHTNING_IF_ON
      reader.skip(12);
      break;
    case 66: // STATS_BLOCK
      reader.skip(1);
      break;
    case 77: {
      // WEATHER_INFINITY
      reader.readU32();
      const count = reader.readU32();
      reader.skip(count * 4);
      break;
    }
    case 81: {
      // FRIENDS_ENTRANCE
      cell.lockOwnerId = reader.readU32();
      reader.readU16();
      const count = reader.readU16();
      reader.skip(count * 4);
      break;
    }
    default:
      console.warn(`[WorldParser] unhandled tile extra type ${extraType} at (${cell.x}, ${cell.y})`);
      break;
  }
}

/** Parses a `SEND_MAP_DATA` (type 4) payload into a playable `WorldState`. */
export function parseWorldMapData(extraData: Uint8Array): WorldState {
  const reader = new BinaryReader(extraData);
  const version = reader.readU16();
  reader.readU32(); // world flags (0x40)
  const name = reader.readStringU16();
  const width = reader.readU32();
  const height = reader.readU32();
  const tileCount = reader.readU32();
  reader.skip(5); // reserved

  const total = Math.min(tileCount, width * height);
  const tiles: TileCell[] = new Array<TileCell>(width * height);

  for (let i = 0; i < total; i++) {
    const x = i % width;
    const y = Math.floor(i / width);
    tiles[i] = readSingleTile(reader, x, y, version);
  }

  for (let i = total; i < width * height; i++) {
    tiles[i] = {
      x: i % width,
      y: Math.floor(i / width),
      fg: 0,
      bg: 0,
      lockIndex: 0,
      flags: 0,
      damage: 0,
      damageResetAt: 0,
    };
  }

  const drops = new Map<number, DroppedObject>();
  let lastDropUid = 0;
  let weatherId = 0;

  if (reader.remaining >= 20) {
    reader.skip(12); // reserved tail header
    const dropCount = reader.readU32();
    lastDropUid = reader.readU32();
    for (let i = 0; i < dropCount && reader.remaining >= 16; i++) {
      const itemId = reader.readU16();
      const x = reader.readF32();
      const y = reader.readF32();
      const amount = reader.readU8();
      reader.readU8(); // flags
      const uid = reader.readU32();
      drops.set(uid, { uid, itemId, x, y, amount });
    }
    if (reader.remaining >= 6) {
      const baseWeather = reader.readU16();
      reader.readU16();
      weatherId = version >= 0x19 ? reader.readU16() : baseWeather;
    }
  }

  return {
    name,
    version,
    width,
    height,
    tiles,
    drops,
    lastDropUid,
    weatherId,
  };
}
