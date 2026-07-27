/**
 * Builders that synthesise minimal, spec-correct files for each format the
 * viewer parses. The real library isn't in this repo, so these fixtures are how
 * the parsers get exercised: every one is written from the format spec, not
 * from a parser's own assumptions.
 */

class Writer {
  constructor(littleEndian = false) {
    this.le = littleEndian;
    this.bytes = [];
  }

  u8(v) {
    this.bytes.push(v & 0xff);
    return this;
  }

  raw(arr) {
    for (const b of arr) this.bytes.push(b & 0xff);
    return this;
  }

  ascii(s) {
    for (let i = 0; i < s.length; i++) this.bytes.push(s.charCodeAt(i) & 0xff);
    return this;
  }

  _num(value, size, kind, le = this.le) {
    const buf = new ArrayBuffer(size);
    const view = new DataView(buf);
    view[kind](0, value, le);
    this.raw(new Uint8Array(buf));
    return this;
  }

  u16(v, le) { return this._num(v, 2, 'setUint16', le); }
  i16(v, le) { return this._num(v, 2, 'setInt16', le); }
  u32(v, le) { return this._num(v, 4, 'setUint32', le); }
  i32(v, le) { return this._num(v, 4, 'setInt32', le); }
  f32(v, le) { return this._num(v, 4, 'setFloat32', le); }

  get length() {
    return this.bytes.length;
  }

  patchU32(offset, value, le = this.le) {
    const buf = new ArrayBuffer(4);
    new DataView(buf).setUint32(0, value, le);
    const patch = new Uint8Array(buf);
    for (let i = 0; i < 4; i++) this.bytes[offset + i] = patch[i];
    return this;
  }

  buffer() {
    return new Uint8Array(this.bytes).buffer;
  }
}

const IDENTITY_4x3 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];

/** A binary little-endian trueSpace object holding one square, split in two. */
export function makeCob({ name = 'cube', translation = [0, 0, 0] } = {}) {
  const positions = [
    [-1, -1, 0],
    [1, -1, 0],
    [1, 1, 0],
    [-1, 1, 0],
  ];
  const uvs = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  const faces = [
    [0, 1, 2],
    [0, 2, 3],
  ];

  const body = new Writer(true);
  body.i16(0); // duplicate-name counter
  body.u16(name.length).ascii(name);
  body.f32(0).f32(0).f32(0); // centre
  body.f32(1).f32(0).f32(0); // x axis
  body.f32(0).f32(1).f32(0); // y axis
  body.f32(0).f32(0).f32(1); // z axis

  const matrix = [...IDENTITY_4x3];
  matrix[3] = translation[0];
  matrix[7] = translation[1];
  matrix[11] = translation[2];
  for (const v of matrix) body.f32(v);

  body.u32(positions.length);
  for (const [x, y, z] of positions) body.f32(x).f32(y).f32(z);
  body.u32(uvs.length);
  for (const [u, v] of uvs) body.f32(u).f32(v);
  body.u32(faces.length);
  for (const face of faces) {
    body.u8(0); // flags: not a hole
    body.u16(face.length);
    body.u16(0); // material index
    for (const idx of face) body.u32(idx).u32(idx);
  }

  const out = new Writer(true);
  out.ascii('Caligari V00.01BLH'.padEnd(31, ' ')).ascii('\n');
  out.ascii('PolH').i16(0).i16(1).i32(1).i32(0).u32(body.length).raw(new Uint8Array(body.buffer()));
  out.ascii('END ').i16(1).i16(0).i32(2).i32(0).u32(0);
  return out.buffer();
}

