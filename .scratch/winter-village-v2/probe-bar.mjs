import { chromium } from 'playwright';
const browser = await chromium.launch();
for (const [label,w,h] of [['desktop',1440,900],['mobile',390,844]]) {
  const page = await browser.newPage({ viewport: { width: w, height: h } });
  await page.goto('http://localhost:5199/winter-village', { waitUntil: 'networkidle' });
  const a = page.getByRole('button', { name: /^accept$/i });
  if (await a.count()) await a.first().click().catch(()=>{});
  await page.waitForTimeout(400);

  const atHero = await page.evaluate(() => {
    const b = document.querySelector('[data-wv-summary]');
    return { visible: b.classList.contains('is-visible'), top: Math.round(b.getBoundingClientRect().top) };
  });

  await page.locator('#winter-packages').evaluate((el) =>
    window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY + 200));
  await page.waitForTimeout(700);
  const atConfig = await page.evaluate(() => {
    const b = document.querySelector('[data-wv-summary]');
    const r = b.getBoundingClientRect();
    const chat = [...document.querySelectorAll('body *')]
      .filter(e => getComputedStyle(e).position === 'fixed' && +getComputedStyle(e).zIndex > 9000)
      .map(e => Math.round(e.getBoundingClientRect().bottom))[0];
    return { visible: b.classList.contains('is-visible'), height: Math.round(r.height),
             barTop: Math.round(r.top), chatBottom: chat, vh: window.innerHeight };
  });

  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForTimeout(700);
  const atEnd = await page.evaluate(() => ({
    visible: document.querySelector('[data-wv-summary]').classList.contains('is-visible') }));

  console.log(label, JSON.stringify({ atHero, atConfig, atEnd }));
  await page.close();
}
await browser.close();
