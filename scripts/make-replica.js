#!/usr/bin/env node
/**
 * Rebuild a stand-in for a real library from its own manifest, so the tool can
 * be tested at true scale and against the true directory layout.
 *
 * Files are created at the manifest's `src` paths — i.e. where they actually
 * sit on disk — and filled with valid bytes for their format wherever we have
 * a fixture builder, so previews genuinely render. Everything else gets a small
 * placeholder.
 *
 *   node scripts/make-replica.js <manifest.csv> <out-dir> [assets.json]
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseCsv } from '../src/csv.js';
import {
  makeCob,
  makeLwob,
  makeVideoscapeAscii,
  makeIlbm,
  makePcx,
  makeIco,
  makeDem,
  makeLws,
} from '../test/fixtures.js';

const [manifestPath, outDir, assetsPath] = process.argv.slice(2);
if (!manifestPath || !outDir) {
  console.error('usage: make-replica.js <manifest.csv> <out-dir> [assets.json]');
  process.exit(1);
}

const root = path.resolve(outDir);
const rows = parseCsv(await fs.readFile(manifestPath, 'utf8'));
console.log(`manifest: ${rows.length} rows`);

// Build real bytes once per format, then reuse — 16k fixture builds would be
// needlessly slow and the content doesn't need to differ per file.
const cob = Buffer.from(makeCob({ name: 'replica' }));
const lwob = Buffer.from(makeLwob({ surface: 'Hull' }));
const geo = Buffer.from(makeVideoscapeAscii());
const ilbm = Buffer.from(makeIlbm({ width: 64, height: 48 }).buffer);
const pcx = Buffer.from(makePcx({ width: 48, height: 32 }).buffer);
const ico = Buffer.from(makeIco({ width: 32, height: 32 }).buffer);
const dem = Buffer.from(makeDem({ profiles: 24, rows: 24 }).buffer);
const lws = Buffer.from(makeLws());

const byExtension = new Map(
  Object.entries({
    cob: cob,
    lwo: lwob,
    lw: lwob,
    lwob: lwob,
    geo: geo,
    '3d': geo,
    iff: ilbm,
    ilbm: ilbm,
    lbm: ilbm,
    pcx: pcx,
    ico: ico,
    dem: dem,
    lws: lws,
    scn: lws,
  })
);

const placeholder = Buffer.alloc(96, 0x2e);

let written = 0;
let real = 0;
const madeDirs = new Set();

for (const row of rows) {
  const src = String(row.src ?? '').replace(/\\/g, '/');
  if (!src || src.includes('..')) continue;

  const target = path.join(root, src);
  if (!target.startsWith(root)) continue;

  const dir = path.dirname(target);
  if (!madeDirs.has(dir)) {
    await fs.mkdir(dir, { recursive: true });
    madeDirs.add(dir);
  }

  const ext = path.extname(src).slice(1).toLowerCase();
  const body = byExtension.get(ext);
  if (body) real++;
  await fs.writeFile(target, body ?? placeholder);
  written++;
}

// Copy the catalogs in so the metadata merge runs exactly as it will for real.
if (assetsPath) {
  await fs.copyFile(assetsPath, path.join(root, '_ASSETS.json'));
}
await fs.copyFile(manifestPath, path.join(root, '_MANIFEST.csv'));

console.log(`wrote ${written} files to ${root} (${real} with real format bytes)`);