/** A big-endian IFF LightWave object: four points, two triangles, one surface. */
export function makeLwob({ surface = 'Default', formType = 'LWOB' } = {}) {
  const chunk = (tag, payload) => {
    const w = new Writer(false);
    w.ascii(tag).u32(payload.length).raw(payload);
    if (payload.length % 2 === 1) w.u8(0);
    return new Uint8Array(w.buffer());
  };

  const pnts = new Writer(false);
  for (const [x, y, z] of [
    [-1, 0, -1],
    [1, 0, -1],
    [1, 0, 1],
    [-1, 0, 1],
  ]) {
    pnts.f32(x).f32(y).f32(z);
  }

  const srfs = new Writer(false);
  srfs.ascii(surface).u8(0);
  if ((surface.length + 1) % 2 === 1) srfs.u8(0);

  const pols = new Writer(false);
  for (const face of [[0, 1, 2], [0, 2, 3]]) {
    pols.u16(face.length);
    for (const i of face) pols.u16(i);
    pols.i16(1); // 1-based surface index
  }

  const surf = new Writer(false);
  surf.ascii(surface).u8(0);
  if ((surface.length + 1) % 2 === 1) surf.u8(0);
  surf.ascii('COLR').u16(4).u8(200).u8(100).u8(50).u8(0);

  const payload = [
    chunk('PNTS', new Uint8Array(pnts.buffer())),
    chunk('SRFS', new Uint8Array(srfs.buffer())),
    chunk('POLS', new Uint8Array(pols.buffer())),
    chunk('SURF', new Uint8Array(surf.buffer())),
  ];

  const body = new Writer(false);
  body.ascii(formType);
  for (const c of payload) body.raw(c);

  const out = new Writer(false);
  out.ascii('FORM').u32(body.length).raw(new Uint8Array(body.buffer()));
  return out.buffer();
}

export function makeVideoscapeAscii({ lineEnding = '\n' } = {}) {
  const lines = [
    '3DG1',
    '4',
    '-1.0 0.0 -1.0',
    '1.0 0.0 -1.0',
    '1.0 0.0 1.0',
    '-1.0 0.0 1.0',
    '3 0 1 2 4',
    '3 0 2 3 4',
  ];
  return new Writer().ascii(lines.join(lineEnding) + lineEnding).buffer();
}

/**
 * An uncompressed 4-bitplane ILBM. Pixel (x,y) gets colour index
 * `(x + y) % 4`, which exercises the plane-to-index recombination.
 */
export function makeIlbm({ width = 16, height = 4, planes = 4, compression = 0 } = {}) {
  const bytesPerRow = ((width + 15) >> 4) * 2;

  const bmhd = new Writer(false);
  bmhd.u16(width).u16(height).i16(0).i16(0);
  bmhd.u8(planes).u8(0).u8(compression).u8(0);
  bmhd.u16(0).u8(10).u8(11).i16(320).i16(200);

  const cmap = new Writer(false);
  const palette = [];
  for (let i = 0; i < 1 << planes; i++) {
    const rgb = [i * 16, 255 - i * 16, (i * 32) & 0xff];
    palette.push(rgb);
    cmap.u8(rgb[0]).u8(rgb[1]).u8(rgb[2]);
  }

  const body = new Writer(false);
  const expected = [];
  for (let y = 0; y < height; y++) {
    const rowPlanes = Array.from({ length: planes }, () => new Uint8Array(bytesPerRow));
    for (let x = 0; x < width; x++) {
      const index = (x + y) % (1 << planes);
      expected.push(index);
      for (let p = 0; p < planes; p++) {
        if (index & (1 << p)) rowPlanes[p][x >> 3] |= 0x80 >> (x & 7);
      }
    }
    for (const plane of rowPlanes) body.raw(plane);
  }

  const chunk = (tag, writer) => {
    const w = new Writer(false);
    const payload = new Uint8Array(writer.buffer());
    w.ascii(tag).u32(payload.length).raw(payload);
    if (payload.length % 2 === 1) w.u8(0);
    return new Uint8Array(w.buffer());
  };

  const inner = new Writer(false);
  inner.ascii('ILBM');
  inner.raw(chunk('BMHD', bmhd));
  inner.raw(chunk('CMAP', cmap));
  inner.raw(chunk('BODY', body));

  const out = new Writer(false);
  out.ascii('FORM').u32(inner.length).raw(new Uint8Array(inner.buffer()));
  return { buffer: out.buffer(), palette, expected, width, height };
}

