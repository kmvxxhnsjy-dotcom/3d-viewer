/**
 * Bounds-checked cursor over an ArrayBuffer.
 *
 * Every parser in this directory reads formats that predate any notion of
 * defensive file handling, from media that has been copied between Amiga, Mac
 * and PC filesystems for thirty years. Reading past the end is the normal
 * failure mode, not an exceptional one, so it throws a typed error the viewer
 * can present as "couldn't parse" instead of a blank screen.
 */
export class Reader {
  constructor(buffer, { littleEndian = false, offset = 0 } = {}) {
    this.buffer = buffer instanceof ArrayBuffer ? buffer : buffer.buffer;
    this.view = new DataView(this.buffer);
    this.bytes = new Uint8Array(this.buffer);
    this.le = littleEndian;
    this.offset = offset;
  }

  get length() {
    return this.bytes.length;
  }

  get remaining() {
    return this.length - this.offset;
  }

  need(n) {
    if (n < 0 || this.offset + n > this.length) {
      throw new ParseError(
        `unexpected end of file: wanted ${n} bytes at 0x${this.offset.toString(16)}, ` +
          `only ${this.remaining} left`
      );
    }
  }

  seek(offset) {
    this.offset = offset;
    return this;
  }

  skip(n) {
    this.need(n);
    this.offset += n;
    return this;
  }

  align(n = 2) {
    if (this.offset % n !== 0) this.offset += n - (this.offset % n);
    return this;
  }

  u8() {
    this.need(1);
    return this.view.getUint8(this.offset++);
  }

  i8() {
    this.need(1);
    return this.view.getInt8(this.offset++);
  }

  u16(le = this.le) {
    this.need(2);
    const v = this.view.getUint16(this.offset, le);
    this.offset += 2;
    return v;
  }

  i16(le = this.le) {
    this.need(2);
    const v = this.view.getInt16(this.offset, le);
    this.offset += 2;
    return v;
  }

  u32(le = this.le) {
    this.need(4);
    const v = this.view.getUint32(this.offset, le);
    this.offset += 4;
    return v;
  }

  i32(le = this.le) {
    this.need(4);
    const v = this.view.getInt32(this.offset, le);
    this.offset += 4;
    return v;
  }

  f32(le = this.le) {
    this.need(4);
    const v = this.view.getFloat32(this.offset, le);
    this.offset += 4;
    return v;
  }

  f64(le = this.le) {
    this.need(8);
    const v = this.view.getFloat64(this.offset, le);
    this.offset += 8;
    return v;
  }

  /** Fixed-length byte slice, returned as a view onto the same buffer. */
  slice(n) {
    this.need(n);
    const out = this.bytes.subarray(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }

  /** Fixed-length text, trailing NULs and spaces trimmed. */
  fixedString(n) {
    const raw = this.slice(n);
    let end = raw.length;
    while (end > 0 && (raw[end - 1] === 0 || raw[end - 1] === 0x20)) end--;
    return latin1(raw.subarray(0, end));
  }

  /** NUL-terminated string, optionally padded to an even boundary (IFF style). */
  cString({ evenPad = false, max = Infinity } = {}) {
    const start = this.offset;
    let end = start;
    while (end < this.length && this.bytes[end] !== 0 && end - start < max) end++;
    const text = latin1(this.bytes.subarray(start, end));
    this.offset = Math.min(end + 1, this.length);
    if (evenPad && (end - start + 1) % 2 === 1) this.offset = Math.min(this.offset + 1, this.length);
    return text;
  }

  /** Four-character IFF-style tag. */
  tag() {
    return latin1(this.slice(4));
  }
}

export class ParseError extends Error {
  constructor(message, { format } = {}) {
    super(message);
    this.name = 'ParseError';
    this.format = format;
  }
}

export function latin1(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

/** Read the first `n` bytes as an ASCII tag without disturbing a live reader. */
export function magic(buffer, n = 4, at = 0) {
  const bytes = new Uint8Array(buffer, at, Math.min(n, buffer.byteLength - at));
  return latin1(bytes);
}

/**
 * ByteRun1 / PackBits decompression, shared by IFF-ILBM, PICT and TGA-adjacent
 * formats. Decodes into `out` until it is full or the source is exhausted.
 */
export function unpackBits(src, srcStart, srcEnd, out, outStart, outEnd) {
  let s = srcStart;
  let d = outStart;
  while (d < outEnd && s < srcEnd) {
    const n = (src[s++] << 24) >> 24; // sign-extend
    if (n >= 0) {
      const count = n + 1;
      for (let i = 0; i < count && d < outEnd && s < srcEnd; i++) out[d++] = src[s++];
    } else if (n !== -128) {
      const count = 1 - n;
      if (s >= srcEnd) break;
      const value = src[s++];
      for (let i = 0; i < count && d < outEnd; i++) out[d++] = value;
    }
    // n === -128 is a documented no-op.
  }
  return { srcUsed: s - srcStart, dstWritten: d - outStart };
}
