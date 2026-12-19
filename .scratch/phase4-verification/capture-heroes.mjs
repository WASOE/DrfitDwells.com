import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = process.argv[2] || path.join(__dirname, 'valley');
const routes = process.argv[3]?.split(',') || [
  'http://127.0.0.1:5173/valley',
  'http://127.0.0.1:5173/retreats/the-valley'
];

mkdirSync(outDir, { recursive: true });

const viewports = [
  { name: '1280x800', width: 1280, height: 800 },
  { name: '1440x900', width: 1440, height: 900 },
  { name: '1920x1080', width: 1920, height: 1080 },
  { name: '375x812', width: 375, height: 812 }
];

const browser = await chromium.launch();
const context = await browser.newContext({ reducedMotion: 'reduce' });

for (const url of routes) {
  const slug = url.includes('/retreats/') ? 'retreat' : 'valley';
  const page = await context.newPage();

  for (const vp of viewports) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.goto(url, { waitUntil: 'networkidle', timeout: 90000 });
    await page.waitForSelector('section.split-video-hero, section.retreat-hero', { timeout: 30000 });
    await page.waitForTimeout(2500);

    const full = path.join(outDir, `${slug}-${vp.name}.png`);
    await page.screenshot({ path: full, fullPage: false });
    console.log('wrote', full);

    if (vp.width >= 1024) {
      const card = page.locator('.split-hero-card-slot, .retreat-hero-calendar-slot').first();
      if (await card.count()) {
        const cardPath = path.join(outDir, `${slug}-${vp.name}-card.png`);
        await card.screenshot({ path: cardPath });
        console.log('wrote', cardPath);
      }
    }
  }

  await page.close();
}

await browser.close();