/** An 8-bit RLE PCX with a trailing 256-colour VGA palette. */
export function makePcx({ width = 8, height = 4 } = {}) {
  const w = new Writer(true);
  w.u8(0x0a).u8(5).u8(1).u8(8);
  w.u16(0).u16(0).u16(width - 1).u16(height - 1);
  w.u16(72).u16(72);
  for (let i = 0; i < 48; i++) w.u8(0);
  w.u8(0).u8(1).u16(width).u16(1);
  while (w.length < 128) w.u8(0);

  const expected = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = (x + y * width) & 0xff;
      expected.push(index);
      // Values with the top two bits set must be escaped as a run of one.
      if ((index & 0xc0) === 0xc0) w.u8(0xc1);
      w.u8(index);
    }
  }

  w.u8(0x0c);
  const palette = [];
  for (let i = 0; i < 256; i++) {
    const rgb = [i, (i * 3) & 0xff, (i * 7) & 0xff];
    palette.push(rgb);
    w.u8(rgb[0]).u8(rgb[1]).u8(rgb[2]);
  }

  return { buffer: w.buffer(), palette, expected, width, height };
}

/** A single-image 32-bit BGRA icon. */
export function makeIco({ width = 4, height = 4 } = {}) {
  const pixels = new Writer(true);
  const expected = [];
  // DIB rows are stored bottom-up.
  for (let y = height - 1; y >= 0; y--) {
    for (let x = 0; x < width; x++) {
      const rgba = [x * 60, y * 60, 128, 255];
      pixels.u8(rgba[2]).u8(rgba[1]).u8(rgba[0]).u8(rgba[3]);
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) expected.push([x * 60, y * 60, 128, 255]);
  }

  const dib = new Writer(true);
  dib.u32(40).i32(width).i32(height * 2).u16(1).u16(32);
  dib.u32(0).u32(0).i32(0).i32(0).u32(0).u32(0);
  dib.raw(new Uint8Array(pixels.buffer()));
  const maskRowBytes = ((width + 31) >> 5) << 2;
  for (let i = 0; i < maskRowBytes * height; i++) dib.u8(0);

  const dibBytes = new Uint8Array(dib.buffer());
  const out = new Writer(true);
  out.u16(0).u16(1).u16(1);
  out.u8(width).u8(height).u8(0).u8(0).u16(1).u16(32).u32(dibBytes.length).u32(22);
  out.raw(dibBytes);

  return { buffer: out.buffer(), expected, width, height };
}

/** A two-profile USGS DEM with a 1-metre z resolution. */
export function makeDem({ profiles = 3, rows = 4 } = {}) {
  const header = new Array(1024).fill(' ');
  const put = (start, text) => {
    for (let i = 0; i < text.length; i++) header[start + i] = text[i];
  };
  put(0, 'SYNTHETIC QUAD                          ');
  put(816, '0.300000E+02'); // x resolution
  put(828, '0.300000E+02'); // y resolution
  put(840, '0.100000E+01'); // z resolution
  put(738, '0.000000000000000D+00'.padStart(24));
  put(762, '0.100000000000000D+03'.padStart(24));
  put(852, String(1).padStart(6));
  put(858, String(profiles).padStart(6));

  let text = header.join('');
  const expected = [];
  for (let c = 0; c < profiles; c++) {
    const values = [];
    for (let r = 0; r < rows; r++) values.push(c * 10 + r);
    expected.push(values);
    text +=
      `${String(1).padStart(6)}${String(c + 1).padStart(6)}` +
      `${String(rows).padStart(6)}${String(1).padStart(6)}` +
      // x, y, local datum elevation, then the profile's min and max.
      ` 0.0D+00 0.0D+00 100.0D+00 0.0D+00 200.0D+00 ` +
      values.map((v) => String(v).padStart(6)).join('') +
      '\n';
  }

  return { buffer: new Writer().ascii(text).buffer(), expected, profiles, rows };
}

export function makeLws() {
  const lines = [
    'LWSC',
    '1',
    '',
    'FirstFrame 1',
    'LastFrame 60',
    'FramesPerSecond 24',
    'LoadObject Objects/SPACE/SHUTTLE.lwo',
    'ShowObject 6 1',
    'LoadObject Objects/LAND/TERRAIN.lwo',
    'AddNullObject Target',
    'AddLight',
    'LightName Key',
    'LoadImage Images/STARS.iff',
  ];
  return new Writer().ascii(lines.join('\r\n')).buffer();
}

export function make3dsStub() {
  // Just enough for detection: a 0x4D4D chunk whose length matches the file.
  const w = new Writer(true);
  w.u16(0x4d4d).u32(10).u16(0x0002).u32(0);
  return w.buffer();
}

export { Writer };
