/**
 * Parser for GrowServer's `OnStoreRequest` wire format (`src/game/network/store-handler.ts`).
 */

export interface StoreTabItem {
  id: string;
  label: string;
  texture: string;
  active: boolean;
  iconIndex: number;
  description: string;
}

export interface StoreProductItem {
  id: string;
  name: string;
  texture: string;
  description: string;
  tx: number;
  ty: number;
  /** Positive = Gems, negative = Growtokens. */
  rawCost: number;
  cost: number;
  currency: "gems" | "growtokens";
}

export interface ParsedStorePage {
  description: string;
  bannerTexture?: string;
  tabs: StoreTabItem[];
  products: StoreProductItem[];
  selectedId?: string;
}

export function parseStoreRequest(raw: string): ParsedStorePage {
  const page: ParsedStorePage = {
    description: "",
    tabs: [],
    products: [],
  };

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split("|");
    const cmd = parts[0];

    if (cmd === "set_description_text") {
      page.description = parts[1] ?? "";
    } else if (cmd === "add_banner") {
      const tex = parts[1]?.trim();
      if (tex) page.bannerTexture = tex;
    } else if (cmd === "add_tab_button") {
      const id = parts[1] ?? "";
      const label = parts[2] ?? id;
      const texture = parts[3] ?? "";
      const description = parts[4] ?? "";
      const active = parts[5] === "1";
      const iconIndex = Number.parseInt(parts[6] ?? "0", 10) || 0;
      if (id) {
        page.tabs.push({ id, label, texture, active, iconIndex, description });
      }
    } else if (cmd === "add_button") {
      const id = parts[1] ?? "";
      const name = parts[2] ?? id;
      const texture = parts[3] ?? "";
      const description = parts[4] ?? "";
      const tx = Number.parseInt(parts[5] ?? "0", 10) || 0;
      const ty = Number.parseInt(parts[6] ?? "0", 10) || 0;
      const rawCost = Number.parseInt(parts[7] ?? "0", 10) || 0;
      if (id) {
        page.products.push({
          id,
          name,
          texture,
          description,
          tx,
          ty,
          rawCost,
          cost: Math.abs(rawCost),
          currency: rawCost < 0 ? "growtokens" : "gems",
        });
      }
    } else if (cmd === "select_item") {
      const sel = parts[1]?.trim();
      if (sel) page.selectedId = sel;
    }
  }

  return page;
}
