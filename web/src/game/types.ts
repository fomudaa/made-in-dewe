export interface TreeCellData {
  plantedAtMs: number;
  fruitCount: number;
}

export interface TileCell {
  x: number;
  y: number;
  fg: number;
  bg: number;
  lockIndex: number;
  flags: number;
  damage: number;
  damageResetAt: number;
  label?: string;
  lockOwnerId?: number;
  tree?: TreeCellData;
  diceSymbol?: number;
  displayedItem?: number;
  vendingItem?: number;
  vendingPrice?: number;
}

export interface DroppedObject {
  uid: number;
  itemId: number;
  x: number;
  y: number;
  amount: number;
}

export interface WorldState {
  name: string;
  version: number;
  width: number;
  height: number;
  tiles: TileCell[];
  drops: Map<number, DroppedObject>;
  lastDropUid: number;
  weatherId: number;
}

export interface AvatarClothes {
  hair: number;
  shirt: number;
  pants: number;
  feet: number;
  face: number;
  hand: number;
  back: number;
  mask: number;
  necklace: number;
  ances: number;
}

export interface AvatarEntity {
  netID: number;
  userID: number;
  name: string;
  rawName: string;
  isLocal: boolean;
  invis: boolean;
  x: number;
  y: number;
  vx: number;
  vy: number;
  /** Remote interpolation target coordinates. */
  targetX: number;
  targetY: number;
  facingLeft: boolean;
  onGround: boolean;
  walkPhase: number;
  punchTimer: number;
  punchTileX: number;
  punchTileY: number;
  skinColor: number;
  clothes: AvatarClothes;
  selectedItem: number;
  /** Physics modifiers sent by `SET_CHARACTER_STATE`. */
  maxSpeed: number;
  gravity: number;
  jumpPower: number;
  charFlags: number;
  jumpsUsed: number;
  maxJumps: number;
  buildRange: number;
  punchRange: number;
  country: string;
  emote: string;
  emoteUntil: number;
}

export interface InventoryEntry {
  itemId: number;
  amount: number;
  equipped: boolean;
}

export type ChatChannel = "world" | "private" | "system" | "global";

export interface ChatMessage {
  id: number;
  text: string;
  timestamp: number;
  channel: ChatChannel;
  senderNetID?: number;
  senderName?: string;
  senderSkin?: number;
  senderClothes?: AvatarClothes;
}

export interface TalkBubble {
  netID: number;
  text: string;
  createdAt: number;
  expiresAt: number;
}

export interface InputState {
  left: boolean;
  right: boolean;
  up: boolean;
  down: boolean;
  jumpPressed: boolean;
  jumpHeld: boolean;
  punchHeld: boolean;
  /** Pointer coordinate in canvas CSS pixels (null when no active pointer). */
  pointerX: number | null;
  pointerY: number | null;
  pointerDown: boolean;
}

export function createDefaultClothes(): AvatarClothes {
  return {
    hair: 0,
    shirt: 0,
    pants: 0,
    feet: 0,
    face: 0,
    hand: 0,
    back: 0,
    mask: 0,
    necklace: 0,
    ances: 0,
  };
}
