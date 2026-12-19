import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const BASE = 'http://localhost:5199/winter-village';
const OUT = new URL('./shots/', import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });

const dismissCookies = async (page) => {
  for (const name of [/^accept$/i, /decline optional/i]) {
    const btn = page.getByRole('button', { name });
    if (await btn.count()) {
      await btn.first().click({ timeout: 2000 }).catch(() => {});
      break;
    }
  }
  await page.waitForTimeout(400);
};

const settle = async (page) => {
  await page.waitForLoadState('networkidle').catch(() => {});
  await dismissCookies(page);
  await page.evaluate(async () => {
    await new Promise((r) => {
      let y = 0;
      const step = () => {
        y += 700;
        window.scrollTo(0, y);
        if (y < document.body.scrollHeight) setTimeout(step, 60);
        else {
          window.scrollTo(0, 0);
          setTimeout(r, 350);
        }
      };
      step();
    });
  });
  await page.waitForTimeout(500);
};

const browser = await chromium.launch();

for (const [name, width, height] of [
  ['desktop-1440', 1440, 900],
  ['desktop-1920', 1920, 1080],
  ['mobile-390', 390, 844]
]) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await settle(page);

  await page.screenshot({ path: `${OUT}${name}-full.png`, fullPage: true });
  await page.screenshot({ path: `${OUT}${name}-hero.png` });

  for (const [sel, label] of [
    ['.wv-ways', 'ways'],
    ['.wv-christmas', 'christmas'],
    ['.wv-parent', 'parent'],
    ['.wv-founding', 'founding'],
    ['.wv-config', 'config'],
    ['.wv-dates', 'dates'],
    ['.wv-close', 'close'],
    ['.wv-faq', 'faq']
  ]) {
    const el = await page.$(sel);
    if (el) await el.screenshot({ path: `${OUT}${name}-${label}.png` }).catch(() => {});
  }

  // sticky summary in view
  await page.locator('#winter-packages').scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}${name}-sticky.png` });

  // each product selected
  for (const [tabName, label] of [
    ['Winter Village Stay', 'stay'],
    ['Parent & Child Winter Weekend', 'parent-child'],
    ['Christmas in the Valley', 'christmas']
  ]) {
    await page.getByRole('tab', { name: new RegExp(tabName, 'i') }).click();
    await page.waitForTimeout(350);
    const cfg = await page.$('.wv-config');
    if (cfg) await cfg.screenshot({ path: `${OUT}${name}-product-${label}.png` });
  }

  await page.close();
  console.log('captured', name);
}

await browser.close();
console.log('done ->', OUT);
