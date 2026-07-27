#!/usr/bin/env node
/**
 * Scale test: drives the UI against a full-size replica of a real library,
 * checking that the catalog merge, facets, virtualised list, previews, rename
 * and bulk removal all hold up at ~17k files.
 *
 *   node scripts/scale-test.js <library-root> [baseUrl]
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.argv[2]);
const baseUrl = process.argv[3] ?? 'http://127.0.0.1:4173';

const failures = [];
const check = (ok, label, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(label);
};

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'],
});
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });

const consoleErrors = [];
page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text()));
page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));

const t0 = Date.now();
await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#app:not([hidden])', { timeout: 60000 });
const bootMs = Date.now() - t0;
check(bootMs < 20000, 'boots at full scale', `${bootMs}ms to interactive`);

const total = await page.locator('#list-count').innerText();
check(/16,7\d\d files/.test(total), 'all files listed', total);

// The whole point of virtualisation: DOM size must not track library size.
const domRows = await page.locator('#list-rows .row').count();
check(domRows < 80, 'DOM holds only visible rows', `${domRows} row elements for ~16.7k files`);

/* ------------------------------------------------------ catalog metadata */

async function open(query) {
  await page.fill('#search', query);
  await page.waitForTimeout(320);
  const row = page.locator('#list-rows .row:not([hidden])').first();
  if ((await row.count()) === 0) return null;
  await row.click();
  await page.waitForTimeout(900);
  return {
    hud: await page.locator('#stage-hud').innerText(),
    facts: await page.locator('#detail-facts').innerText(),
    badges: await page.locator('#detail-badges').innerText(),
    name: await page.locator('#detail-name').innerText(),
  };
}

const cob = await open('OBJECTS/LAND/DEVTOWER.COB');
check(/triangles/.test(cob?.hud ?? ''), 'COB at its real source path renders', cob?.hud.replace(/\n/g, ' | '));
check(/Collection/.test(cob?.facts ?? ''), 'catalog metadata attached via source_path', (cob?.facts ?? '').split('\n').slice(0, 2).join(' '));

const dem = await open('Disc 1/DEM/VA/ANNANDAL.DEM');
check(/samples/.test(dem?.hud ?? ''), 'DEM under "Disc 1" renders as terrain', dem?.hud.replace(/\n/g, ' | '));

const iff = await open('Disc 1/TEXTURES/IFF_24/MISC/PLASTER.IFF');
check(/\d+x\d+/.test(iff?.hud ?? ''), 'ILBM under "Disc 1" decodes', iff?.hud.replace(/\n/g, ' | '));

const ico = await open('Icons/everyday icons/PC/Note/Green.ico');
check(/\d+x\d+/.test(ico?.hud ?? ''), 'ICO under "Icons" decodes', ico?.hud.replace(/\n/g, ' | '));

/* ---------------------------------------------------------- manifest facets */

// Clear the search first — facet counts reflect the active filters, so reading
// them mid-search would only show the one matching file.
await page.fill('#search', '');
await page.waitForTimeout(400);

const bucketFacet = await page.locator('#filter-bucket').innerText();
check(/_DELETABLE/.test(bucketFacet), 'manifest buckets appear as a filter', bucketFacet.replace(/\n/g, ' '));

await page.locator('#filter-bucket .facet__item', { hasText: '_DELETABLE' }).first().click();
await page.waitForTimeout(600);
const deletable = await page.locator('#list-count').innerText();
check(/5,259 of/.test(deletable), 'filtering to _DELETABLE isolates the junk', deletable);

const bulkLabel = await page.locator('#btn-bulk-remove').innerText();
check(/Remove all 5,259/.test(bulkLabel), 'bulk remove offered for the filtered set', bulkLabel);

/* ------------------------------------------------------- filter responsiveness */

const t1 = Date.now();
await page.fill('#search', 'DEVTOWER');
await page.waitForFunction(() => !/^16,7/.test(document.getElementById('list-count').textContent), null, {
  timeout: 5000,
});
const filterMs = Date.now() - t1;
check(filterMs < 2000, 'search stays responsive over 16.7k files', `${filterMs}ms`);

/* ---------------------------------------------------------------- rename */

// Release the _DELETABLE filter, or the model we want to rename is filtered out.
await page.locator('#filter-bucket .facet__item[aria-pressed="true"]').first().click();
await page.waitForTimeout(400);

await page.fill('#search', 'OBJECTS/LAND/DEVTOWER.COB');
await page.waitForTimeout(320);
await page.locator('#list-rows .row:not([hidden])').first().click();
await page.waitForTimeout(700);

await page.click('#btn-rename');
await page.waitForTimeout(200);
await page.fill('#rename-input', 'DEVTOWER_RENAMED.COB');
await page.press('#rename-input', 'Enter');
await page.waitForTimeout(900);

const renamedOnDisk = fs.existsSync(path.join(root, 'OBJECTS/LAND/DEVTOWER_RENAMED.COB'));
check(renamedOnDisk, 'rename moves the file on disk');
check(!fs.existsSync(path.join(root, 'OBJECTS/LAND/DEVTOWER.COB')), 'old filename is gone');
check(
  (await page.locator('#detail-name').innerText()) === 'DEVTOWER_RENAMED.COB',
  'inspector reflects the new name'
);

// The renamed file must still be openable and keep its catalog metadata.
await page.fill('#search', 'DEVTOWER_RENAMED');
await page.waitForTimeout(320);
await page.locator('#list-rows .row:not([hidden])').first().click();
await page.waitForTimeout(800);
check(/triangles/.test(await page.locator('#stage-hud').innerText()), 'renamed file still previews');

// Rename a removed file: it should rename inside _DELETE and still restore.
await page.click('#btn-remove');
await page.waitForTimeout(700);
check(
  fs.existsSync(path.join(root, '_DELETE/OBJECTS/LAND/DEVTOWER_RENAMED.COB')),
  'removed file lands in _DELETE'
);
await page.click('#btn-rename');
await page.waitForTimeout(200);
await page.fill('#rename-input', 'QUARANTINED.COB');
await page.press('#rename-input', 'Enter');
await page.waitForTimeout(900);
check(
  fs.existsSync(path.join(root, '_DELETE/OBJECTS/LAND/QUARANTINED.COB')),
  'a quarantined file renames in place inside _DELETE'
);

await page.click('#btn-clear');
await page.waitForTimeout(900);
check(
  fs.existsSync(path.join(root, 'OBJECTS/LAND/QUARANTINED.COB')),
  'restoring a renamed quarantined file returns it under its new name'
);

check(consoleErrors.length === 0, 'no console errors', consoleErrors.slice(0, 3).join(' / '));

await browser.close();
console.log(`\n${failures.length === 0 ? 'all checks passed' : `${failures.length} FAILED: ${failures.join(', ')}`}`);
process.exit(failures.length === 0 ? 0 : 1);
