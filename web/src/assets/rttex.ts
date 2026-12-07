/** Decoded RGBA texture paired with its unpadded logical dimensions. */
export interface DecodedTexture {
  readonly source: CanvasImageSource;
  readonly width: number;
  readonly height: number;
  readonly paddedWidth: number;
  readonly paddedHeight: number;
}

const RTPACK_HEADER_SIZE = 32;
const RTTXTR_HEADER_SIZE = 124;

function readAscii(bytes: Uint8Array, start: number, len: number): string {
  let out = "";
  for (let i = 0; i < len && start + i < bytes.byteLength; i++) {
    out += String.fromCharCode(bytes[start + i]!);
  }
  return out;
}

/** Decompresses a zlib-wrapped buffer using the browser's native DecompressionStream. */
export async function inflateZlib(compressed: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream("deflate"));
  const ab = await new Response(stream).arrayBuffer();
  return new Uint8Array(ab);
}

/**
 * Pure RGBA pixel decoder for Growtopia `.rttex` (`RTPACK` + `RTTXTR`).
 * Uses the padded power-of-two `width`/`height` row stride when flipping OpenGL
 * bottom-up pixels, then crops cleanly to `originalWidth` x `originalHeight`.
 */
export async function decodeRttexPixels(raw: Uint8Array): Promise<{
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  paddedWidth: number;
  paddedHeight: number;
}> {
  if (raw.byteLength < RTPACK_HEADER_SIZE) {
    throw new Error(`rttex buffer too short (${raw.byteLength} bytes)`);
  }

  let body = raw;
  const outerMagic = readAscii(raw, 0, 6);
  if (outerMagic === "RTPACK") {
    const compressionType = raw[16] ?? 0;
    const payload = raw.subarray(RTPACK_HEADER_SIZE);
    body = compressionType === 1 ? await inflateZlib(payload) : payload;
  }

  if (body.byteLength < RTTXTR_HEADER_SIZE || readAscii(body, 0, 6) !== "RTTXTR") {
    throw new Error(`invalid RTTXTR header magic: ${readAscii(body, 0, 6)}`);
  }

  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const paddedHeight = view.getInt32(8, true);
  const paddedWidth = view.getInt32(12, true);
  const format = view.getInt32(16, true);
  const rawOrigHeight = view.getInt32(20, true);
  const rawOrigWidth = view.getInt32(24, true);
  const usesAlpha = body[28] !== 0;

  if (format !== 5121) {
    throw new Error(`unsupported RTTEX pixel format: ${format}`);
  }
  if (paddedWidth <= 0 || paddedHeight <= 0 || paddedWidth > 8192 || paddedHeight > 8192) {
    throw new Error(`invalid RTTEX dimensions: ${paddedWidth}x${paddedHeight}`);
  }

  const width = rawOrigWidth > 0 && rawOrigWidth <= paddedWidth ? rawOrigWidth : paddedWidth;
  const height = rawOrigHeight > 0 && rawOrigHeight <= paddedHeight ? rawOrigHeight : paddedHeight;
  const bpp = usesAlpha ? 4 : 3;
  const pixelOffset = RTTXTR_HEADER_SIZE;
  const needed = pixelOffset + paddedWidth * paddedHeight * bpp;
  if (body.byteLength < needed) {
    throw new Error(`truncated RTTEX pixel data: have ${body.byteLength}, need ${needed}`);
  }

  const rgba = new Uint8ClampedArray(width * height * 4);
  const srcStride = paddedWidth * bpp;

  for (let y = 0; y < height; y++) {
    // Proton SDK stores rows bottom-up inside the PoT backing store with the
    // visible image anchored at the top rows (`paddedHeight - 1` down to `paddedHeight - height`).
    const srcRowStart = pixelOffset + (paddedHeight - 1 - y) * srcStride;
    const dstRowStart = y * width * 4;

    if (bpp === 4) {
      rgba.set(body.subarray(srcRowStart, srcRowStart + width * 4), dstRowStart);
    } else {
      for (let x = 0; x < width; x++) {
        const s = srcRowStart + x * 3;
        const d = dstRowStart + x * 4;
        rgba[d] = body[s]!;
        rgba[d + 1] = body[s + 1]!;
        rgba[d + 2] = body[s + 2]!;
        rgba[d + 3] = 255;
      }
    }
  }

  return { rgba, width, height, paddedWidth, paddedHeight };
}

/** Decodes an `.rttex` byte buffer into a GPU-friendly canvas / ImageBitmap. */
export async function decodeRttexToTexture(raw: Uint8Array): Promise<DecodedTexture> {
  const { rgba, width, height, paddedWidth, paddedHeight } = await decodeRttexPixels(raw);
  const pixelCopy = new Uint8ClampedArray(rgba.byteLength);
  pixelCopy.set(rgba);
  const imageData = new ImageData(pixelCopy, width, height);

  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(imageData);
    return { source: bitmap, width, height, paddedWidth, paddedHeight };
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (ctx) ctx.putImageData(imageData, 0, 0);
  return { source: canvas, width, height, paddedWidth, paddedHeight };
}

/** Decodes standard PNG/WebP/JPEG bytes (for future custom pixel-art AssetProvider packs). */
export async function decodeStandardImageToTexture(raw: Uint8Array, mime = "image/png"): Promise<DecodedTexture> {
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  const blob = new Blob([copy], { type: mime });
  const bitmap = await createImageBitmap(blob);
  return {
    source: bitmap,
    width: bitmap.width,
    height: bitmap.height,
    paddedWidth: bitmap.width,
    paddedHeight: bitmap.height,
  };
}
