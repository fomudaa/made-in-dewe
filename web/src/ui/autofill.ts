import type { ItemDatabase } from "../game/items";

export interface AutofillSuggestion {
  /** Text displayed in the gold-highlighted dropdown row. */
  label: string;
  /** Short hint rendered on the right (description or item ID). */
  hint: string;
  /** Full replacement text inserted into the chat input box. */
  insert: string;
  /** Optional item ID when suggesting from items.dat. */
  itemId?: number;
  kind: "command" | "emote" | "item";
}

interface CommandEntry {
  name: string;
  usage: string;
  desc: string;
  kind: "command" | "emote";
}

const COMMANDS: readonly CommandEntry[] = [
  { name: "/help", usage: "/help", desc: "List available commands", kind: "command" },
  { name: "/ping", usage: "/ping", desc: "Check latency", kind: "command" },
  { name: "/online", usage: "/online", desc: "Show online players", kind: "command" },
  { name: "/find", usage: "/find <item>", desc: "Find & get item dialog", kind: "command" },
  { name: "/search", usage: "/search <item>", desc: "Search items.dat", kind: "command" },
  { name: "/warp", usage: "/warp <world>", desc: "Teleport to a world", kind: "command" },
  { name: "/home", usage: "/home", desc: "Go to your home world", kind: "command" },
  { name: "/sethome", usage: "/sethome", desc: "Set current world as home", kind: "command" },
  { name: "/removehome", usage: "/removehome", desc: "Clear home world", kind: "command" },
  { name: "/daily", usage: "/daily", desc: "Daily challenge / bonus", kind: "command" },
  { name: "/sb", usage: "/sb <msg>", desc: "Super-Broadcast", kind: "command" },
  { name: "/sdb", usage: "/sdb <msg>", desc: "Super-Duper Broadcast", kind: "command" },
  { name: "/roles", usage: "/roles", desc: "Show server roles", kind: "command" },
  { name: "/ghost", usage: "/ghost", desc: "Toggle noclip ghost mode", kind: "command" },
  { name: "/pid", usage: "/pid", desc: "Inspect player ID", kind: "command" },
  { name: "/addgems", usage: "/addgems <amt>", desc: "Add gems (staff)", kind: "command" },
  { name: "/giverole", usage: "/giverole <name> <role>", desc: "Assign role (staff)", kind: "command" },
  { name: "/changename", usage: "/changename <name>", desc: "Change display name", kind: "command" },
  { name: "/clearworld", usage: "/clearworld", desc: "Clear unlocked tiles (staff)", kind: "command" },
  { name: "/save", usage: "/save", desc: "Save world now (staff)", kind: "command" },
];

export const EMOTE_LIST: readonly { name: string; label: string; icon: string }[] = [
  { name: "wave", label: "Wave", icon: "👋" },
  { name: "cheer", label: "Cheer", icon: "🙌" },
  { name: "dance", label: "Dance", icon: "💃" },
  { name: "dance2", label: "Dance 2", icon: "🕺" },
  { name: "love", label: "Love", icon: "❤️" },
  { name: "dab", label: "Dab", icon: "✨" },
  { name: "wink", label: "Wink", icon: "😉" },
  { name: "yes", label: "Yes", icon: "👍" },
  { name: "no", label: "No", icon: "👎" },
  { name: "omg", label: "OMG", icon: "😮" },
  { name: "sad", label: "Sad", icon: "😢" },
  { name: "shy", label: "Shy", icon: "😊" },
  { name: "sleep", label: "Sleep", icon: "💤" },
  { name: "shrug", label: "Shrug", icon: "🤷" },
  { name: "troll", label: "Troll", icon: "😏" },
  { name: "furious", label: "Furious", icon: "😠" },
  { name: "grumpy", label: "Grumpy", icon: "😒" },
  { name: "facepalm", label: "Facepalm", icon: "🤦" },
  { name: "foldarms", label: "Fold Arms", icon: "🙅" },
  { name: "march", label: "March", icon: "🥾" },
  { name: "rolleyes", label: "Roll Eyes", icon: "🙄" },
  { name: "sassy", label: "Sassy", icon: "💁" },
  { name: "smh", label: "SMH", icon: "😐" },
];

const ALL_COMMANDS: readonly CommandEntry[] = [
  ...COMMANDS,
  ...EMOTE_LIST.map((e) => ({ name: `/${e.name}`, usage: `/${e.name}`, desc: `Emote: ${e.label}`, kind: "emote" as const })),
];

const ITEM_ARG_PREFIX = /^(\/(?:find|search|give|item)\s+)(.+)$/i;

/** Cached sorted list of valid named items built lazily on first query. */
let cachedItemIndex: Array<{ id: number; name: string; lower: string }> | null = null;
let cachedItemCount = 0;

function getItemIndex(items: ItemDatabase): Array<{ id: number; name: string; lower: string }> {
  if (cachedItemIndex && cachedItemCount === items.count) return cachedItemIndex;
  const list: Array<{ id: number; name: string; lower: string }> = [];
  for (const def of items.all()) {
    if (!def.id || !def.name || def.name.startsWith("null_")) continue;
    list.push({ id: def.id, name: def.name, lower: def.name.toLowerCase() });
  }
  cachedItemIndex = list;
  cachedItemCount = items.count;
  return list;
}

/**
 * Computes up to `limit` command, emote, or `items.dat` item autofill suggestions
 * matching the current chat input (clean equivalent of gt-localhost NativeAutofill).
 */
export function queryAutofill(input: string, items: ItemDatabase, limit = 8): AutofillSuggestion[] {
  const trimmedStart = input.trimStart();
  if (!trimmedStart.startsWith("/")) return [];

  // Item name completion after `/find `, `/search `, `/give `, `/item `
  const itemMatch = ITEM_ARG_PREFIX.exec(trimmedStart);
  if (itemMatch) {
    const prefixCmd = itemMatch[1]!;
    const query = itemMatch[2]!.trim().toLowerCase();
    if (query.length < 2) return [];

    const index = getItemIndex(items);
    const startsWithHits: AutofillSuggestion[] = [];
    const containsHits: AutofillSuggestion[] = [];

    for (let i = 0; i < index.length; i++) {
      const entry = index[i]!;
      if (entry.lower.startsWith(query)) {
        startsWithHits.push({
          label: entry.name,
          hint: `#${entry.id}`,
          insert: `${prefixCmd}${entry.name}`,
          itemId: entry.id,
          kind: "item",
        });
        if (startsWithHits.length >= limit) break;
      } else if (containsHits.length < limit && entry.lower.includes(query)) {
        containsHits.push({
          label: entry.name,
          hint: `#${entry.id}`,
          insert: `${prefixCmd}${entry.name}`,
          itemId: entry.id,
          kind: "item",
        });
      }
    }

    return [...startsWithHits, ...containsHits].slice(0, limit);
  }

  // Only suggest commands while typing the first token
  if (trimmedStart.includes(" ")) return [];

  const q = trimmedStart.toLowerCase();
  const hits: AutofillSuggestion[] = [];
  for (const cmd of ALL_COMMANDS) {
    if (cmd.name.startsWith(q)) {
      const needsArg = cmd.usage.includes("<");
      hits.push({
        label: cmd.usage,
        hint: cmd.desc,
        insert: needsArg ? `${cmd.name} ` : cmd.name,
        kind: cmd.kind,
      });
      if (hits.length >= limit) break;
    }
  }
  return hits;
}
