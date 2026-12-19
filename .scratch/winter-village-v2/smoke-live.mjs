import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const BASE = 'https://driftdwells.com/winter-village';
const OUT = new URL('./shots/', import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });

const dismiss = async (page) => {
  for (const name of [/^accept$/i, /decline optional/i]) {
    const btn = page.getByRole('button', { name });
    if (await btn.count()) {
      await btn.first().click({ timeout: 2000 }).catch(() => {});
      break;
    }
  }
  await page.waitForTimeout(400);
};

const browser = await chromium.launch();
const results = [];

for (const [label, width, height] of [
  ['desktop-1440', 1440, 900],
  ['mobile-390', 390, 844]
]) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
  const resp = await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForLoadState('networkidle').catch(() => {});
  await dismiss(page);
  await page.waitForSelector('#wv-hero-title', { timeout: 20000 });
  await page.waitForSelector('[data-wv-hero-selector]', { timeout: 10000 });

  const info = await page.evaluate(() => {
    const h1 = document.querySelector('#wv-hero-title')?.textContent?.trim();
    const prices = [...document.querySelectorAll('.wv-hero-option-price')].map((el) => el.textContent.trim());
    const ctas = [...document.querySelectorAll('.wv-hero-option-cta')].map((el) => el.textContent.trim());
    const banned = /€15,?000|founding|donat|WINTER PHOTOGRAPH TO COME|Get winter booking updates/i.test(
      document.body.innerText
    );
    return {
      title: document.title,
      h1,
      prices,
      ctas,
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      banned
    };
  });

  // Click first View package and confirm scroll to configurator
  await page.getByRole('button', { name: /^View package$/i }).first().click();
  await page.waitForTimeout(900);
  const afterClick = await page.evaluate(() => {
    const cfg = document.querySelector('#winter-packages');
    const tab = document.querySelector('.wv-product-tab[aria-selected="true"]');
    return {
      configuratorVisible: !!cfg && cfg.getBoundingClientRect().top < window.innerHeight,
      selectedTab: tab?.textContent?.replace(/\s+/g, ' ').trim().slice(0, 80) || null
    };
  });

  await page.screenshot({ path: `${OUT}live-${label}-hero.png`, fullPage: false });
  results.push({
    label,
    status: resp?.status(),
    ...info,
    ...afterClick
  });
  await page.close();
}

await browser.close();
console.log(JSON.stringify(results, null, 2));
