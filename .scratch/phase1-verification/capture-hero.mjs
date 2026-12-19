import { chromium } from '@playwright/test';
import path from 'node:path';

const outDir = process.argv[2];
const baseUrl = process.argv[3] || 'http://127.0.0.1:5173/retreats/the-valley';

const viewports = [
  { name: '1280x900', width: 1280, height: 900, mobile: false },
  { name: '1440x900', width: 1440, height: 900, mobile: false },
  { name: '1920x1080', width: 1920, height: 1080, mobile: false },
  { name: '375x812', width: 375, height: 812, mobile: true }
];

const browser = await chromium.launch();
const page = await browser.newPage();

for (const vp of viewports) {
  await page.setViewportSize({ width: vp.width, height: vp.height });
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('section.retreat-hero', { timeout: 30000 });
  await page.waitForTimeout(4000);
  const file = path.join(outDir, `${vp.name}.png`);
  await page.screenshot({ path: file, fullPage: false });
  console.log('wrote', file);
}

await browser.close();
