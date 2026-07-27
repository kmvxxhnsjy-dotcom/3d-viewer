#!/usr/bin/env node
/**
 * Verifies the no-arguments startup path: a bare `npm start` must serve a
 * folder picker rather than exiting, and picking a folder must load it.
 *
 *   node scripts/picker-test.js <library-root> [baseUrl]
 */
import { chromium } from 'playwright';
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

await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#picker:not([hidden])', { timeout: 15000 });
check(true, 'bare start shows the folder picker instead of exiting');
check(await page.locator('#app').isHidden(), 'workspace stays hidden until a folder is chosen');

// Browse into the parent directory and confirm the listing works.
await page.fill('#picker-path', path.dirname(root));
await page.locator('#picker-up').click();
await page.waitForTimeout(500);
const items = await page.locator('#picker-item, .picker__item').count();
check(items > 0, 'directory browser lists folders', `${items} entries`);

// Type the real path and open it.
await page.fill('#picker-path', root);
await page.click('#picker-open');
await page.waitForSelector('#app:not([hidden])', { timeout: 60000 });
check(true, 'chosen folder opens the workspace');

const count = await page.locator('#list-count').innerText();
check(/16,7\d\d files/.test(count), 'full library loaded through the picker', count);

const buckets = await page.locator('#filter-bucket').innerText();
check(/_DELETABLE/.test(buckets), 'manifest still merged when opened via the picker');

await page.waitForTimeout(1200);
const hud = await page.locator('#stage-hud').innerText();
check(hud.trim().length > 0, 'first asset previews automatically', hud.replace(/\n/g, ' | '));

check(consoleErrors.length === 0, 'no console errors', consoleErrors.slice(0, 3).join(' / '));

await browser.close();
console.log(`\n${failures.length === 0 ? 'all checks passed' : `${failures.length} FAILED: ${failures.join(', ')}`}`);
process.exit(failures.length === 0 ? 0 : 1);
