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
});
