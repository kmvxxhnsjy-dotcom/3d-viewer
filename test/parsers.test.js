import test from 'node:test';
import assert from 'node:assert/strict';

import { parseCob } from '../src/cob.js';
import { parseLwob } from '../src/lwob.js';
import { parseVideoscape } from '../src/videoscape.js';
import { parseIlbm, parsePcx } from '../src/imageformats.js';
import { parseIco } from '../src/ico.js';
import { parseDem } from '../src/dem.js';
import { parseLws } from '../src/lws.js';
import { detect } from '../src/formats.js';
import { ParseError, unpackBits } from '../src/binary.js';
import {
  makeCob,
  makeLwob,
  makeVideoscapeAscii,
  makeIlbm,
  makePcx,
  makeIco,
  makeDem,
  makeLws,
  make3dsStub,
} from './fixtures.js';

test('COB: decodes vertices, faces and UVs', () => {
  const result = parseCob(makeCob());
  assert.equal(result.format, 'cob');
  assert.equal(result.meshes.length, 1);

  const mesh = result.meshes[0];
  assert.equal(mesh.name, 'cube');
  assert.equal(mesh.positions.length, 12);
  assert.deepEqual([...mesh.positions.slice(0, 3)], [-1, -1, 0]);
  assert.equal(mesh.faces.length, 2);
  assert.deepEqual(mesh.faces[0].indices, [0, 1, 2]);
  assert.deepEqual(mesh.faces[1].indices, [0, 2, 3]);
  assert.equal(mesh.uvs.length, 8);
});

test('COB: carries the node transform into a column-major matrix', () => {
  const mesh = parseCob(makeCob({ translation: [5, 6, 7] })).meshes[0];
  // Column-major translation lives in elements 12..14.
  assert.deepEqual(mesh.matrix.slice(12, 15), [5, 6, 7]);
});

test('COB: rejects ASCII storage with an actionable message', () => {
  const buffer = makeCob();
  new Uint8Array(buffer)[15] = 'A'.charCodeAt(0);
  assert.throws(() => parseCob(buffer), (err) => err instanceof ParseError && /ASCII-storage/.test(err.message));
});

test('COB: a truncated trailing chunk keeps the geometry already decoded', () => {
  const full = new Uint8Array(makeCob());
  const truncated = full.slice(0, full.length - 12).buffer;
  const result = parseCob(truncated);
  assert.equal(result.meshes.length, 1);
});

test('LWOB: decodes points, polygons and surface names', () => {
  const result = parseLwob(makeLwob());
  assert.equal(result.format, 'lwob');
  assert.deepEqual(result.surfaceNames, ['Default']);

  const mesh = result.meshes[0];
  assert.equal(mesh.positions.length, 12);
  assert.deepEqual([...mesh.positions.slice(0, 3)], [-1, 0, -1]);
  assert.equal(mesh.faces.length, 2);
  assert.deepEqual(mesh.faces[0].indices, [0, 1, 2]);
  // Surface indices are 1-based in the file, 0-based in the parsed output.
  assert.equal(mesh.faces[0].materialIndex, 0);
});

test('LWOB: reads the SURF colour subchunk', () => {
  const surface = parseLwob(makeLwob()).surfaces[0];
  assert.equal(surface.name, 'Default');
  assert.deepEqual(
    surface.color.map((c) => Math.round(c * 255)),
    [200, 100, 50]
  );
});

test('LWOB: odd-length surface names stay aligned', () => {
  // "Chrome" is even; "Metal" is odd and forces an IFF pad byte.
  const result = parseLwob(makeLwob({ surface: 'Metal' }));
  assert.deepEqual(result.surfaceNames, ['Metal']);
  assert.equal(result.meshes[0].faces.length, 2);
});

test('LWOB: LWLO layered objects parse as a single layer here', () => {
  const result = parseLwob(makeLwob({ formType: 'LWLO' }));
  assert.equal(result.format, 'lwlo');
  assert.equal(result.meshes.length, 1);
});

test('Videoscape: parses ASCII objects with any line ending', () => {
  for (const lineEnding of ['\n', '\r\n', '\r']) {
    const result = parseVideoscape(makeVideoscapeAscii({ lineEnding }));
    assert.equal(result.format, 'videoscape_ascii', `line ending ${JSON.stringify(lineEnding)}`);
    assert.equal(result.meshes[0].positions.length, 12);
    assert.equal(result.meshes[0].faces.length, 2);
    assert.deepEqual(result.meshes[0].faces[0].indices, [0, 1, 2]);
  }
});

test('ILBM: recombines bitplanes into the right palette colours', () => {
  const fixture = makeIlbm();
  const image = parseIlbm(fixture.buffer);
  assert.equal(image.width, fixture.width);
  assert.equal(image.height, fixture.height);
  assert.equal(image.info.planes, 4);

  for (let i = 0; i < fixture.expected.length; i++) {
    const [r, g, b] = fixture.palette[fixture.expected[i]];
    assert.deepEqual(
      [image.rgba[i * 4], image.rgba[i * 4 + 1], image.rgba[i * 4 + 2]],
      [r, g, b],
      `pixel ${i}`
    );
  }
});

test('ILBM: HAM6 is reported as HAM, not as a 6-plane palette image', () => {
  // Rebuild with a CAMG chunk asserting HAM mode.
  const fixture = makeIlbm({ planes: 6 });
  const bytes = new Uint8Array(fixture.buffer);
  const withCamg = withChunk(bytes, 'CAMG', new Uint8Array([0, 0, 0x08, 0x00]));
  const image = parseIlbm(withCamg);
  assert.equal(image.info.mode, 'HAM6');
  assert.equal(image.info.colors, 4096);
});

