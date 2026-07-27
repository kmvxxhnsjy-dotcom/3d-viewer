import { ParseError, latin1 } from './binary.js';

/**
 * USGS DEM (native ASCII) heightfield reader.
 *
 * The format is blocked Fortran: a 1024-character type-A header, then one
 * type-B record per elevation profile (a column running south to north).
 * Numeric fields are fixed width but always right-justified with leading
 * spaces, so whitespace tokenisation recovers them reliably and survives the
 * line-ending damage these files pick up moving between platforms.
 */

export function isDem(buffer) {
  if (buffer.byteLength < 1024) return false;
  const head = latin1(new Uint8Array(buffer, 0, 1024));
  // The header is printable ASCII and ends with the row/column counts.
  if (/[\x00-\x08\x0e-\x1f]/.test(head)) return false;
  const rows = Number.parseInt(head.slice(852, 858), 10);
  const cols = Number.parseInt(head.slice(858, 864), 10);
  return Number.isFinite(rows) && Number.isFinite(cols) && cols > 0 && cols < 100_000;
}

export function parseDem(buffer) {
  const text = latin1(new Uint8Array(buffer));
  if (text.length < 1024) throw new ParseError('file is shorter than one DEM block', { format: 'dem' });

  const head = text.slice(0, 1024);
  const name = head.slice(0, 144).trim();
  const rows = int(head.slice(852, 858));
  const columns = int(head.slice(858, 864));
  const elevationUnitCode = int(head.slice(534, 540));
  const resolution = [fortran(head.slice(816, 828)), fortran(head.slice(828, 840)), fortran(head.slice(840, 852))];
  const declaredMin = fortran(head.slice(738, 762));
  const declaredMax = fortran(head.slice(762, 786));

  if (!Number.isFinite(columns) || columns <= 0 || columns > 100_000) {
    throw new ParseError(`bad profile count in header (${head.slice(858, 864)})`, { format: 'dem' });
  }

  // Fortran writes exponents as D as well as E; normalise before tokenising.
  const tokens = text
    .slice(1024)
    .replace(/([0-9])[Dd]([+-]?[0-9])/g, '$1e$2')
    .split(/\s+/);

  let t = 0;
  const next = () => {
    while (t < tokens.length && tokens[t] === '') t++;
    return t < tokens.length ? tokens[t++] : null;
  };

  const profiles = [];
  let maxLength = 0;
  let min = Infinity;
  let max = -Infinity;

  for (let c = 0; c < columns; c++) {
    const rowId = Number(next());
    const colId = Number(next());
    const m = Number(next());
    const n = Number(next());
    if (!Number.isFinite(m) || m <= 0 || m > 1_000_000) break;

    const x = Number(next());
    const y = Number(next());
    const datum = Number(next());
    const profileMin = Number(next());
    const profileMax = Number(next());
    void rowId;
    void colId;
    void n;
    void x;
    void y;
    void profileMin;
    void profileMax;

    const values = new Float32Array(m);
    let complete = true;
    for (let i = 0; i < m; i++) {
      const token = next();
      if (token === null) {
        complete = false;
        break;
      }
      const raw = Number(token);
      // Elevations are stored as integers scaled by the z resolution, offset
      // from the profile's local datum.
      const value = datum + raw * (resolution[2] || 1);
      values[i] = value;
      if (value < min) min = value;
      if (value > max) max = value;
    }
    profiles.push(values);
    maxLength = Math.max(maxLength, values.length);
    if (!complete) break;
  }

  if (profiles.length === 0) throw new ParseError('no elevation profiles decoded', { format: 'dem' });

  // Profiles in 1-degree DEMs have ragged lengths; pad into a rectangle and
  // mark the gaps so the mesh builder can leave them flat.
  const width = profiles.length;
  const height = maxLength;
  const heights = new Float32Array(width * height);
  const valid = new Uint8Array(width * height);
  for (let c = 0; c < width; c++) {
    const profile = profiles[c];
    for (let r = 0; r < profile.length; r++) {
      heights[r * width + c] = profile[r];
      valid[r * width + c] = 1;
    }
  }

  return {
    format: 'dem',
    name,
    width,
    height,
    heights,
    valid,
    min: Number.isFinite(min) ? min : 0,
    max: Number.isFinite(max) ? max : 0,
    info: {
      declaredRows: rows,
      declaredColumns: columns,
      decodedProfiles: profiles.length,
      resolution,
      elevationUnit: elevationUnitCode === 1 ? 'feet' : 'metres',
      declaredElevationRange: [declaredMin, declaredMax],
      complete: profiles.length === columns,
    },
  };
}

function int(field) {
  const v = Number.parseInt(field.trim(), 10);
  return Number.isFinite(v) ? v : 0;
}

function fortran(field) {
  const v = Number(field.trim().replace(/([0-9])[Dd]([+-]?[0-9])/, '$1e$2'));
  return Number.isFinite(v) ? v : 0;
}
