/** Official Growtopia backtick color code palette. */
const COLOR_MAP: Record<string, string> = {
  "0": "#ffffff",
  "1": "#adf4ff",
  "2": "#49fc00",
  "3": "#bfdaff",
  "4": "#ff271d",
  "5": "#ebb7ff",
  "6": "#ffca6f",
  "7": "#e6e6e6",
  "8": "#ff9445",
  "9": "#ffee7d",
  "!": "#d1fff9",
  "@": "#ffcdc9",
  "#": "#ff8ff3",
  "$": "#fffcc5",
  "^": "#b5ff97",
  "&": "#feebff",
  w: "#ffffff",
  o: "#fce6ba",
  b: "#1d1d1d",
  p: "#ffdfee",
  q: "#0c60a4",
  e: "#19b9ff",
  r: "#6fd357",
  t: "#2f830d",
  a: "#515151",
  s: "#9e9e9e",
  c: "#50ffff",
  "`": "", // reset marker
};

export interface ColorSegment {
  text: string;
  color: string;
}

/** Splits Growtopia backtick-colored text into styled segments (safe plain text, never HTML). */
export function parseGrowtopiaColors(input: string, defaultColor = "#ffffff"): ColorSegment[] {
  const segments: ColorSegment[] = [];
  const stack: string[] = [defaultColor];
  let buffer = "";

  const flush = () => {
    if (buffer.length > 0) {
      segments.push({ text: buffer, color: stack[stack.length - 1] ?? defaultColor });
      buffer = "";
    }
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === "`" && i + 1 < input.length) {
      const code = input[i + 1]!;
      if (code === "`") {
        flush();
        if (stack.length > 1) stack.pop();
        i++;
        continue;
      }
      const mapped = COLOR_MAP[code];
      if (mapped !== undefined) {
        flush();
        if (mapped) stack.push(mapped);
        i++;
        continue;
      }
    }
    buffer += ch;
  }
  flush();
  return segments;
}

/** Strips all Growtopia color codes to obtain plain text. */
export function stripGrowtopiaColors(input: string): string {
  return parseGrowtopiaColors(input)
    .map((s) => s.text)
    .join("");
}

/** Appends styled `<span>` nodes into a target DOM element without using `innerHTML`. */
export function renderColoredTextInto(target: HTMLElement, input: string, defaultColor = "#f5f7fb"): void {
  target.textContent = "";
  for (const seg of parseGrowtopiaColors(input, defaultColor)) {
    const span = document.createElement("span");
    span.textContent = seg.text;
    span.style.color = seg.color;
    target.appendChild(span);
  }
}
