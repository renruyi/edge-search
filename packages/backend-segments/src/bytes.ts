/**
 * Binary helpers: a growable byte writer, a cursor reader, LEB128 varints and fixed-width little-endian numbers.
 *
 * @module
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

export const utf8 = (s: string): Uint8Array => enc.encode(s);
export const fromUtf8 = (b: Uint8Array): string => dec.decode(b);

/** An append-only byte buffer that grows geometrically. */
export class ByteWriter {
  private buf: Uint8Array;
  private view: DataView;
  length = 0;

  constructor(initial = 1024) {
    this.buf = new Uint8Array(initial);
    this.view = new DataView(this.buf.buffer);
  }

  private room(n: number): void {
    if (this.length + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.length + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }

  /** Unsigned LEB128 (values up to 2^53). */
  varint(v: number): void {
    this.room(8);
    while (v >= 0x80) {
      this.buf[this.length++] = (v % 0x80) | 0x80;
      v = Math.floor(v / 0x80);
    }
    this.buf[this.length++] = v;
  }

  u8(v: number): void {
    this.room(1);
    this.buf[this.length++] = v;
  }

  u16(v: number): void {
    this.room(2);
    this.view.setUint16(this.length, v, true);
    this.length += 2;
  }

  u32(v: number): void {
    this.room(4);
    this.view.setUint32(this.length, v, true);
    this.length += 4;
  }

  i32(v: number): void {
    this.room(4);
    this.view.setInt32(this.length, v, true);
    this.length += 4;
  }

  f64(v: number): void {
    this.room(8);
    this.view.setFloat64(this.length, v, true);
    this.length += 8;
  }

  bytes(b: Uint8Array): void {
    this.room(b.length);
    this.buf.set(b, this.length);
    this.length += b.length;
  }

  /** varint length + UTF-8 bytes. */
  str(s: string): void {
    const b = enc.encode(s);
    this.varint(b.length);
    this.bytes(b);
  }

  /** A view of the written bytes (shares memory until the next write). */
  view_(): Uint8Array {
    return this.buf.subarray(0, this.length);
  }

  /** A copy of the written bytes. */
  finish(): Uint8Array {
    return this.buf.slice(0, this.length);
  }

  reset(): void {
    this.length = 0;
  }
}

/** Sequential reader over a byte array. */
export class ByteReader {
  pos: number;
  private readonly view: DataView;

  constructor(
    readonly buf: Uint8Array,
    start = 0,
  ) {
    this.pos = start;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  get done(): boolean {
    return this.pos >= this.buf.length;
  }

  varint(): number {
    let v = 0;
    let mul = 1;
    for (;;) {
      const b = this.buf[this.pos++]!;
      if (b === undefined) throw new RangeError('varint past end');
      v += (b & 0x7f) * mul;
      if (b < 0x80) return v;
      mul *= 0x80;
    }
  }

  u8(): number {
    return this.buf[this.pos++]!;
  }

  u16(): number {
    const v = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }

  u32(): number {
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  i32(): number {
    const v = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  f64(): number {
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  bytes(n: number): Uint8Array {
    const b = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return b;
  }

  str(): string {
    const n = this.varint();
    const off = this.pos;
    this.pos += n;
    if (n === 0) return '';
    if (n <= 64) {
      const b = this.buf;
      let ascii = true;
      for (let i = off; i < off + n; i++) {
        if (b[i]! >= 0x80) {
          ascii = false;
          break;
        }
      }
      if (ascii) return decodeAsciiFast(b, off, n);
    }
    return dec.decode(this.buf.subarray(off, off + n));
  }
}

/** Fast ASCII string decoder for small byte slices (avoids TextDecoder C++ boundary & ConsString churn). */
export function decodeAsciiFast(b: Uint8Array, off: number, n: number): string {
  switch (n) {
    case 0:
      return '';
    case 1:
      return String.fromCharCode(b[off]!);
    case 2:
      return String.fromCharCode(b[off]!, b[off + 1]!);
    case 3:
      return String.fromCharCode(b[off]!, b[off + 1]!, b[off + 2]!);
    case 4:
      return String.fromCharCode(b[off]!, b[off + 1]!, b[off + 2]!, b[off + 3]!);
    case 5:
      return String.fromCharCode(b[off]!, b[off + 1]!, b[off + 2]!, b[off + 3]!, b[off + 4]!);
    case 6:
      return String.fromCharCode(b[off]!, b[off + 1]!, b[off + 2]!, b[off + 3]!, b[off + 4]!, b[off + 5]!);
    case 7:
      return String.fromCharCode(b[off]!, b[off + 1]!, b[off + 2]!, b[off + 3]!, b[off + 4]!, b[off + 5]!, b[off + 6]!);
    case 8:
      return String.fromCharCode(
        b[off]!,
        b[off + 1]!,
        b[off + 2]!,
        b[off + 3]!,
        b[off + 4]!,
        b[off + 5]!,
        b[off + 6]!,
        b[off + 7]!,
      );
    default: {
      // Chunked apply avoids stack overflow on large strings while creating 1 flat V8 OneByteString per chunk.
      let out = '';
      let i = off;
      const end = off + n;
      while (i < end) {
        const chunkEnd = Math.min(end, i + 1024);
        out += String.fromCharCode.apply(null, b.subarray(i, chunkEnd) as unknown as number[]);
        i = chunkEnd;
      }
      return out;
    }
  }
}

/** Little-endian fixed-width reads at an offset (no reader object). */
export function readU32(b: Uint8Array, at: number): number {
  return (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16)) + b[at + 3]! * 0x1000000;
}

export function readU16(b: Uint8Array, at: number): number {
  return b[at]! | (b[at + 1]! << 8);
}

export function readF64(b: Uint8Array, at: number): number {
  return new DataView(b.buffer, b.byteOffset + at, 8).getFloat64(0, true);
}

export function readI32(b: Uint8Array, at: number): number {
  return b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24);
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
