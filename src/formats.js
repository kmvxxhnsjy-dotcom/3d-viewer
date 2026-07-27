import { latin1 } from './binary.js';

/**
 * Content-sniffing format registry.
 *
 * Extensions in this library are unreliable — files came off Amiga, Mac and
 * DOS media, were renamed by extraction tools, and in many cases never had an
 * extension to begin with. So detection reads magic bytes first and only falls
 * back to the extension when the bytes are inconclusive.
 *
 * `group` decides which viewer is used; `support` decides what the UI promises:
 *   full         — decoded by a parser we trust
 *   experimental — decoded, but the format lacks an authoritative spec
 *   metadata     — recognised, no pixel/geometry preview available
 */

export const GROUPS = {
  MODEL: 'model',
  IMAGE: 'image',
  TERRAIN: 'terrain',
  SCENE: 'scene',
  FONT: 'font',
  TEXT: 'text',
  ARCHIVE: 'archive',
  BINARY: 'binary',
};

const EXTENSION_HINTS = {
  cob: 'cob',
  scn: 'lws_scene',
  lwo: 'lwob',
  lwob: 'lwob',
  lw: 'lwob',
  obj: 'obj',
  stl: 'stl',
  '3ds': '3ds',
  prj: '3ds',
  geo: 'videoscape',
  '3d': 'videoscape',
  lws: 'lws_scene',
  dem: 'dem',
  tga: 'tga',
  targa: 'tga',
  iff: 'ilbm',
  ilbm: 'ilbm',
  lbm: 'ilbm',
  ham: 'ilbm',
  pcx: 'pcx',
  pct: 'pict',
  pict: 'pict',
  pic: 'pict',
  ico: 'ico',
  cur: 'ico',
  tif: 'tiff',
  tiff: 'tiff',
  ttf: 'ttf',
  otf: 'otf',
  ttc: 'ttf',
  pfb: 'pfb',
  pfa: 'pfb',
  fon: 'fon',
  txt: 'text',
  doc: 'text',
  nfo: 'text',
  readme: 'text',
  me: 'text',
  lha: 'archive',
  lzh: 'archive',
  zip: 'archive',
  sit: 'archive',
  sea: 'archive',
  hqx: 'archive',
};

/** Everything the viewer knows how to present, keyed by format id. */
export const FORMATS = {
  cob: { label: 'trueSpace object', group: GROUPS.MODEL, support: 'full' },
  lwob: { label: 'LightWave object (pre-6.0)', group: GROUPS.MODEL, support: 'full' },
  lwo2: { label: 'LightWave object (6.0+)', group: GROUPS.MODEL, support: 'full' },
  '3ds': { label: '3D Studio mesh', group: GROUPS.MODEL, support: 'full' },
  obj: { label: 'Wavefront OBJ', group: GROUPS.MODEL, support: 'full' },
  stl: { label: 'Stereolithography', group: GROUPS.MODEL, support: 'full' },
  videoscape: { label: 'Videoscape 3D', group: GROUPS.MODEL, support: 'full' },
  videoscape_binary: { label: 'Videoscape 3D (binary)', group: GROUPS.MODEL, support: 'experimental' },
  sculpt3d: {
    label: 'Sculpt 3D/4D scene',
    group: GROUPS.BINARY,
    support: 'metadata',
    note: 'No public specification for the Sculpt-Animate scene format; showing file details only.',
  },
  refl_r4: {
    label: 'Reflections R4 object',
    group: GROUPS.BINARY,
    support: 'metadata',
    note: 'Reflections R4 is an undocumented Amiga format; showing file details only.',
  },

  dem: { label: 'USGS elevation model', group: GROUPS.TERRAIN, support: 'full' },
  lws_scene: { label: 'LightWave scene', group: GROUPS.SCENE, support: 'full' },

  ilbm: { label: 'IFF ILBM bitmap', group: GROUPS.IMAGE, support: 'full' },
  pbm: { label: 'IFF PBM bitmap', group: GROUPS.IMAGE, support: 'full' },
  pcx: { label: 'ZSoft PCX', group: GROUPS.IMAGE, support: 'full' },
  ico: { label: 'Windows icon', group: GROUPS.IMAGE, support: 'full' },
  tga: { label: 'Truevision TGA', group: GROUPS.IMAGE, support: 'full' },
  tiff: { label: 'TIFF', group: GROUPS.IMAGE, support: 'full' },
  jpeg: { label: 'JPEG', group: GROUPS.IMAGE, support: 'full', native: true },
  png: { label: 'PNG', group: GROUPS.IMAGE, support: 'full', native: true },
  gif: { label: 'GIF', group: GROUPS.IMAGE, support: 'full', native: true },
  bmp: { label: 'Windows bitmap', group: GROUPS.IMAGE, support: 'full', native: true },
  webp: { label: 'WebP', group: GROUPS.IMAGE, support: 'full', native: true },
  pict: {
    label: 'QuickDraw PICT',
    group: GROUPS.BINARY,
    support: 'metadata',
    note: 'PICT is an interpreted QuickDraw command stream; no decoder is bundled.',
  },

  ttf: { label: 'TrueType font', group: GROUPS.FONT, support: 'full', native: true },
  otf: { label: 'OpenType font', group: GROUPS.FONT, support: 'full', native: true },
  pfb: {
    label: 'Type 1 font',
    group: GROUPS.FONT,
    support: 'metadata',
    note: 'Browsers cannot load Type 1 fonts; showing file details only.',
  },
  fon: { label: 'Windows bitmap font', group: GROUPS.BINARY, support: 'metadata' },
  toaster_cg_font: { label: 'Toaster CG font', group: GROUPS.BINARY, support: 'metadata' },

  text: { label: 'Text', group: GROUPS.TEXT, support: 'full' },
  archive: {
    label: 'Archive',
    group: GROUPS.ARCHIVE,
    support: 'metadata',
    note: 'Extract this outside the tool to inspect its contents.',
  },
  unknown: { label: 'Unrecognised', group: GROUPS.BINARY, support: 'metadata' },
};

