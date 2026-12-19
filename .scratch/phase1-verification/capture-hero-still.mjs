import { chromium } from '@playwright/test';
import path from 'node:path';

const outDir = process.argv[2];
const baseUrl = process.argv[3] || 'http://127.0.0.1:5173/retreats/the-valley';

const viewports = [
  { name: '1280x900', width: 1280, height: 900 },
  { name: '1440x900', width: 1440, height: 900 },
  { name: '1920x1080', width: 1920, height: 1080 },
  { name: '375x812', width: 375, height: 812 }
];

const browser = await chromium.launch();
const context = await browser.newContext({ reducedMotion: 'reduce' });
const page = await context.newPage();

for (const vp of viewports) {
  await page.setViewportSize({ width: vp.width, height: vp.height });
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('section.retreat-hero', { timeout: 30000 });
  await page.waitForTimeout(3000);

  const file = path.join(outDir, `${vp.name}.png`);
  await page.screenshot({ path: file, fullPage: false });
  console.log('wrote', file);

  const copySel = '.retreat-hero-copy, .split-hero-copy';
  const cardSel = '.retreat-hero-calendar-slot, .split-hero-card-slot';
  const mobileSel = 'section.retreat-hero .lg\\:hidden';

  if (vp.width >= 1024) {
    const copy = page.locator(copySel).first();
    const card = page.locator(cardSel).first();
    if (await copy.count()) {
      await copy.screenshot({ path: path.join(outDir, `${vp.name}-copy.png`) });
    }
    if (await card.count()) {
      await card.screenshot({ path: path.join(outDir, `${vp.name}-card.png`) });
    }
  } else {
    const mobile = page.locator(mobileSel).first();
    if (await mobile.count()) {
      await mobile.screenshot({ path: path.join(outDir, `${vp.name}-mobile-copy.png`) });
    }
  }
}

await browser.close();
