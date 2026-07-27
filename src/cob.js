import { Reader, ParseError, latin1 } from './binary.js';

/**
 * Caligari trueSpace object reader (.COB / .SCN).
 *
 * The file is a 32-byte ASCII header followed by a flat list of chunks; parent
 * links between chunks describe the scene graph. We care about `PolH`
 * (polygonal mesh), `Grou` (group transform) and `Mat1` (material colour), and
 * skip the rest by their declared length.
 *
 * Header looks like `Caligari V00.01BLH` — byte 15 selects ASCII or binary
 * storage and byte 16 selects endianness.
 */

const CHUNK_HEADER_BYTES = 24;

export function isCob(buffer) {
  return buffer.byteLength >= 32 && latin1(new Uint8Array(buffer, 0, 8)) === 'Caligari';
}

export function parseCob(buffer) {
  if (!isCob(buffer)) throw new ParseError('not a Caligari file', { format: 'cob' });

  const header = latin1(new Uint8Array(buffer, 0, 32));
  const version = header.slice(9, 15).trim();
  const storage = header[15];
  const endian = header[16];

  if (storage === 'A') {
    throw new ParseError(
      `ASCII-storage COB (${version}) is not supported — re-save as binary from trueSpace`,
      { format: 'cob' }
    );
  }
  if (storage !== 'B') {
    throw new ParseError(`unknown COB storage flag '${storage}'`, { format: 'cob' });
  }

  const littleEndian = endian !== 'B';
  const reader = new Reader(buffer, { littleEndian, offset: 32 });

  const meshes = [];
  const materials = new Map();
  const transforms = new Map();
  const unsupported = new Set();

  while (reader.remaining >= CHUNK_HEADER_BYTES) {
    const type = reader.tag();
    reader.i16(); // major version
    reader.i16(); // minor version
    const chunkId = reader.i32();
    const parentId = reader.i32();
    const size = reader.u32();

    if (type === 'END ') break;
    if (size > reader.remaining) {
      // A truncated trailing chunk is common on files recovered from old
      // media; keep whatever we already decoded rather than failing outright.
      break;
    }

    const bodyStart = reader.offset;
    try {
      if (type === 'PolH') {
        meshes.push(readPolH(reader, chunkId, parentId));
      } else if (type === 'Grou') {
        transforms.set(chunkId, { parentId, ...readNodeHeader(reader) });
      } else if (type === 'Mat1') {
        materials.set(parentId, readMat1(reader));
      } else {
        unsupported.add(type.trim());
      }
    } catch (err) {
      if (!(err instanceof ParseError)) throw err;
      unsupported.add(`${type.trim()}(error)`);
    }
    reader.seek(bodyStart + size);
  }

  if (meshes.length === 0) {
    throw new ParseError(
      `no polygonal meshes in this COB (chunks present: ${[...unsupported].join(', ') || 'none'})`,
      { format: 'cob' }
    );
  }

  // Fold each mesh's own transform together with its ancestors' group
  // transforms, so parts land where trueSpace put them.
  for (const mesh of meshes) {
    mesh.matrix = accumulateTransform(mesh, transforms);
    mesh.material = materials.get(mesh.id) ?? null;
  }

  return {
    format: 'cob',
    version,
    littleEndian,
    meshes,
    materialCount: materials.size,
    unsupportedChunks: [...unsupported],
  };
}

/**
 * Every node chunk (`PolH`, `Grou`, `Lght`, `Camr`) opens with the same block:
 * a duplicated-name counter, the node name, its local axis frame, and a 4x3
 * row-major world transform.
 */
