import { Reader, ParseError, latin1, unpackBits } from './binary.js';

/**
 * Decoders for the raster formats browsers never learned: IFF-ILBM (including
 * HAM and Extra-Half-Brite), IFF-PBM, and PCX.
 *
 * Every decoder returns the same shape — `{ width, height, rgba, info }` —
 * so the viewer can hand any of them straight to an ImageData.
 */

/* ------------------------------------------------------------------- IFF */

export function isIff(buffer) {
  if (buffer.byteLength < 12) return false;
  const bytes = new Uint8Array(buffer, 0, 12);
  if (latin1(bytes.subarray(0, 4)) !== 'FORM') return false;
  const type = latin1(bytes.subarray(8, 12));
  return type === 'ILBM' || type === 'PBM ' || type === 'ACBM';
}

// Amiga viewport mode bits carried in the CAMG chunk.
const CAMG_HAM = 0x0800;
const CAMG_EHB = 0x0080;

export function parseIlbm(buffer) {
  if (!isIff(buffer)) throw new ParseError('not an IFF ILBM/PBM', { format: 'ilbm' });

  const reader = new Reader(buffer, { littleEndian: false, offset: 4 });
  const formSize = reader.u32();
  const formType = reader.tag().trim();
  const end = Math.min(buffer.byteLength, 8 + formSize);

  let header = null;
  let palette = null;
  let camg = 0;
  let body = null;
  let bodyIsCompressedElsewhere = false;

  while (reader.offset + 8 <= end) {
    const tag = reader.tag();
    const size = reader.u32();
    const start = reader.offset;
    const stop = Math.min(start + size, end);

    if (tag === 'BMHD') {
      header = {
        width: reader.u16(),
        height: reader.u16(),
        x: reader.i16(),
        y: reader.i16(),
        planes: reader.u8(),
        masking: reader.u8(),
        compression: reader.u8(),
        pad: reader.u8(),
        transparent: reader.u16(),
        xAspect: reader.u8(),
        yAspect: reader.u8(),
        pageWidth: reader.i16(),
        pageHeight: reader.i16(),
      };
    } else if (tag === 'CMAP') {
      const count = Math.floor((stop - start) / 3);
      palette = new Uint8Array(count * 3);
      for (let i = 0; i < count * 3; i++) palette[i] = reader.u8();
    } else if (tag === 'CAMG') {
      camg = reader.u32();
    } else if (tag === 'BODY' || tag === 'ABIT') {
      body = new Uint8Array(buffer, start, stop - start);
      bodyIsCompressedElsewhere = tag === 'ABIT';
    }

    reader.seek(stop + (size % 2));
    if (reader.offset <= start) break;
  }

  if (!header) throw new ParseError('missing BMHD chunk', { format: 'ilbm' });
  if (!body) throw new ParseError('missing BODY chunk', { format: 'ilbm' });

  const { width, height, planes } = header;
  if (width <= 0 || height <= 0 || width * height > 64_000_000) {
    throw new ParseError(`implausible dimensions ${width}x${height}`, { format: 'ilbm' });
  }

  const ham = (camg & CAMG_HAM) !== 0 && (planes === 6 || planes === 8);
  const ehb = (camg & CAMG_EHB) !== 0 && planes === 6 && !ham;

  const indices =
    formType === 'PBM'
      ? decodeChunky(body, header)
      : decodePlanar(body, header, { alreadyLinear: bodyIsCompressedElsewhere });

  const rgba = colorise(indices, header, palette, { ham, ehb });

  return {
    format: formType === 'PBM' ? 'pbm' : 'ilbm',
    width,
    height,
    rgba,
    info: {
      planes,
      colors: ham ? (planes === 6 ? 4096 : 262144) : 1 << planes,
      mode: ham ? `HAM${planes}` : ehb ? 'EHB' : `${planes}-plane`,
      compression: header.compression === 1 ? 'ByteRun1' : 'none',
      masking: header.masking,
      paletteEntries: palette ? palette.length / 3 : 0,
      aspect: header.xAspect && header.yAspect ? header.xAspect / header.yAspect : 1,
    },
  };
}

