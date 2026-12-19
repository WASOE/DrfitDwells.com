import { chromium } from 'playwright';
const browser = await chromium.launch();
for (const [label,w,h] of [['desktop',1440,900],['mobile',390,844]]) {
const page = await browser.newPage({ viewport: { width: w, height: h } });
await page.goto('http://localhost:5199/winter-village', { waitUntil: 'networkidle' });
const accept = page.getByRole('button', { name: /^accept$/i });
if (await accept.count()) await accept.first().click().catch(()=>{});
await page.waitForTimeout(500);
const items = await page.evaluate(() => {
  const out = [];
  document.querySelectorAll('body *').forEach((el) => {
    const cs = getComputedStyle(el);
    if (cs.position !== 'fixed') return;
    const r = el.getBoundingClientRect();
    if (r.height === 0 || r.bottom < window.innerHeight - 120) return;
    out.push({
      el: `${el.tagName}.${(el.className||'').toString().split(' ').slice(0,2).join('.')}`.slice(0,44),
      z: cs.zIndex, h: Math.round(r.height),
      top: Math.round(r.top), bottom: Math.round(r.bottom),
      text: (el.textContent||'').trim().slice(0,28)
    });
  });
  return out;
});
console.log('---', label, 'vh=' + h);
console.table(items);
await page.close();
}
await browser.close();
