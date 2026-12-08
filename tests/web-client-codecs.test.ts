import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { PACKET_TYPE, TANK_PACKET_TYPE } from "../src/constants";
import { GameUpdatePacket } from "../src/game/packets/game-packet";
import { int64, Variant } from "../src/game/packets/variants";
import { encodeTextPacket as serverEncodeText } from "../src/game/network/transport";
import { initItems } from "../src/game/item/item-info";
import { generateDefaultWorld } from "../src/game/world/generation/default";
import { World } from "../src/game/world/world";
import { decodeRttexPixels } from "../web/src/assets/rttex";
import { parseGrowtopiaColors, stripGrowtopiaColors } from "../web/src/protocol/colors";
import { parseDialogMarkup, parseWorldSelectMenu } from "../web/src/protocol/dialog-parser";
import { parseStoreRequest } from "../web/src/protocol/store-parser";
import { stepLocalPhysics } from "../web/src/game/physics";
import { createDefaultClothes, type AvatarEntity, type InputState, type WorldState } from "../web/src/game/types";
import type { ItemDatabase } from "../web/src/game/items";
import { queryAutofill } from "../web/src/ui/autofill";
import {
  decodeIncomingPacket,
  decodeVariantList,
  encodeTankPacket,
  encodeTextPacket,
} from "../web/src/protocol/packets";
import { parseWorldMapData } from "../web/src/protocol/world-parser";

describe("web client RTTEX decoder (PoT stride + non-PoT crop)", () => {
  test("decodes both PoT and non-PoT real Growtopia v5.62 .rttex files without clipping or stride corruption", async () => {
    const cases = [
      { file: "tiles_page1.rttex", w: 1024, h: 1024, pw: 1024, ph: 1024 },
      { file: "cloud.rttex", w: 197, h: 111, pw: 256, ph: 128 },
      { file: "sun.rttex", w: 161, h: 159, pw: 256, ph: 256 },
      { file: "hills1_growtopia.rttex", w: 1397, h: 274, pw: 2048, ph: 512 },
      { file: "player_arm.rttex", w: 6, h: 10, pw: 8, ph: 16 },
    ];

    for (const c of cases) {
      const raw = new Uint8Array(readFileSync(`growserver-cache/public/growtopia/game/${c.file}`));
      const decoded = await decodeRttexPixels(raw);
      expect(decoded.width).toBe(c.w);
      expect(decoded.height).toBe(c.h);
      expect(decoded.paddedWidth).toBe(c.pw);
      expect(decoded.paddedHeight).toBe(c.ph);
      expect(decoded.rgba.byteLength).toBe(c.w * c.h * 4);

      // Confirm visible pixels actually landed inside the cropped rectangle (not blank padding).
      let opaquePixels = 0;
      for (let i = 3; i < decoded.rgba.length; i += 4) {
        if (decoded.rgba[i]! > 0) opaquePixels++;
      }
      expect(opaquePixels).toBeGreaterThan(0);
    }
  });
});

