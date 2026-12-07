const textDecoder = new TextDecoder("utf-8", { fatal: false });
const textEncoder = new TextEncoder();

/** Bounds-checked little-endian binary reader over a Uint8Array slice. */
export class BinaryReader {
  private readonly view: DataView;
  public offset = 0;

  constructor(public readonly bytes: Uint8Array, startOffset = 0) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.offset = startOffset;
  }

  public get remaining(): number {
    return this.bytes.byteLength - this.offset;
  }

  public skip(count: number): void {
    this.offset = Math.min(this.bytes.byteLength, this.offset + Math.max(0, count));
  }

  public readU8(): number {
    if (this.offset + 1 > this.bytes.byteLength) throw new RangeError("unexpected eof reading u8");
    return this.bytes[this.offset++]!;
  }

  public readU16(): number {
    if (this.offset + 2 > this.bytes.byteLength) throw new RangeError("unexpected eof reading u16");
    const v = this.view.getUint16(this.offset, true);
    this.offset += 2;
    return v;
  }

  public readI16(): number {
    if (this.offset + 2 > this.bytes.byteLength) throw new RangeError("unexpected eof reading i16");
    const v = this.view.getInt16(this.offset, true);
    this.offset += 2;
    return v;
  }

  public readU32(): number {
    if (this.offset + 4 > this.bytes.byteLength) throw new RangeError("unexpected eof reading u32");
    const v = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return v;
  }

  public readI32(): number {
    if (this.offset + 4 > this.bytes.byteLength) throw new RangeError("unexpected eof reading i32");
    const v = this.view.getInt32(this.offset, true);
    this.offset += 4;
    return v;
  }

  public readI64AsNumber(): number {
    if (this.offset + 8 > this.bytes.byteLength) throw new RangeError("unexpected eof reading i64");
    const lo = this.view.getUint32(this.offset, true);
    const hi = this.view.getInt32(this.offset + 4, true);
    this.offset += 8;
    return hi * 4294967296 + lo;
  }

  public readF32(): number {
    if (this.offset + 4 > this.bytes.byteLength) throw new RangeError("unexpected eof reading f32");
    const v = this.view.getFloat32(this.offset, true);
    this.offset += 4;
    return v;
  }

  public readBytes(len: number): Uint8Array {
    if (len < 0 || this.offset + len > this.bytes.byteLength) {
      throw new RangeError(`unexpected eof reading ${len} bytes at ${this.offset}/${this.bytes.byteLength}`);
    }
    const slice = this.bytes.subarray(this.offset, this.offset + len);
    this.offset += len;
    return slice;
  }

  /** Reads a Growtopia u16-length-prefixed UTF-8 string. */
  public readStringU16(): string {
    const len = this.readU16();
    return textDecoder.decode(this.readBytes(len));
  }

  /** Reads a Variant u32-length-prefixed UTF-8 string. */
  public readStringU32(): string {
    const len = this.readU32();
    return textDecoder.decode(this.readBytes(len));
  }
}

export function decodeUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

export function encodeUtf8(str: string): Uint8Array {
  return textEncoder.encode(str);
}
