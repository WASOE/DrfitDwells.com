import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const BASE = 'http://localhost:5199/winter-village';
const OUT = new URL('./shots/', import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });

const dismiss = async (page) => {
  for (const name of [/^accept$/i, /decline optional/i]) {
    const btn = page.getByRole('button', { name });
    if (await btn.count()) {
      await btn.first().click({ timeout: 1500 }).catch(() => {});
      break;
    }
  }
  await page.waitForTimeout(300);
};

const browser = await chromium.launch();

for (const [name, width, height] of [
  ['desktop-1440', 1440, 900],
  ['mobile-375', 375, 812],
  ['mobile-390', 390, 844]
]) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(() => {});
  await dismiss(page);
  await page.waitForTimeout(500);

  // overflow check
  const overflow = await page.evaluate(() => ({
    doc: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
    vw: window.innerWidth
  }));
  console.log(name, 'overflow', overflow);

  await page.screenshot({ path: `${OUT}${name}-hero.png` });

  const card = await page.$('[data-wv-hero-selector]');
  if (card) await card.screenshot({ path: `${OUT}${name}-selector.png` });

  // first-scroll content check on mobile
  if (width <= 430) {
    const firstFold = await page.evaluate(() => {
      const h1 = document.querySelector('#wv-hero-title');
      const price = document.querySelector('.wv-hero-option-price');
      const cta = document.querySelector('.wv-hero-option-cta');
      const vh = window.innerHeight;
      const inFold = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.top < vh && r.bottom > 0;
      };
      return {
        h1: h1?.textContent?.trim(),
        h1InFold: inFold(h1),
        firstPrice: price?.textContent?.trim(),
        priceInFold: inFold(price),
        ctaInFold: inFold(cta),
        ctaHeight: cta ? Math.round(cta.getBoundingClientRect().height) : null
      };
    });
    console.log(name, 'firstFold', firstFold);
  }

  await page.close();
}

await browser.close();
console.log('done', OUT);
