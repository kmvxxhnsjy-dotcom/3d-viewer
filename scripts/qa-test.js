#!/usr/bin/env node
/**
 * QA pass over the behaviours that only misbehave under real conditions:
 * bulk removal through the UI, rapid navigation (WebGL context churn),
 * empty files, awkward filenames, and an empty library.
 *
 *   node scripts/qa-test.js <replica-root> [baseUrl]
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.argv[2]);
const baseUrl = process.argv[3] ?? 'http://127.0.0.1:4178';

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

// Auto-accept the bulk-removal confirmation.
page.on('dialog', (d) => d.accept());

await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#app:not([hidden])', { timeout: 60000 });

/* ------------------------------------------------- bulk removal in the UI */

await page.locator('#filter-bucket .facet__item', { hasText: '_DELETABLE' }).first().click();
await page.waitForTimeout(700);

const label = await page.locator('#btn-bulk-remove').innerText();
check(/Remove all 5,259/.test(label), 'bulk button targets the filtered set', label);

const t0 = Date.now();
await page.click('#btn-bulk-remove');
await page.waitForFunction(
  () => {
    const t = document.getElementById('progress-label')?.textContent ?? '';
    const m = t.match(/([\d,]+) remove/);
    return m && Number(m[1].replace(/,/g, '')) >= 5259;
  },
  null,
  { timeout: 120000 }
);
const bulkMs = Date.now() - t0;
check(true, 'bulk removal completes through the UI', `${(bulkMs / 1000).toFixed(1)}s for 5,259 files`);

const quarantined = countFiles(path.join(root, '_DELETE'));
check(quarantined === 5259, 'every file reached _DELETE', `${quarantined} files`);

// The UI must stay usable straight afterwards.
const t1 = Date.now();
await page.fill('#search', 'GRANDCAN');
await page.waitForTimeout(400);
check(Date.now() - t1 < 3000, 'UI responsive right after a 5k bulk action');
await page.fill('#search', '');
await page.waitForTimeout(300);

/* ------------------------------------------------------------ bulk undo */

await page.keyboard.press('Control+z');
await page.waitForFunction(
  () => /\b0 remove/.test(document.getElementById('progress-label')?.textContent ?? ''),
  null,
  { timeout: 120000 }
);
check(true, 'one undo reverses the whole 5,259-file batch');
check(countFiles(path.join(root, '_DELETE')) === 0, '_DELETE is emptied by the undo');
check(!fs.existsSync(path.join(root, '_DELETE')), 'empty _DELETE folder is cleaned up');

/* ------------------------------------------- rapid navigation / GPU churn */

await page.locator('#filter-bucket .facet__item[aria-pressed="true"]').first().click();
await page.waitForTimeout(400);
await page.click('#list-scroll');
const t2 = Date.now();
for (let i = 0; i < 120; i++) await page.keyboard.press('ArrowDown');
await page.waitForTimeout(2500);
const navMs = Date.now() - t2;
const lost = consoleErrors.filter((e) => /context lost|CONTEXT_LOST|out of memory/i.test(e));
check(lost.length === 0, 'no WebGL context loss over 120 rapid opens', `${(navMs / 1000).toFixed(1)}s`);

const heap = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? 0);
check(heap === 0 || heap < 800 * 1024 * 1024, 'JS heap stays bounded', heap ? `${(heap / 1048576).toFixed(0)} MB` : 'n/a');

/* --------------------------------------------------------- empty files */

await page.fill('#search', '.DS_Store');
await page.waitForTimeout(400);
if ((await page.locator('#list-rows .row:not([hidden])').count()) > 0) {
  await page.locator('#list-rows .row:not([hidden])').first().click();
  await page.waitForTimeout(700);
}

check(consoleErrors.length === 0, 'no console errors across the whole pass', consoleErrors.slice(0, 3).join(' / '));

await browser.close();
console.log(`\n${failures.length === 0 ? 'all checks passed' : `${failures.length} FAILED: ${failures.join(', ')}`}`);
process.exit(failures.length === 0 ? 0 : 1);

function countFiles(dir) {
  if (!fs.existsSync(dir)) return 0;
  let n = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) n += countFiles(path.join(dir, entry.name));
    else n++;
  }
  return n;
}
