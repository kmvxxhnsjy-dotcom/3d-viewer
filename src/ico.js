import { Reader, ParseError } from './binary.js';

/**
 * Windows icon/cursor reader (.ICO / .CUR).
 *
 * A directory of images, each stored either as an embedded PNG (Vista and
 * later) or as a headerless BMP whose DIB height is doubled to make room for
 * a 1-bit AND transparency mask below the colour data.
 */

export function isIco(buffer) {
  if (buffer.byteLength < 6) return false;
  const v = new DataView(buffer);
  const type = v.getUint16(2, true);
  const count = v.getUint16(4, true);
  return v.getUint16(0, true) === 0 && (type === 1 || type === 2) && count > 0 && count < 512;
}

export function parseIco(buffer) {
  if (!isIco(buffer)) throw new ParseError('not an ICO/CUR file', { format: 'ico' });
  const reader = new Reader(buffer, { littleEndian: true });
  reader.u16();
  const type = reader.u16();
  const count = reader.u16();

  const entries = [];
  for (let i = 0; i < count; i++) {
    const width = reader.u8() || 256;
    const height = reader.u8() || 256;
    const colors = reader.u8();
    reader.u8();
    reader.u16(); // planes / hotspot x
    const bitCount = reader.u16(); // bit depth / hotspot y
    const bytes = reader.u32();
    const offset = reader.u32();
    if (offset + bytes > buffer.byteLength) continue;
    entries.push({ width, height, colors, bitCount, bytes, offset });
  }
  if (entries.length === 0) throw new ParseError('icon directory is empty', { format: 'ico' });

  const images = [];
  for (const entry of entries) {
    try {
      images.push(decodeEntry(buffer, entry));
    } catch (err) {
      images.push({ ...entry, error: err.message });
    }
  }

  const usable = images.filter((i) => i.rgba);
  if (usable.length === 0) {
    throw new ParseError(`no decodable images among ${entries.length} entries`, { format: 'ico' });
  }

  // Present the largest, deepest image as the primary preview.
  const best = usable.reduce((a, b) =>
    b.width * b.height > a.width * a.height ||
    (b.width * b.height === a.width * a.height && b.bitCount > a.bitCount)
      ? b
      : a
  );

  return {
    format: type === 2 ? 'cur' : 'ico',
    width: best.width,
    height: best.height,
    rgba: best.rgba,
    images,
    info: { entries: entries.length, decoded: usable.length, sizes: usable.map((i) => `${i.width}x${i.height}@${i.bitCount || '?'}`) },
  };
}

function decodeEntry(buffer, entry) {
  const bytes = new Uint8Array(buffer, entry.offset, entry.bytes);
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    // Embedded PNG — hand the raw bytes back so the browser decodes it.
    return { ...entry, png: bytes.slice(), rgba: null, isPng: true };
  }
  return { ...entry, ...decodeDib(buffer, entry) };
}

function decodeDib(buffer, entry) {
  const reader = new Reader(buffer, { littleEndian: true, offset: entry.offset });
  const headerSize = reader.u32();
  if (headerSize !== 40 && headerSize !== 108 && headerSize !== 124) {
    throw new ParseError(`unsupported DIB header size ${headerSize}`, { format: 'ico' });
  }
  const width = reader.i32();
  const doubledHeight = reader.i32();
  const height = Math.abs(doubledHeight) / 2;
  reader.u16(); // planes
  const bitCount = reader.u16();
  reader.u32(); // compression
  reader.u32(); // image size
  reader.skip(16); // pixels-per-metre, colours used/important

  reader.seek(entry.offset + headerSize);

  let palette = null;
  if (bitCount <= 8) {
    const paletteEntries = 1 << bitCount;
    palette = reader.slice(paletteEntries * 4);
  }

  const rowBytes = (((width * bitCount + 31) >> 5) << 2);
  const maskRowBytes = (((width + 31) >> 5) << 2);
  const pixels = reader.slice(rowBytes * height);
  let mask = null;
  try {
    mask = reader.slice(maskRowBytes * height);
  } catch {
    /* some icons omit the AND mask; treat everything as opaque */
  }

  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    // DIB rows run bottom-up.
    const srcRow = (height - 1 - y) * rowBytes;
    const maskRow = mask ? (height - 1 - y) * maskRowBytes : 0;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 255;

      if (bitCount === 32) {
        const p = srcRow + x * 4;
        b = pixels[p];
        g = pixels[p + 1];
        r = pixels[p + 2];
        a = pixels[p + 3];
      } else if (bitCount === 24) {
        const p = srcRow + x * 3;
        b = pixels[p];
        g = pixels[p + 1];
        r = pixels[p + 2];
      } else {
        const bitOffset = x * bitCount;
        const byte = pixels[srcRow + (bitOffset >> 3)];
        const shift = 8 - bitCount - (bitOffset & 7);
        const index = (byte >> shift) & ((1 << bitCount) - 1);
        const p = index * 4;
        b = palette[p];
        g = palette[p + 1];
        r = palette[p + 2];
      }

      // The AND mask marks transparent pixels with a 1 bit.
      if (mask && bitCount !== 32) {
        const bit = mask[maskRow + (x >> 3)] & (0x80 >> (x & 7));
        if (bit) a = 0;
      }

      rgba[o] = r;
      rgba[o + 1] = g;
      rgba[o + 2] = b;
      rgba[o + 3] = a;
    }
  }

  return { width, height, bitCount, rgba };
}