/**
 * Identify a file from its leading bytes (and, as a tiebreaker, its name).
 * `head` should be at least 1024 bytes when available; `size` is the full file
 * size, which some heuristics need even when only a prefix was fetched.
 */
export function detect(head, filename = '', size = head.byteLength) {
  const bytes = new Uint8Array(head);
  const ext = filename.includes('.') ? filename.split('.').pop().toLowerCase() : '';
  const byMagic = sniff(bytes, size);
  if (byMagic) return describe(byMagic, ext, filename);

  const hint = EXTENSION_HINTS[ext];
  if (hint) return describe(hint, ext, filename, { viaExtension: true });

  if (looksLikeText(bytes)) return describe('text', ext, filename, { viaExtension: true });
  return describe('unknown', ext, filename);
}

function sniff(bytes, size) {
  const tag = (at, n = 4) => latin1(bytes.subarray(at, at + n));
  const u16le = (at) => bytes[at] | (bytes[at + 1] << 8);

  if (bytes.length >= 8 && tag(0, 8) === 'Caligari') return 'cob';

  if (bytes.length >= 12 && tag(0) === 'FORM') {
    const type = tag(8);
    if (type === 'LWOB' || type === 'LWLO') return 'lwob';
    if (type === 'LWO2' || type === 'LWO3') return 'lwo2';
    if (type === 'ILBM' || type === 'ACBM') return 'ilbm';
    if (type === 'PBM ') return 'pbm';
    return 'unknown';
  }

  if (bytes.length >= 4) {
    const four = tag(0);
    if (four === '3DG1' || four === '3DG2' || four === '3DG3') return 'videoscape';
    if (four === '3DB1') return 'videoscape_binary';
    if (four === 'OTTO') return 'otf';
    if (four === 'true' || four === 'ttcf') return 'ttf';
    if (four === 'II*\u0000' || four === 'MM\u0000*') return 'tiff';
    if (four === 'RIFF' && tag(8) === 'WEBP') return 'webp';
    // TrueType's sfnt version is the 32-bit value 0x00010000.
    if (four === '\u0000\u0001\u0000\u0000') return 'ttf';
  }

  if (bytes[0] === 0x89 && tag(1, 3) === 'PNG') return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (tag(0, 3) === 'GIF') return 'gif';
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return 'bmp';
  if (bytes[0] === 0x80 && bytes[1] === 0x01) return 'pfb';
  if (tag(0, 2) === 'MZ') return 'fon';
  if (tag(0, 2) === 'PK' && bytes[2] === 0x03) return 'archive';
  if (tag(0, 4) === 'LWSC' || /^LightWave/i.test(tag(0, 9))) return 'lws_scene';

  // 3D Studio: the file is one 0x4D4D chunk whose declared length is the size.
  if (bytes.length >= 6 && u16le(0) === 0x4d4d) {
    const declared = bytes[2] | (bytes[3] << 8) | (bytes[4] << 16) | (bytes[5] << 24);
    if (declared > 0 && Math.abs(declared - size) <= 16) return '3ds';
  }

  // ICO/CUR: reserved=0, type in {1,2}, plausible image count.
  if (bytes.length >= 6 && u16le(0) === 0 && (u16le(2) === 1 || u16le(2) === 2)) {
    const count = u16le(4);
    if (count > 0 && count < 512) return 'ico';
  }

  // PCX: fixed manufacturer byte plus plausible encoding and depth.
  if (bytes[0] === 0x0a && bytes[2] <= 1 && bytes[3] > 0 && bytes[3] <= 8 && bytes[65] > 0 && bytes[65] <= 4) {
    return 'pcx';
  }

  // LHA/LZH place their signature five bytes in.
  if (bytes.length >= 7 && tag(2, 3) === '-lh') return 'archive';
  if (bytes.length >= 4 && tag(0, 4) === 'SIT!') return 'archive';

  // PICT v2 carries a 512-byte launch stub before the opcode stream.
  if (bytes.length >= 528) {
    const op = (bytes[512 + 10] << 8) | bytes[512 + 11];
    if (op === 0x0011) return 'pict';
  }

  return null;
}

