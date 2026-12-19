import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = process.argv[2] || path.join(__dirname, 'shots');
const base = process.argv[3] || 'http://127.0.0.1:5173';

mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch({
  executablePath: '/usr/bin/google-chrome-stable',
  args: ['--no-sandbox', '--disable-dev-shm-usage']
});

async function dismissConsent(page) {
  const accept = page.getByRole('button', { name: /^accept$/i });
  if (await accept.count()) {
    await accept.first().click().catch(() => {});
    await page.waitForTimeout(300);
  }
}

async function waitForWinter(page) {
  await page.goto(`${base}/winter-village`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('h1', { timeout: 30000 });
  await dismissConsent(page);
  await page.waitForTimeout(1400);
}

async function shot(page, name, options = {}) {
  const file = path.join(outDir, name);
  await page.screenshot({ path: file, ...options });
  console.log('wrote', file);
}

const desktop = await browser.newPage({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 1
});
await waitForWinter(desktop);
await shot(desktop, 'desktop-1440-full.png', { fullPage: true });
await shot(desktop, 'desktop-1440-hero.png', { fullPage: false });

const products = [
  { name: 'stay', tab: /Winter Village Stay/i },
  { name: 'parent-child', tab: /Parent & Child Winter Weekend/i },
  { name: 'christmas', tab: /Christmas in the Valley/i }
];

for (const product of products) {
  await desktop.getByRole('tab', { name: product.tab }).first().click();
  await desktop.waitForTimeout(700);
  const config = desktop.locator('#winter-packages');
  await config.scrollIntoViewIfNeeded();
  await shot(desktop, `desktop-1440-product-${product.name}.png`, {
    fullPage: false
  });
  await config.screenshot({ path: path.join(outDir, `desktop-1440-config-${product.name}.png`) });
}

await desktop.locator('.wv-founding').scrollIntoViewIfNeeded();
await desktop.waitForTimeout(400);
await desktop.locator('.wv-founding').screenshot({
  path: path.join(outDir, 'desktop-1440-founding.png')
});

await desktop.locator('.wv-christmas').scrollIntoViewIfNeeded();
await desktop.waitForTimeout(400);
await desktop.locator('.wv-christmas').screenshot({
  path: path.join(outDir, 'desktop-1440-christmas.png')
});

await desktop.goto(`${base}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
await desktop.waitForTimeout(1500);
await shot(desktop, 'ref-home-1440.png', { fullPage: false });

await desktop.goto(`${base}/build`, { waitUntil: 'domcontentloaded', timeout: 60000 });
await desktop.waitForTimeout(1500);
await shot(desktop, 'ref-build-1440.png', { fullPage: false });
await desktop.close();

const mobile = await browser.newPage({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true
});
await waitForWinter(mobile);
await shot(mobile, 'mobile-390-full.png', { fullPage: true });
await shot(mobile, 'mobile-390-hero.png', { fullPage: false });

await mobile.locator('#winter-packages').scrollIntoViewIfNeeded();
await mobile.waitForTimeout(500);
await shot(mobile, 'mobile-390-sticky-cta.png', { fullPage: false });

await mobile.locator('.wv-founding').scrollIntoViewIfNeeded();
await mobile.waitForTimeout(400);
await mobile.locator('.wv-founding').screenshot({
  path: path.join(outDir, 'mobile-390-founding.png')
});

await mobile.locator('.wv-christmas').scrollIntoViewIfNeeded();
await mobile.waitForTimeout(400);
await mobile.locator('.wv-christmas').screenshot({
  path: path.join(outDir, 'mobile-390-christmas.png')
});

await mobile.close();
await browser.close();
console.log('done');
