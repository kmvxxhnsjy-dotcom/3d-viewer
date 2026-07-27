/**
 * Turns parsed mesh data into flat triangle arrays a GPU can take.
 *
 * All the model parsers converge on the same intermediate shape —
 * `{ positions, faces: [{ indices, uvIndices?, materialIndex }] }` — so this is
 * the single place that deals with n-gon triangulation, degenerate faces and
 * out-of-range indices, which old files are full of.
 */

/**
 * @param {{positions: Float32Array, uvs?: Float32Array|null, faces: Array}} mesh
 * @returns {{position: Float32Array, uv: Float32Array|null, groups: Array, triangles: number, skipped: number}}
 */
export function buildTriangles(mesh) {
  const { positions, uvs = null, faces = [] } = mesh;
  const pointCount = positions.length / 3;

  // Fan-triangulate: an n-gon becomes n-2 triangles. Old modellers wrote
  // convex faces almost exclusively, so a fan is faithful in practice.
  let triangleCount = 0;
  for (const face of faces) {
    if (face.indices.length >= 3) triangleCount += face.indices.length - 2;
  }

  const position = new Float32Array(triangleCount * 9);
  const uv = uvs && uvs.length ? new Float32Array(triangleCount * 6) : null;

  /** @type {{materialIndex:number, start:number, count:number}[]} */
  const groups = [];
  let current = null;
  let written = 0;
  let skipped = 0;

  const emitVertex = (pointIndex, uvIndex) => {
    const p = pointIndex * 3;
    const o = written * 3;
    position[o] = positions[p];
    position[o + 1] = positions[p + 1];
    position[o + 2] = positions[p + 2];
    if (uv) {
      const t = uvIndex * 2;
      const q = written * 2;
      uv[q] = uvs[t] ?? 0;
      // Image V runs the other way from texture V in every format here.
      uv[q + 1] = 1 - (uvs[t + 1] ?? 0);
    }
    written++;
  };

  for (const face of faces) {
    const indices = face.indices;
    if (indices.length < 3) {
      skipped++;
      continue;
    }
    if (indices.some((i) => i < 0 || i >= pointCount)) {
      skipped++;
      continue;
    }

    const materialIndex = face.materialIndex ?? 0;
    if (!current || current.materialIndex !== materialIndex) {
      current = { materialIndex, start: written, count: 0 };
      groups.push(current);
    }

    const uvIndices = face.uvIndices ?? indices;
    for (let i = 1; i < indices.length - 1; i++) {
      emitVertex(indices[0], uvIndices[0]);
      emitVertex(indices[i], uvIndices[i]);
      emitVertex(indices[i + 1], uvIndices[i + 1]);
      current.count += 3;
    }
  }

  return {
    position: written === triangleCount * 3 ? position : position.subarray(0, written * 3),
    uv: uv ? (written === triangleCount * 3 ? uv : uv.subarray(0, written * 2)) : null,
    groups: groups.filter((g) => g.count > 0),
    triangles: written / 3,
    skipped,
  };
}

/**
 * Build a triangle mesh from a DEM heightfield.
 * X and Z are scaled by the DEM's ground resolution so terrain keeps its real
 * proportions; cells the file never filled in are dropped rather than sunk to
 * zero, which would put a cliff around every ragged edge.
 */
export function buildTerrain(dem, { maxResolution = 512 } = {}) {
  const { width, height, heights, valid, min, max } = dem;
  const [xRes = 1, yRes = 1] = dem.info?.resolution ?? [];

  // Decimate large quads so a 1201x1201 DEM doesn't become 2.8M triangles.
  const step = Math.max(1, Math.ceil(Math.max(width, height) / maxResolution));
  const cols = Math.floor((width - 1) / step) + 1;
  const rows = Math.floor((height - 1) / step) + 1;

  const at = (c, r) => {
    const idx = Math.min(r * step, height - 1) * width + Math.min(c * step, width - 1);
    return { value: heights[idx], ok: !valid || valid[idx] === 1 };
  };

  const centreX = ((cols - 1) * step * xRes) / 2;
  const centreZ = ((rows - 1) * step * yRes) / 2;

  const position = [];
  const color = [];
  const range = max - min || 1;

  const push = (c, r, sample) => {
    position.push(c * step * xRes - centreX, sample.value, r * step * yRes - centreZ);
    const t = (sample.value - min) / range;
    const [cr, cg, cb] = elevationColor(t);
    color.push(cr, cg, cb);
  };

  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = at(c, r);
      const b = at(c + 1, r);
      const d = at(c, r + 1);
      const e = at(c + 1, r + 1);
      if (!a.ok || !b.ok || !d.ok || !e.ok) continue;
      push(c, r, a);
      push(c, r + 1, d);
      push(c + 1, r, b);
      push(c + 1, r, b);
      push(c, r + 1, d);
      push(c + 1, r + 1, e);
    }
  }

  return {
    position: new Float32Array(position),
    color: new Float32Array(color),
    triangles: position.length / 9,
    decimation: step,
  };
}

/** A simple hypsometric ramp: low ground green, high ground rock and snow. */
function elevationColor(t) {
  const stops = [
    [0.0, [0.18, 0.35, 0.2]],
    [0.35, [0.35, 0.48, 0.24]],
    [0.6, [0.55, 0.47, 0.33]],
    [0.8, [0.52, 0.45, 0.42]],
    [1.0, [0.95, 0.95, 0.97]],
  ];
  const clamped = Math.min(1, Math.max(0, t));
  for (let i = 1; i < stops.length; i++) {
    if (clamped <= stops[i][0]) {
      const [t0, c0] = stops[i - 1];
      const [t1, c1] = stops[i];
      const k = (clamped - t0) / (t1 - t0 || 1);
      return [c0[0] + (c1[0] - c0[0]) * k, c0[1] + (c1[1] - c0[1]) * k, c0[2] + (c1[2] - c0[2]) * k];
    }
  }
  return stops[stops.length - 1][1];
}

/** Axis-aligned bounds over a flat XYZ array, used to frame the camera. */
export function boundsOf(positionArrays) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const array of positionArrays) {
    for (let i = 0; i < array.length; i += 3) {
      for (let axis = 0; axis < 3; axis++) {
        const v = array[i + axis];
        if (v < min[axis]) min[axis] = v;
        if (v > max[axis]) max[axis] = v;
      }
    }
  }
  if (!Number.isFinite(min[0])) return null;
  return {
    min,
    max,
    center: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2],
    size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
    radius: Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2 || 1,
  };
}