/** ILBM stores each row as N separate bitplanes; recombine them into indices. */
function decodePlanar(body, header, { alreadyLinear }) {
  const { width, height, planes, masking, compression } = header;
  const bytesPerRow = ((width + 15) >> 4) * 2;
  const planesPerRow = planes + (masking === 1 ? 1 : 0);

  const rowBytes = new Uint8Array(bytesPerRow * planesPerRow);
  const indices = planes > 8 ? new Uint32Array(width * height) : new Uint8Array(width * height);

  let src = 0;
  for (let y = 0; y < height; y++) {
    if (compression === 1 && !alreadyLinear) {
      const { srcUsed } = unpackBits(body, src, body.length, rowBytes, 0, rowBytes.length);
      src += srcUsed;
    } else {
      const available = Math.min(rowBytes.length, body.length - src);
      if (available <= 0) break;
      rowBytes.set(body.subarray(src, src + available));
      if (available < rowBytes.length) rowBytes.fill(0, available);
      src += rowBytes.length;
    }

    const rowStart = y * width;
    for (let p = 0; p < planes; p++) {
      const planeOffset = p * bytesPerRow;
      const bit = 1 << p;
      for (let x = 0; x < width; x++) {
        const byte = rowBytes[planeOffset + (x >> 3)];
        if (byte & (0x80 >> (x & 7))) indices[rowStart + x] |= bit;
      }
    }
  }
  return indices;
}

/** Deluxe Paint's PC variant is already one byte per pixel. */
function decodeChunky(body, header) {
  const { width, height, compression } = header;
  const indices = new Uint8Array(width * height);
  if (compression === 1) {
    unpackBits(body, 0, body.length, indices, 0, indices.length);
  } else {
    indices.set(body.subarray(0, Math.min(body.length, indices.length)));
  }
  return indices;
}

function colorise(indices, header, palette, { ham, ehb }) {
  const { width, height, planes } = header;
  const rgba = new Uint8ClampedArray(width * height * 4);

  // Direct-colour ILBMs carry the channels in the planes themselves.
  if (planes === 24 || planes === 32) {
    for (let i = 0, o = 0; i < indices.length; i++, o += 4) {
      const v = indices[i];
      rgba[o] = v & 0xff;
      rgba[o + 1] = (v >> 8) & 0xff;
      rgba[o + 2] = (v >> 16) & 0xff;
      rgba[o + 3] = planes === 32 ? (v >> 24) & 0xff : 255;
    }
    return rgba;
  }

  const pal = expandPalette(palette, planes, ehb);

  if (ham) {
    // HAM pixels either pick a palette entry or *modify one channel* of the
    // pixel to their left, which is why the loop has to run in scan order.
    const shift = planes === 6 ? 4 : 6;
    const dataMask = planes === 6 ? 0x0f : 0x3f;
    const scale = planes === 6 ? 4 : 2; // 4-bit or 6-bit component -> 8-bit
    for (let y = 0; y < height; y++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const value = indices[i];
        const control = value >> shift;
        const data = value & dataMask;
        if (control === 0) {
          const p = data * 3;
          r = pal[p] ?? 0;
          g = pal[p + 1] ?? 0;
          b = pal[p + 2] ?? 0;
        } else if (control === 1) {
          b = (data << scale) | (data >> (8 - 2 * scale));
        } else if (control === 2) {
          r = (data << scale) | (data >> (8 - 2 * scale));
        } else {
          g = (data << scale) | (data >> (8 - 2 * scale));
        }
        const o = i * 4;
        rgba[o] = r;
        rgba[o + 1] = g;
        rgba[o + 2] = b;
        rgba[o + 3] = 255;
      }
    }
    return rgba;
  }

  for (let i = 0, o = 0; i < indices.length; i++, o += 4) {
    const p = indices[i] * 3;
    rgba[o] = pal[p] ?? 0;
    rgba[o + 1] = pal[p + 1] ?? 0;
    rgba[o + 2] = pal[p + 2] ?? 0;
    rgba[o + 3] = 255;
  }
  return rgba;
}

/**
 * Produce a palette big enough for every index the planes can express.
 * Extra-Half-Brite doubles a 32-colour palette with a half-intensity copy;
 * 1-plane images with no CMAP fall back to black/white.
 */
function expandPalette(palette, planes, ehb) {
  const needed = 1 << Math.min(planes, 8);
  if (!palette || palette.length === 0) {
    const pal = new Uint8Array(needed * 3);
    for (let i = 0; i < needed; i++) {
      const v = needed === 2 ? (i ? 255 : 0) : Math.round((i / (needed - 1)) * 255);
      pal[i * 3] = pal[i * 3 + 1] = pal[i * 3 + 2] = v;
    }
    return pal;
  }

  const pal = new Uint8Array(needed * 3);
  pal.set(palette.subarray(0, Math.min(palette.length, pal.length)));

  const given = palette.length / 3;
  if (ehb && given >= 32) {
    for (let i = 32; i < 64 && i < needed; i++) {
      pal[i * 3] = palette[(i - 32) * 3] >> 1;
      pal[i * 3 + 1] = palette[(i - 32) * 3 + 1] >> 1;
      pal[i * 3 + 2] = palette[(i - 32) * 3 + 2] >> 1;
    }
  }
  return pal;
}

