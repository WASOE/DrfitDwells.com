import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = process.argv[2] || path.join(__dirname, 'after');
const baseUrl = process.argv[3] || 'http://127.0.0.1:5173/off-grid-stays-bulgaria';

mkdirSync(outDir, { recursive: true });

const viewports = [
  { name: '1280x900', width: 1280, height: 900 },
  { name: '375x812', width: 375, height: 812 }
];

const browser = await chromium.launch();
const context = await browser.newContext({ reducedMotion: 'reduce' });
const page = await context.newPage();

for (const vp of viewports) {
  await page.setViewportSize({ width: vp.width, height: vp.height });
  await page.goto(baseUrl, { waitUntil: 'networkidle', timeout: 90000 });
  await page.waitForSelector('h1', { timeout: 30000 });
  await page.waitForTimeout(2000);

  const file = path.join(outDir, `${vp.name}.png`);
  await page.screenshot({ path: file, fullPage: false });
  console.log('wrote', file);
}

await browser.close();
