import type { AssetProvider } from "../assets/provider";

const dataUrlCache = new Map<string, string>();
const inflight = new Map<string, Promise<string | null>>();

/**
 * Decodes an official Growtopia `.rttex` interface texture via the active `AssetProvider`
 * and caches a crisp PNG data URL so standard DOM `<img>` / CSS elements can display it.
 */
export async function getRttexImageUrl(provider: AssetProvider, logicalPath: string): Promise<string | null> {
  const cached = dataUrlCache.get(logicalPath);
  if (cached) return cached;
  const pending = inflight.get(logicalPath);
  if (pending) return pending;

  const task = (async (): Promise<string | null> => {
    const tex = await provider.getTexture(logicalPath);
    if (!tex) return null;
    const canvas = document.createElement("canvas");
    canvas.width = tex.width;
    canvas.height = tex.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(tex.source, 0, 0);
    const url = canvas.toDataURL("image/png");
    dataUrlCache.set(logicalPath, url);
    return url;
  })().finally(() => inflight.delete(logicalPath));

  inflight.set(logicalPath, task);
  return task;
}

/** Applies a decoded `.rttex` sprite onto an `<img>` element when loaded. */
export function bindRttexImg(
  provider: AssetProvider,
  img: HTMLImageElement,
  logicalPath: string,
  onReady?: () => void,
): void {
  const cached = dataUrlCache.get(logicalPath);
  if (cached) {
    if (img.src !== cached) img.src = cached;
    img.dataset.loaded = "1";
    onReady?.();
    return;
  }
  void getRttexImageUrl(provider, logicalPath).then((url) => {
    if (!url) return;
    img.src = url;
    img.dataset.loaded = "1";
    onReady?.();
  });
}

/** Extracts a single cell from a `.rttex` sprite sheet onto a target canvas (used for Store & item icons). */
export function drawRttexCell(
  provider: AssetProvider,
  canvas: HTMLCanvasElement,
  logicalPath: string,
  tx: number,
  ty: number,
  cellW = 32,
  cellH = 32,
): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingEnabled = false;

  const tex = provider.getTextureSync(logicalPath);
  if (!tex) {
    void provider.getTexture(logicalPath).then((loaded) => {
      if (loaded) drawRttexCell(provider, canvas, logicalPath, tx, ty, cellW, cellH);
    });
    return;
  }

  const sx = tx * cellW;
  const sy = ty * cellH;
  if (sx + cellW <= tex.width && sy + cellH <= tex.height) {
    ctx.drawImage(tex.source, sx, sy, cellW, cellH, 0, 0, canvas.width, canvas.height);
  } else {
    ctx.drawImage(tex.source, 0, 0, tex.width, tex.height, 0, 0, canvas.width, canvas.height);
  }
}
