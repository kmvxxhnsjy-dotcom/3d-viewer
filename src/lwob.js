import { Reader, ParseError, latin1 } from './binary.js';

/**
 * LightWave 3D pre-6.0 object reader (LWOB / LWLO).
 *
 * three.js ships an LWOLoader, but it targets LWO2 and LWO3 — the chunk layout
 * changed completely at LightWave 6. These files are the older Amiga-era
 * format: big-endian IFF with 16-bit point indices and surfaces referenced by
 * a 1-based index into `SRFS`.
 */

export function isLwob(buffer) {
  if (buffer.byteLength < 12) return false;
  const bytes = new Uint8Array(buffer, 0, 12);
  if (latin1(bytes.subarray(0, 4)) !== 'FORM') return false;
  const type = latin1(bytes.subarray(8, 12));
  return type === 'LWOB' || type === 'LWLO';
}

export function parseLwob(buffer) {
  if (!isLwob(buffer)) throw new ParseError('not an IFF FORM LWOB/LWLO', { format: 'lwob' });

  const reader = new Reader(buffer, { littleEndian: false, offset: 4 });
  const formSize = reader.u32();
  const formType = reader.tag();
  const end = Math.min(buffer.byteLength, 8 + formSize);

  /** @type {{name:string, positions:Float32Array|null, faces:Array}[]} */
  const layers = [];
  const surfaceNames = [];
  const surfaces = new Map();
  const unsupported = new Set();

  let layer = newLayer('layer 1');

  while (reader.offset + 8 <= end) {
    const tag = reader.tag();
    const size = reader.u32();
    const bodyStart = reader.offset;
    const bodyEnd = Math.min(bodyStart + size, end);

    switch (tag) {
      case 'PNTS':
        // A second PNTS in an LWLO opens a new layer.
        if (layer.positions) {
          layers.push(layer);
          layer = newLayer(`layer ${layers.length + 1}`);
        }
        layer.positions = readPoints(reader, bodyEnd);
        break;

      case 'SRFS':
        readSurfaceNames(reader, bodyEnd, surfaceNames);
        break;

      case 'POLS':
        readPolygons(reader, bodyEnd, layer);
        break;

      case 'SURF': {
        const surface = readSurface(reader, bodyEnd);
        if (surface) surfaces.set(surface.name, surface);
        break;
      }

      case 'LAYR':
        // LWLO layer marker: number, flags, then an optional name.
        if (layer.positions) {
          layers.push(layer);
          layer = newLayer(`layer ${layers.length + 1}`);
        }
        try {
          reader.u16();
          reader.u16();
          const name = reader.cString({ evenPad: true, max: 256 });
          if (name) layer.name = name;
        } catch {
          /* short LAYR chunk; the default name is fine */
        }
        break;

      default:
        unsupported.add(tag.trim());
        break;
    }

    // Chunks are padded to an even byte boundary regardless of declared size.
    reader.seek(bodyEnd + (size % 2));
    if (reader.offset <= bodyStart) break; // guard against a zero-size loop
  }

  if (layer.positions || layer.faces.length) layers.push(layer);

  const withGeometry = layers.filter((l) => l.positions && l.positions.length);
  if (withGeometry.length === 0) {
    throw new ParseError(
      surfaceNames.length > 0
        ? `surface-only LWOB — defines ${surfaceNames.length} surface(s) but contains no points`
        : 'no PNTS chunk found',
      { format: 'lwob' }
    );
  }

  const meshes = withGeometry.map((l) => ({
    name: l.name,
    positions: l.positions,
    faces: l.faces,
    localMatrix: null,
  }));

  return {
    format: formType.toLowerCase(),
    meshes,
    surfaceNames,
    surfaces: [...surfaces.values()],
    unsupportedChunks: [...unsupported],
  };
}

function newLayer(name) {
  return { name, positions: null, faces: [] };
}

function readPoints(reader, bodyEnd) {
  const count = Math.floor((bodyEnd - reader.offset) / 12);
  const positions = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    positions[i * 3] = reader.f32();
    positions[i * 3 + 1] = reader.f32();
    positions[i * 3 + 2] = reader.f32();
  }
  return positions;
}

function readSurfaceNames(reader, bodyEnd, out) {
  while (reader.offset < bodyEnd) {
    const name = reader.cString({ evenPad: true, max: 256 });
    if (!name) break;
    out.push(name);
  }
}

/**
 * POLS is a packed run of polygons. Each is a 16-bit vertex count, that many
 * 16-bit point indices, then a signed 16-bit surface index. A negative surface
 * index means detail polygons follow, and their count is the next 16-bit word.
 */
function readPolygons(reader, bodyEnd, layer) {
  while (reader.offset + 2 <= bodyEnd) {
    const vertexCount = reader.u16();
    if (vertexCount === 0 || vertexCount > 1024) break;
    if (reader.offset + vertexCount * 2 + 2 > bodyEnd) break;

    const indices = new Array(vertexCount);
    for (let i = 0; i < vertexCount; i++) indices[i] = reader.u16();

    const surfaceIndex = reader.i16();
    if (surfaceIndex < 0) {
      if (reader.offset + 2 > bodyEnd) break;
      reader.u16(); // detail polygon count — the details follow inline
    }
    layer.faces.push({ indices, materialIndex: Math.abs(surfaceIndex) - 1 });
  }
}

function readSurface(reader, bodyEnd) {
  const name = reader.cString({ evenPad: true, max: 256 });
  if (!name) return null;
  const surface = { name, color: null, flags: 0, luminosity: 0, diffuse: 1, specular: 0, textures: [] };

  while (reader.offset + 6 <= bodyEnd) {
    const tag = reader.tag();
    const size = reader.u16();
    const start = reader.offset;
    const stop = Math.min(start + size, bodyEnd);

    try {
      switch (tag) {
        case 'COLR':
          surface.color = [reader.u8() / 255, reader.u8() / 255, reader.u8() / 255];
          break;
        case 'FLAG':
          surface.flags = reader.u16();
          break;
        // LightWave stores these percentages as 0..255 fixed point.
        case 'LUMI':
          surface.luminosity = reader.u16() / 255;
          break;
        case 'DIFF':
          surface.diffuse = reader.u16() / 255;
          break;
        case 'SPEC':
          surface.specular = reader.u16() / 255;
          break;
        case 'TIMG':
          surface.textures.push(reader.cString({ evenPad: true, max: 256 }));
          break;
        default:
          break;
      }
    } catch {
      break;
    }

    reader.seek(stop + (size % 2));
    if (reader.offset <= start) break;
  }

  return surface;
}