test('PCX: decodes RLE runs against the VGA palette', () => {
  const fixture = makePcx();
  const image = parsePcx(fixture.buffer);
  assert.equal(image.width, fixture.width);
  assert.equal(image.height, fixture.height);
  assert.match(image.info.mode, /256-colour/);

  for (let i = 0; i < fixture.expected.length; i++) {
    const [r, g, b] = fixture.palette[fixture.expected[i]];
    assert.deepEqual(
      [image.rgba[i * 4], image.rgba[i * 4 + 1], image.rgba[i * 4 + 2]],
      [r, g, b],
      `pixel ${i}`
    );
  }
});

test('ICO: decodes a 32-bit icon and flips it right way up', () => {
  const fixture = makeIco();
  const image = parseIco(fixture.buffer);
  assert.equal(image.width, fixture.width);
  assert.equal(image.height, fixture.height);
  for (let i = 0; i < fixture.expected.length; i++) {
    assert.deepEqual([...image.rgba.slice(i * 4, i * 4 + 4)], fixture.expected[i], `pixel ${i}`);
  }
});

test('DEM: reconstructs elevation profiles into a heightfield', () => {
  const fixture = makeDem();
  const dem = parseDem(fixture.buffer);
  assert.equal(dem.width, fixture.profiles);
  assert.equal(dem.height, fixture.rows);
  assert.equal(dem.info.complete, true);

  for (let c = 0; c < fixture.profiles; c++) {
    for (let r = 0; r < fixture.rows; r++) {
      // Fixture elevations sit on a 100.0 local datum with a 1-metre z scale.
      assert.equal(dem.heights[r * dem.width + c], 100 + fixture.expected[c][r], `profile ${c} row ${r}`);
    }
  }
});

test('LWS: extracts object references and frame range', () => {
  const scene = parseLws(makeLws());
  assert.equal(scene.objects.length, 3);
  assert.deepEqual(
    scene.objects.map((o) => o.name),
    ['SHUTTLE.lwo', 'TERRAIN.lwo', 'Target']
  );
  assert.deepEqual(scene.images, ['Images/STARS.iff']);
  assert.equal(scene.settings.LastFrame, '60');
});

test('unpackBits: literal runs, repeat runs and the no-op byte', () => {
  //  2 -> copy 3 literals | -3 -> repeat next byte 4x | -128 -> skip
  const src = new Uint8Array([2, 10, 20, 30, 0xfd, 99, 0x80, 0, 40]);
  const out = new Uint8Array(8);
  unpackBits(src, 0, src.length, out, 0, out.length);
  assert.deepEqual([...out], [10, 20, 30, 99, 99, 99, 99, 40]);
});

test('detect: identifies every format by content, not extension', () => {
  const cases = [
    [makeCob(), 'model.bin', 'cob'],
    [makeLwob(), 'ship.dat', 'lwob'],
    [makeVideoscapeAscii(), 'thing', 'videoscape'],
    [makeIlbm().buffer, 'pic', 'ilbm'],
    [makePcx().buffer, 'pic', 'pcx'],
    [makeIco().buffer, 'thing', 'ico'],
    [makeLws(), 'scene', 'lws_scene'],
    [make3dsStub(), 'mesh', '3ds'],
  ];
  for (const [buffer, filename, expected] of cases) {
    assert.equal(detect(buffer, filename, buffer.byteLength).id, expected, filename);
  }
});

test('detect: recognises magic numbers containing NUL bytes', () => {
  // These signatures must be written as escapes in the source, not as literal
  // control characters — regression guard for both the escaping and the logic.
  const cases = [
    [[0x49, 0x49, 0x2a, 0x00], 'tiff', 'TIFF little-endian'],
    [[0x4d, 0x4d, 0x00, 0x2a], 'tiff', 'TIFF big-endian'],
    [[0x00, 0x01, 0x00, 0x00], 'ttf', 'TrueType sfnt 1.0'],
  ];
  for (const [bytes, expected, label] of cases) {
    const buffer = new Uint8Array([...bytes, 0, 0, 0, 0]).buffer;
    assert.equal(detect(buffer, 'no-extension', buffer.byteLength).id, expected, label);
  }
});

test('detect: falls back to the extension when bytes are inconclusive', () => {
  const tga = new Uint8Array(64);
  tga[2] = 2;
  tga[16] = 24;
  const result = detect(tga.buffer, 'BARK1.TGA', tga.byteLength);
  assert.equal(result.id, 'tga');
  assert.equal(result.viaExtension, true);
});

test('detect: flags formats we deliberately do not decode', () => {
  const empty = new Uint8Array(32).buffer;
  const result = detect(empty, 'MYSTERY.R4', 32);
  assert.equal(result.support, 'metadata');
});

/** Splice an extra chunk into an existing IFF FORM, fixing up the FORM size. */
function withChunk(formBytes, tag, payload) {
  const header = new Uint8Array(4 + 4 + payload.length);
  for (let i = 0; i < 4; i++) header[i] = tag.charCodeAt(i);
  new DataView(header.buffer).setUint32(4, payload.length, false);
  header.set(payload, 8);

  const out = new Uint8Array(formBytes.length + header.length);
  out.set(formBytes.subarray(0, 12), 0);
  out.set(header, 12);
  out.set(formBytes.subarray(12), 12 + header.length);
  new DataView(out.buffer).setUint32(4, out.length - 8, false);
  return out.buffer;
}
