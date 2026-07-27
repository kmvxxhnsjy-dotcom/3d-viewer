import { Reader, ParseError, latin1 } from './binary.js';

/**
 * Videoscape 3D object reader (.GEO / .3D).
 *
 * The ASCII flavour is the one every Amiga tool actually wrote and is fully
 * specified: a `3DG1` magic line, a point count, one `x y z` per line, then one
 * polygon per line as `count i0 i1 ... colour`.
 *
 * The binary flavour (`3DB1`) is far rarer and poorly documented; it is decoded
 * on a best-effort basis and the result is flagged `experimental` so the viewer
 * can say so rather than presenting a guess as fact.
 */

const ASCII_MAGIC = ['3DG1', '3DG2', '3DG3'];

export function isVideoscape(buffer) {
  if (buffer.byteLength < 4) return false;
  const tag = latin1(new Uint8Array(buffer, 0, 4));
  return ASCII_MAGIC.includes(tag) || tag === '3DB1';
}

export function parseVideoscape(buffer) {
  const tag = latin1(new Uint8Array(buffer, 0, Math.min(4, buffer.byteLength)));
  if (tag === '3DB1') return parseBinary(buffer);
  if (ASCII_MAGIC.includes(tag)) return parseAscii(buffer);
  throw new ParseError('not a Videoscape object', { format: 'videoscape' });
}

function parseAscii(buffer) {
  const text = latin1(new Uint8Array(buffer));
  // Amiga files use CR, LF or CRLF depending on which machine last touched them.
  const lines = text.split(/\r\n|\r|\n/);

  let cursor = 0;
  const nextToken = () => {
    while (cursor < lines.length) {
      const line = lines[cursor++].trim();
      if (line.length > 0) return line;
    }
    return null;
  };

  const magic = nextToken();
  const countLine = nextToken();
  const pointCount = Number.parseInt(countLine, 10);
  if (!Number.isFinite(pointCount) || pointCount <= 0 || pointCount > 5_000_000) {
    throw new ParseError(`bad point count "${countLine}"`, { format: 'videoscape' });
  }

  const positions = new Float32Array(pointCount * 3);
  for (let i = 0; i < pointCount; i++) {
    const line = nextToken();
    if (line === null) {
      throw new ParseError(`truncated: expected ${pointCount} points, got ${i}`, {
        format: 'videoscape',
      });
    }
    const parts = line.split(/[\s,]+/);
    positions[i * 3] = Number.parseFloat(parts[0]) || 0;
    positions[i * 3 + 1] = Number.parseFloat(parts[1]) || 0;
    positions[i * 3 + 2] = Number.parseFloat(parts[2]) || 0;
  }

  const faces = [];
  const palette = new Map();
  for (;;) {
    const line = nextToken();
    if (line === null) break;
    const parts = line.split(/[\s,]+/).map(Number);
    const count = parts[0];
    if (!Number.isFinite(count) || count < 3 || count > 1024) continue;
    if (parts.length < count + 1) continue;

    const indices = parts.slice(1, count + 1);
    if (indices.some((i) => !Number.isFinite(i) || i < 0 || i >= pointCount)) continue;

    // The trailing value is an Amiga colour register, not an RGB triple.
    const colorIndex = Number.isFinite(parts[count + 1]) ? parts[count + 1] : 0;
    palette.set(colorIndex, (palette.get(colorIndex) ?? 0) + 1);
    faces.push({ indices, materialIndex: colorIndex });
  }

  if (faces.length === 0) {
    throw new ParseError('no valid polygons found', { format: 'videoscape' });
  }

  return {
    format: 'videoscape_ascii',
    variant: magic,
    meshes: [{ name: 'object', positions, faces, localMatrix: null }],
    colorIndices: [...palette.keys()].sort((a, b) => a - b),
  };
}

function parseBinary(buffer) {
  const reader = new Reader(buffer, { littleEndian: false, offset: 4 });

  const pointCount = reader.u32();
  if (pointCount === 0 || pointCount > 5_000_000 || pointCount * 12 > reader.remaining) {
    throw new ParseError(
      `binary Videoscape header does not look right (claims ${pointCount} points)`,
      { format: 'videoscape' }
    );
  }

  const positions = new Float32Array(pointCount * 3);
  for (let i = 0; i < pointCount * 3; i++) positions[i] = reader.f32();

  const faces = [];
  const faceCount = reader.remaining >= 4 ? reader.u32() : 0;
  for (let f = 0; f < faceCount && reader.remaining >= 4; f++) {
    const count = reader.u32();
    if (count < 3 || count > 1024 || reader.remaining < count * 4) break;
    const indices = new Array(count);
    for (let v = 0; v < count; v++) indices[v] = reader.u32();
    if (indices.some((i) => i >= pointCount)) break;
    const colorIndex = reader.remaining >= 4 ? reader.u32() : 0;
    faces.push({ indices, materialIndex: colorIndex });
  }

  if (faces.length === 0) throw new ParseError('no polygons decoded', { format: 'videoscape' });

  return {
    format: 'videoscape_binary',
    experimental: true,
    experimentalNote:
      'Binary Videoscape has no authoritative public spec; geometry shown is a best-effort decode.',
    meshes: [{ name: 'object', positions, faces, localMatrix: null }],
  };
}