/* ------------------------------------------------------------------- PCX */

export function isPcx(buffer) {
  if (buffer.byteLength < 128) return false;
  const b = new Uint8Array(buffer, 0, 4);
  return b[0] === 0x0a && b[2] <= 1 && b[3] > 0 && b[3] <= 8;
}

export function parsePcx(buffer) {
  if (!isPcx(buffer)) throw new ParseError('not a PCX file', { format: 'pcx' });
  const bytes = new Uint8Array(buffer);
  const reader = new Reader(buffer, { littleEndian: true, offset: 1 });

  const version = reader.u8();
  const encoding = reader.u8();
  const bitsPerPixel = reader.u8();
  const xMin = reader.u16();
  const yMin = reader.u16();
  const xMax = reader.u16();
  const yMax = reader.u16();
  reader.skip(4); // dpi
  const egaPalette = reader.slice(48);
  reader.skip(1); // reserved
  const planes = reader.u8();
  const bytesPerLine = reader.u16();

  const width = xMax - xMin + 1;
  const height = yMax - yMin + 1;
  if (width <= 0 || height <= 0 || width * height > 64_000_000) {
    throw new ParseError(`implausible dimensions ${width}x${height}`, { format: 'pcx' });
  }

  const totalRowBytes = bytesPerLine * planes;
  const scanlines = new Uint8Array(totalRowBytes * height);

  // PCX RLE: a byte with the top two bits set is a repeat count for the next.
  let src = 128;
  let dst = 0;
  const limit = scanlines.length;
  if (encoding === 1) {
    while (dst < limit && src < bytes.length) {
      const byte = bytes[src++];
      if ((byte & 0xc0) === 0xc0) {
        const count = byte & 0x3f;
        if (src >= bytes.length) break;
        const value = bytes[src++];
        for (let i = 0; i < count && dst < limit; i++) scanlines[dst++] = value;
      } else {
        scanlines[dst++] = byte;
      }
    }
  } else {
    scanlines.set(bytes.subarray(128, Math.min(bytes.length, 128 + limit)));
  }

  const rgba = new Uint8ClampedArray(width * height * 4);
  let paletteKind;

  if (planes === 3 && bitsPerPixel === 8) {
    paletteKind = '24-bit truecolour';
    for (let y = 0; y < height; y++) {
      const row = y * totalRowBytes;
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        rgba[o] = scanlines[row + x];
        rgba[o + 1] = scanlines[row + bytesPerLine + x];
        rgba[o + 2] = scanlines[row + bytesPerLine * 2 + x];
        rgba[o + 3] = 255;
      }
    }
  } else {
    // A trailing 0x0C marker introduces the 256-colour VGA palette.
    let palette = null;
    const tail = bytes.length - 769;
    if (bitsPerPixel === 8 && planes === 1 && tail >= 128 && bytes[tail] === 0x0c) {
      palette = bytes.subarray(tail + 1, tail + 769);
      paletteKind = '256-colour VGA palette';
    } else {
      palette = egaPalette;
      paletteKind = `${1 << (bitsPerPixel * planes)}-colour EGA palette`;
    }

    for (let y = 0; y < height; y++) {
      const row = y * totalRowBytes;
      for (let x = 0; x < width; x++) {
        let index = 0;
        if (bitsPerPixel === 8) {
          index = scanlines[row + x];
        } else {
          // Sub-byte planar: gather one bit (or nibble) per plane.
          for (let p = 0; p < planes; p++) {
            const bitOffset = x * bitsPerPixel;
            const byte = scanlines[row + p * bytesPerLine + (bitOffset >> 3)];
            const shift = 8 - bitsPerPixel - (bitOffset & 7);
            const value = (byte >> shift) & ((1 << bitsPerPixel) - 1);
            index |= value << (p * bitsPerPixel);
          }
        }
        const p3 = index * 3;
        const o = (y * width + x) * 4;
        rgba[o] = palette[p3] ?? 0;
        rgba[o + 1] = palette[p3 + 1] ?? 0;
        rgba[o + 2] = palette[p3 + 2] ?? 0;
        rgba[o + 3] = 255;
      }
    }
  }

  return {
    format: 'pcx',
    width,
    height,
    rgba,
    info: {
      version,
      planes,
      bitsPerPixel,
      mode: paletteKind,
      compression: encoding === 1 ? 'RLE' : 'none',
    },
  };
}
