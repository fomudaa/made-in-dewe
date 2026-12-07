/** Parsed Growtopia `OnDialogRequest` directive. */
export type DialogNode =
  | { kind: "label"; text: string; size: "small" | "big"; itemId?: number }
  | { kind: "textbox"; text: string }
  | { kind: "smalltext"; text: string }
  | { kind: "spacer"; size: "small" | "big" }
  | { kind: "button"; name: string; label: string; itemId?: number; count?: string }
  | { kind: "image_button"; name: string; path: string; label?: string }
  | { kind: "text_input"; name: string; label: string; value: string; maxLength: number; isPassword: boolean }
  | { kind: "checkbox"; name: string; label: string; checked: boolean }
  | { kind: "item_picker"; name: string; label: string; prompt: string };

export interface ParsedDialog {
  name: string;
  defaultColor: string;
  cancelLabel: string;
  submitLabel: string;
  quickExit: boolean;
  embedded: Array<{ key: string; value: string }>;
  nodes: DialogNode[];
}

/**
 * Parses Growtopia's line-based `OnDialogRequest` markup into structured nodes
 * so dialogs can be rendered safely as DOM forms.
 */
export function parseDialogMarkup(raw: string): ParsedDialog {
  const result: ParsedDialog = {
    name: "",
    defaultColor: "#fce6ba",
    cancelLabel: "",
    submitLabel: "",
    quickExit: false,
    embedded: [],
    nodes: [],
  };

  for (const rawLine of raw.replace(/\r/g, "").split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split("|");
    const cmd = parts[0] ?? "";

    switch (cmd) {
      case "set_default_color":
        if (parts[1]?.includes("`w")) result.defaultColor = "#ffffff";
        else if (parts[1]?.includes("`o")) result.defaultColor = "#fce6ba";
        break;
      case "add_label":
        result.nodes.push({
          kind: "label",
          size: parts[1] === "big" ? "big" : "small",
          text: parts[2] ?? "",
        });
        break;
      case "add_label_with_icon":
      case "add_label_with_ele_icon":
        result.nodes.push({
          kind: "label",
          size: parts[1] === "big" ? "big" : "small",
          text: parts[2] ?? "",
          itemId: Number.parseInt(parts[4] ?? "0", 10) || undefined,
        });
        break;
      case "add_textbox":
        result.nodes.push({ kind: "textbox", text: parts[1] ?? "" });
        break;
      case "add_smalltext":
        result.nodes.push({ kind: "smalltext", text: parts[1] ?? "" });
        break;
      case "add_spacer":
        result.nodes.push({ kind: "spacer", size: parts[1] === "big" ? "big" : "small" });
        break;
      case "add_button":
        result.nodes.push({
          kind: "button",
          name: parts[1] ?? "",
          label: parts[2] ?? parts[1] ?? "Button",
        });
        break;
      case "add_button_with_icon":
        result.nodes.push({
          kind: "button",
          name: parts[1] ?? "",
          label: parts[2] ?? parts[1] ?? "",
          itemId: Number.parseInt(parts[4] ?? "0", 10) || undefined,
          count: parts[5] || undefined,
        });
        break;
      case "add_image_button":
        if (parts[2]) {
          result.nodes.push({
            kind: "image_button",
            name: parts[1] ?? "",
            path: parts[2],
            label: parts[4] || undefined,
          });
        }
        break;
      case "add_text_input":
      case "add_text_input_password":
        result.nodes.push({
          kind: "text_input",
          name: parts[1] ?? "",
          label: parts[2] ?? "",
          value: parts[3] ?? "",
          maxLength: Math.max(1, Number.parseInt(parts[4] ?? "64", 10) || 64),
          isPassword: cmd === "add_text_input_password",
        });
        break;
      case "add_checkbox":
        result.nodes.push({
          kind: "checkbox",
          name: parts[1] ?? "",
          label: parts[2] ?? "",
          checked: parts[3] === "1",
        });
        break;
      case "add_item_picker":
        result.nodes.push({
          kind: "item_picker",
          name: parts[1] ?? "",
          label: parts[2] ?? "Choose Item",
          prompt: parts[3] ?? "",
        });
        break;
      case "embed_data":
        if (parts[1]) {
          result.embedded.push({ key: parts[1], value: parts[2] ?? "" });
        }
        break;
      case "add_quick_exit":
        result.quickExit = true;
        break;
      case "end_dialog":
        result.name = parts[1] ?? "";
        result.cancelLabel = parts[2] ?? "";
        result.submitLabel = parts[3] ?? "";
        break;
      default:
        break;
    }
  }

  return result;
}

/** Parsed world entry from `OnRequestWorldSelectMenu`. */
export interface WorldMenuEntry {
  name: string;
  count: number;
  category: string;
  color: string;
}

/** Extracts world buttons/floaters from `OnRequestWorldSelectMenu` markup. */
export function parseWorldSelectMenu(raw: string): WorldMenuEntry[] {
  const entries: WorldMenuEntry[] = [];
  let category = "Worlds";

  for (const rawLine of raw.replace(/\r/g, "").split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split("|");
    const cmd = parts[0];

    if (cmd === "add_heading") {
      category = (parts[1] ?? "Worlds").replace(/`./g, "").replace(/<[^>]*>/g, "").trim() || "Worlds";
    } else if (cmd === "add_floater") {
      const name = (parts[1] ?? "").trim().toUpperCase();
      if (!name) continue;
      const count = Number.parseInt(parts[2] ?? "0", 10) || 0;
      const colorHex = parts[4] ?? "";
      entries.push({
        name,
        count,
        category,
        color: colorHex.startsWith("0x") ? `#${colorHex.slice(2, 8)}` : "#3c8ce7",
      });
    } else if (cmd === "add_button") {
      const name = (parts[1] ?? "").trim().toUpperCase();
      if (!name || name === "EXIT") continue;
      if (!entries.some((e) => e.name === name)) {
        entries.push({ name, count: 0, category, color: "#3c8ce7" });
      }
    }
  }

  return entries;
}