function describe(id, ext, filename, extra = {}) {
  const spec = FORMATS[id] ?? FORMATS.unknown;
  return {
    id,
    ext,
    filename,
    label: spec.label,
    group: spec.group,
    support: spec.support,
    note: spec.note ?? null,
    native: spec.native ?? false,
    ...extra,
  };
}

/**
 * Cheap guess for list rows and facets, where downloading 11,000 files to sniff
 * them is out of the question. Prefers the catalog's recorded format, then the
 * extension. `detect()` still has the final say once the bytes are in hand.
 */
export function guess(filename, catalogFormat = null) {
  const normalised = normaliseCatalogFormat(catalogFormat);
  if (normalised && FORMATS[normalised]) return describe(normalised, extensionOf(filename), filename);

  const ext = extensionOf(filename);
  const hint = EXTENSION_HINTS[ext];
  if (hint) return describe(hint, ext, filename, { viaExtension: true });
  return describe('unknown', ext, filename);
}

/** The catalog uses a few ids of its own; map them onto the registry's. */
function normaliseCatalogFormat(format) {
  if (!format) return null;
  const map = {
    videoscape_ascii: 'videoscape',
    tiff_le: 'tiff',
    tiff_be: 'tiff',
    lwo2: 'lwo2',
    lwo3: 'lwo2',
    pbm: 'pbm',
    jpg: 'jpeg',
  };
  return map[format] ?? format;
}

function extensionOf(filename) {
  return filename.includes('.') ? filename.split('.').pop().toLowerCase() : '';
}

/**
 * TGA has no leading magic. Only trust the extension, and only when the header
 * bytes are self-consistent, so we don't hand arbitrary junk to the decoder.
 */
export function looksLikeTga(bytes) {
  if (bytes.length < 18) return false;
  const imageType = bytes[2];
  const validType = [1, 2, 3, 9, 10, 11].includes(imageType);
  const depth = bytes[16];
  const validDepth = [8, 15, 16, 24, 32].includes(depth);
  return validType && validDepth;
}

function looksLikeText(bytes) {
  const sample = bytes.subarray(0, Math.min(bytes.length, 512));
  if (sample.length === 0) return false;
  let printable = 0;
  for (const b of sample) {
    if (b === 9 || b === 10 || b === 13 || (b >= 32 && b < 127)) printable++;
    else if (b === 0) return false;
  }
  return printable / sample.length > 0.9;
}