function readNodeHeader(reader) {
  reader.i16(); // duplicate-name counter
  const nameLength = reader.u16();
  if (nameLength > 1024) throw new ParseError(`implausible name length ${nameLength}`, { format: 'cob' });
  const name = reader.fixedString(nameLength);

  const center = [reader.f32(), reader.f32(), reader.f32()];
  const axes = [
    [reader.f32(), reader.f32(), reader.f32()],
    [reader.f32(), reader.f32(), reader.f32()],
    [reader.f32(), reader.f32(), reader.f32()],
  ];

  // Row-major 4x3: three rows of [x y z translation].
  const m = new Array(12);
  for (let i = 0; i < 12; i++) m[i] = reader.f32();

  return { name, center, axes, localMatrix: m };
}

function readPolH(reader, id, parentId) {
  const node = readNodeHeader(reader);

  const vertexCount = reader.u32();
  if (vertexCount > 5_000_000) {
    throw new ParseError(`implausible vertex count ${vertexCount}`, { format: 'cob' });
  }
  const positions = new Float32Array(vertexCount * 3);
  for (let i = 0; i < vertexCount * 3; i++) positions[i] = reader.f32();

  const uvCount = reader.u32();
  if (uvCount > 5_000_000) {
    throw new ParseError(`implausible UV count ${uvCount}`, { format: 'cob' });
  }
  const uvs = new Float32Array(uvCount * 2);
  for (let i = 0; i < uvCount * 2; i++) uvs[i] = reader.f32();

  const faceCount = reader.u32();
  if (faceCount > 5_000_000) {
    throw new ParseError(`implausible face count ${faceCount}`, { format: 'cob' });
  }

  const faces = [];
  let skippedHoles = 0;
  for (let f = 0; f < faceCount; f++) {
    const flags = reader.u8();
    const isHole = (flags & 0x08) !== 0;
    const count = reader.u16();
    // Hole contours have no material index of their own; they belong to the
    // preceding face. We read past them — cutting holes needs a tessellator
    // the viewer does not have.
    const materialIndex = isHole ? -1 : reader.u16();

    const indices = new Array(count);
    const uvIndices = new Array(count);
    for (let v = 0; v < count; v++) {
      indices[v] = reader.u32();
      uvIndices[v] = reader.u32();
    }
    if (isHole) {
      skippedHoles++;
      continue;
    }
    faces.push({ indices, uvIndices, materialIndex });
  }

  return {
    id,
    parentId,
    name: node.name || 'mesh',
    positions,
    uvs: uvCount > 0 ? uvs : null,
    faces,
    localMatrix: node.localMatrix,
    skippedHoles,
  };
}

function readMat1(reader) {
  const materialIndex = reader.u16();
  const shaderType = String.fromCharCode(reader.u8());
  const facetType = String.fromCharCode(reader.u8());
  reader.u8(); // autofacet angle
  const rgb = [reader.f32(), reader.f32(), reader.f32()];
  const alpha = reader.f32();
  const ka = reader.f32();
  const ks = reader.f32();
  const exponent = reader.f32();
  const ior = reader.f32();
  return { materialIndex, shaderType, facetType, rgb, alpha, ka, ks, exponent, ior };
}

/** Walk up the `Grou` chain, composing each 4x3 transform into a 4x4. */
function accumulateTransform(mesh, transforms) {
  let matrix = toMatrix4(mesh.localMatrix);
  let parentId = mesh.parentId;
  const seen = new Set([mesh.id]);
  while (transforms.has(parentId) && !seen.has(parentId)) {
    seen.add(parentId);
    const group = transforms.get(parentId);
    matrix = multiply4(toMatrix4(group.localMatrix), matrix);
    parentId = group.parentId;
  }
  return matrix;
}

/** COB stores three rows of [x y z t]; expand to a column-major 4x4. */
function toMatrix4(m) {
  if (!m) return identity4();
  return [
    m[0], m[4], m[8], 0,
    m[1], m[5], m[9], 0,
    m[2], m[6], m[10], 0,
    m[3], m[7], m[11], 1,
  ];
}

function identity4() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function multiply4(a, b) {
  const out = new Array(16).fill(0);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += a[k * 4 + row] * b[col * 4 + k];
      out[col * 4 + row] = sum;
    }
  }
  return out;
}
