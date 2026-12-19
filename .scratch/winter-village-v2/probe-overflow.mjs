import { chromium } from 'playwright';
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto('http://localhost:5199/winter-village', { waitUntil: 'networkidle' });
const chain = await page.evaluate(() => {
  const out = [];
  let el = document.querySelector('[data-wv-summary]');
  while (el && el !== document.documentElement) {
    const cs = getComputedStyle(el);
    out.push({
      el: `${el.tagName}.${(el.className||'').toString().split(' ').slice(0,3).join('.')}`.slice(0,60),
      overflow: `${cs.overflowX}/${cs.overflowY}`,
      display: cs.display,
      transform: cs.transform === 'none' ? '-' : 'HAS',
      contain: cs.contain,
      height: cs.height
    });
    el = el.parentElement;
  }
  return out;
});
console.table(chain);
await browser.close();