describe("web client protocol codecs match GrowServer wire output", () => {
  test("text, tank, and variant (including SIGNED_INT64) round-trip identically", () => {
    const srvText = serverEncodeText(PACKET_TYPE.GAME_MESSAGE, "action|play_sfx", "file|audio/jump.wav");
    const cliText = encodeTextPacket(PACKET_TYPE.GAME_MESSAGE, "action|play_sfx", "file|audio/jump.wav");
    expect(Buffer.from(cliText).equals(srvText)).toBe(true);

    const decodedText = decodeIncomingPacket(srvText);
    expect(decodedText.kind).toBe("text");
    if (decodedText.kind === "text") {
      expect(decodedText.map.get("action")?.[0]).toBe("play_sfx");
      expect(decodedText.map.get("file")?.[0]).toBe("audio/jump.wav");
    }

    const srvTank = GameUpdatePacket.create({
      type: TANK_PACKET_TYPE.STATE,
      netID: 7,
      flags: 0x30,
      posX: 320.5,
      posY: 640.25,
      tileX: 10,
      tileY: 20,
    }).parse()!;
    const cliTank = encodeTankPacket({
      type: TANK_PACKET_TYPE.STATE,
      netID: 7,
      flags: 0x30,
      posX: 320.5,
      posY: 640.25,
      tileX: 10,
      tileY: 20,
    });
    expect(Buffer.from(cliTank).equals(srvTank)).toBe(true);

    const buxRaw = Variant.from({ netID: 3 }, "OnSetBux", int64(4_500_000_001), 1).parse();
    const buxPacket = decodeIncomingPacket(new Uint8Array(buxRaw));
    expect(buxPacket.kind).toBe("tank");
    if (buxPacket.kind === "tank") {
      const vl = decodeVariantList(buxPacket.tank);
      expect(vl?.name).toBe("OnSetBux");
      expect(vl?.netID).toBe(3);
      expect(vl?.args[0]).toBe(4_500_000_001);
      expect(vl?.args[1]).toBe(1);
    }
  });

  test("parses a full freshly generated GrowServer World.serialize() payload", async () => {
    await initItems();
    const world = new World(generateDefaultWorld("WEBTEST"));
    // Place a sign with text and spawn a drop to verify tile extra + tail drop alignment.
    const signTile = world.getTileAt(10, 22)!;
    signTile.fg = 20;
    signTile.flags |= 0x0001;
    signTile.sign = { label: "Hello Browser!" };
    world.data.dropped.uid = 1;
    world.data.dropped.items.push({
      id: 2,
      x: 320,
      y: 704,
      amount: 5,
      uid: 1,
      block: { x: 10, y: 22 },
    });

    const bytes = new Uint8Array(world.serialize());
    const parsed = parseWorldMapData(bytes);

    expect(parsed.name).toBe("WEBTEST");
    expect(parsed.width).toBe(world.width);
    expect(parsed.height).toBe(world.height);
    expect(parsed.tiles.length).toBe(world.width * world.height);
    expect(parsed.tiles[10 + 22 * parsed.width]?.label).toBe("Hello Browser!");
    expect(parsed.drops.size).toBe(1);
    expect(parsed.drops.get(1)?.itemId).toBe(2);
    expect(parsed.drops.get(1)?.amount).toBe(5);
    expect(parsed.weatherId).toBe(world.data.weather.id);
  });

  test("parses Growtopia color codes, dialogs, and world select menus", () => {
    const segs = parseGrowtopiaColors("Hello `2Green`4Red`` Normal");
    expect(stripGrowtopiaColors("Hello `2Green`4Red`` Normal")).toBe("Hello GreenRed Normal");
    expect(segs.some((s) => s.text === "Green" && s.color === "#49fc00")).toBe(true);

    const dlg = parseDialogMarkup(
      [
        "set_default_color|`o",
        "add_label_with_icon|big|`wThe GrowServer Gazette``|left|5016|",
        "add_image_button||growserver/interface/banner.rttex|bannerlayout|||",
        "add_text_input|label|Sign text|Hi|40|",
        "embed_data|tilex|10",
        "end_dialog|sign_edit|Cancel|OK|",
      ].join("\n"),
    );
    expect(dlg.name).toBe("sign_edit");
    expect(dlg.embedded).toEqual([{ key: "tilex", value: "10" }]);
    expect(dlg.nodes.some((n) => n.kind === "image_button" && n.path === "growserver/interface/banner.rttex")).toBe(true);

    const menu = parseWorldSelectMenu(
      "add_heading|Top Worlds|\nadd_floater|START|3|0.5|0x8295c3ff|\nadd_floater|TRADE|1|0.5|0x8295c3ff|\n",
    );
    expect(menu.map((m) => [m.name, m.count])).toEqual([
      ["START", 3],
      ["TRADE", 1],
    ]);
  });

  test("parses OnStoreRequest 6-tab pages (gem + Growtoken products, banners, active tab)", () => {
    const page = parseStoreRequest(
      [
        "set_description_text|Welcome to the Growtopia Store!",
        "add_tab_button|main_menu|Home|interface/large/gui_store_top_scale9.rttex|Featured|1|0|",
        "add_tab_button|locks_menu|Locks|interface/large/gui_store_top_scale9.rttex|Protect worlds|0|1|",
        "add_banner|interface/large/game_title.rttex|0|1|",
        "add_button|world_lock|`2World Lock|game/tiles_page1.rttex|Locks an entire world!|4|5|2000|",
        "add_button|focused_eyes|`9Focused Eyes|game/player_eyes.rttex|Laser stare!|0|0|-100|",
        "select_item|world_lock|",
      ].join("\n"),
    );
    expect(page.description).toBe("Welcome to the Growtopia Store!");
    expect(page.bannerTexture).toBe("interface/large/game_title.rttex");
    expect(page.tabs.length).toBe(2);
    expect(page.tabs[0]?.active).toBe(true);
    expect(page.tabs[1]?.id).toBe("locks_menu");
    expect(page.products.length).toBe(2);
    expect(page.products[0]).toMatchObject({ id: "world_lock", cost: 2000, currency: "gems", tx: 4, ty: 5 });
    expect(page.products[1]).toMatchObject({ id: "focused_eyes", cost: 100, currency: "growtokens", rawCost: -100 });
    expect(page.selectedId).toBe("world_lock");
  });

  test("autofill resolves slash commands, emotes, and items.dat entries", () => {
    const fakeItems = {
      *all() {
        yield { id: 2, name: "Dirt", rarity: 1 };
        yield { id: 242, name: "World Lock", rarity: 50 };
        yield { id: 1796, name: "Diamond Lock", rarity: 100 };
      },
    } as unknown as ItemDatabase;

    const cmds = queryAutofill("/da", fakeItems, 8);
    expect(cmds.some((c) => c.label.startsWith("/daily") || c.label.startsWith("/dance"))).toBe(true);

    const itemHits = queryAutofill("/find world", fakeItems, 8);
    expect(itemHits.length).toBeGreaterThan(0);
    expect(itemHits[0]?.itemId).toBe(242);
    expect(itemHits[0]?.insert).toBe("/find World Lock");
  });

  test("negative gravity activates FloatingPhysics upward lift cleanly", () => {
    const world: WorldState = {
      name: "FLOAT",
      width: 10,
      height: 10,
      tiles: Array.from({ length: 100 }, () => ({ fg: 0, bg: 0, flags: 0, damage: 0, damageResetAt: 0 })),
      drops: new Map(),
      weatherId: 0,
      baseWeatherId: 0,
    };
    const emptyItems = { get: () => undefined } as unknown as ItemDatabase;
    const avatar: AvatarEntity = {
      netID: 1,
      userID: 1,
      name: "Floater",
      rawName: "Floater",
      isLocal: true,
      invis: false,
      x: 160,
      y: 200,
      vx: 0,
      vy: 0,
      targetX: 160,
      targetY: 200,
      facingLeft: false,
      onGround: true,
      walkPhase: 0,
      punchTimer: 0,
      punchTileX: 0,
      punchTileY: 0,
      skinColor: 0x8295c3ff,
      clothes: createDefaultClothes(),
      selectedItem: 18,
      maxSpeed: 250,
      gravity: -40,
      jumpPower: 430,
      charFlags: 0,
      jumpsUsed: 0,
      maxJumps: 2,
      buildRange: 3,
      punchRange: 3,
      country: "",
      emote: "",
      emoteUntil: 0,
    };
    const idle: InputState = {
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

    const startY = avatar.y;
    for (let i = 0; i < 20; i++) stepLocalPhysics(avatar, world, emptyItems, idle, 1 / 60);
    expect(avatar.y).toBeLessThan(startY);
    expect(avatar.vy).toBeLessThan(0);
    expect(avatar.vy).toBeGreaterThanOrEqual(-165);
  });
});
