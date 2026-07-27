#!/usr/bin/env node
/**
 * End-to-end smoke test: drives the real UI in Chromium against the sample
 * library, opening one file of every supported format and exercising the
 * remove/undo round trip on disk.
 *
 *   node scripts/smoke.js <library-root> [baseUrl]
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.argv[2] ?? 'sample-library');
const baseUrl = process.argv[3] ?? 'http://127.0.0.1:4173';
const shotDir = process.env.SHOT_DIR ?? null;

const failures = [];
const check = (ok, label, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(label);
};

// CHROMIUM_PATH lets the test run against a pre-installed browser when the
// bundled Playwright download is unavailable.
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'],
});
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });

const consoleErrors = [];
page.on('console', (msg) => {
  if (msg.type() === 'error') consoleErrors.push(msg.text());
});
page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${err.message}`));

await page.goto(baseUrl, { waitUntil: 'networkidle' });
await page.waitForSelector('#app:not([hidden])', { timeout: 15000 });
check(true, 'app boots');

const rowCount = await page.locator('#list-rows .row:not([hidden])').count();
check(rowCount > 0, 'list renders rows', `${rowCount} visible`);

/** Click the row whose filename matches, then read back what the stage shows. */
async function open(filename) {
  await page.fill('#search', filename);
  await page.waitForTimeout(220);
  const row = page.locator('#list-rows .row:not([hidden])', { hasText: filename }).first();
  await row.click();
  await page.waitForTimeout(750);
  return {
    hud: await page.locator('#stage-hud').innerText(),
    notice: (await page.locator('#detail-notice').isVisible())
      ? await page.locator('#detail-notice').innerText()
      : '',
    badges: await page.locator('#detail-badges').innerText(),
    hasCanvas: (await page.locator('#stage-canvas canvas').isVisible()) ||
      (await page.locator('#stage-overlay canvas').count()) > 0,
    overlay: await page.locator('#stage-overlay').innerText().catch(() => ''),
  };
}

// Recycled rows must actually disappear when the filter shrinks the list,
// otherwise the virtualiser leaves stale rows on screen at old offsets.
await page.fill('#search', 'CANYON.COB');
await page.waitForTimeout(250);
const visibleRows = await page.locator('#list-rows .row:not([hidden])').count();
const countLabel = await page.locator('#list-count').innerText();
const expectedRows = Number(countLabel.split(' ')[0].replace(/,/g, ''));
check(visibleRows === expectedRows, 'virtualised list hides recycled rows', `${visibleRows} shown, label says "${countLabel}"`);
await page.fill('#search', '');
await page.waitForTimeout(250);

const cases = [
  ['CANYON.COB', /triangles/, 'COB model renders geometry'],
  ['SHUTTLE.lwo', /triangles/, 'LWOB model renders geometry'],
  ['LATTICE.geo', /triangles/, 'Videoscape model renders geometry'],
  ['CRATER.DEM', /samples/, 'DEM renders as terrain'],
  ['BARK1.IFF', /64x48/, 'ILBM texture decodes'],
  ['PLATE.PCX', /48x32/, 'PCX texture decodes'],
  ['DISK.ICO', /32x32/, 'ICO decodes'],
  ['LAUNCH.SCN', /objects/, 'LWS scene lists dependencies'],
  ['README.TXT', /lines/, 'text preview renders'],
];

for (const [filename, expected, label] of cases) {
  const result = await open(filename);
  check(expected.test(result.hud), label, result.hud.replace(/\n/g, ' | ') || '(no hud)');
  if (shotDir) {
    await page.screenshot({ path: path.join(shotDir, `${filename.replace(/\W/g, '_')}.png`) });
  }
}

// An undecodable file must still be usable: no preview, but a clear reason.
const mystery = await open('MYSTERY.R4');
check(/No preview|Could not read/.test(mystery.overlay), 'unsupported format degrades gracefully', mystery.overlay.split('\n')[1] ?? '');

/* ------------------------------------------------- remove / undo on disk */

await open('MESA.COB');
await page.click('#btn-remove');
await page.waitForTimeout(600);

const quarantined = path.join(root, '_DELETE', 'MODELS', 'LAND', 'MESA.COB');
check(fs.existsSync(quarantined), 'remove moves the file into _DELETE/ keeping structure', quarantined.replace(root, '…'));
check(!fs.existsSync(path.join(root, 'MODELS', 'LAND', 'MESA.COB')), 'original path no longer holds the file');

const stateFile = path.join(root, '.asset-triage', 'state.json');
check(fs.existsSync(stateFile), 'decision state persisted to disk');

await page.keyboard.press('Control+z');
await page.waitForTimeout(600);
check(fs.existsSync(path.join(root, 'MODELS', 'LAND', 'MESA.COB')), 'undo restores the file to its original path');
check(!fs.existsSync(quarantined), 'undo removes the quarantined copy');

/* ------------------------------------------------------------- keyboard */

await page.fill('#search', '');
await page.waitForTimeout(220);
await page.click('#list-scroll');
await page.keyboard.press('ArrowDown');
await page.waitForTimeout(400);
const beforeKeep = await page.locator('#detail-name').innerText();
await page.keyboard.press('k');
await page.waitForTimeout(500);
const keptRows = await page.locator('#list-rows .row--keep').count();
check(keptRows > 0, 'K marks keep and the row reflects it', `kept "${beforeKeep}"`);

const progress = await page.locator('#progress-label').innerText();
check(/decided/.test(progress), 'progress bar tracks decisions', progress);

/* --------------------------------------------------------- duplicates */

await open('CANYON.COB');
const dupesVisible = await page.locator('#detail-dupes').isVisible();
check(dupesVisible, 'byte-identical copies are surfaced from the catalog');

/* ------------------------------------------------------------ export */

const csv = await page.evaluate(async () => (await fetch('/api/export.csv')).text());
check(csv.split('\n').length > 1 && csv.startsWith('path,decision'), 'CSV export contains decisions');

check(consoleErrors.length === 0, 'no console errors', consoleErrors.slice(0, 3).join(' / '));

await browser.close();

console.log(`\n${failures.length === 0 ? 'all checks passed' : `${failures.length} FAILED: ${failures.join(', ')}`}`);
process.exit(failures.length === 0 ? 0 : 1);
