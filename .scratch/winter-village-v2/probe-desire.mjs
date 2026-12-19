import { chromium } from 'playwright';
const browser = await chromium.launch();
for (const [label,w,h] of [['desktop',1440,900],['mobile',390,844]]) {
  const page = await browser.newPage({ viewport: { width: w, height: h } });
  await page.goto('http://localhost:5199/winter-village', { waitUntil: 'networkidle' });
  const a = page.getByRole('button', { name: /^accept$/i });
  if (await a.count()) await a.first().click().catch(()=>{});
  await page.waitForTimeout(400);

  const check = async (sel, name) => {
    await page.locator(sel).evaluate((el) => {
      const r = el.getBoundingClientRect();
      window.scrollTo(0, r.top + window.scrollY - (window.innerHeight - r.height) / 2);
    });
    await page.waitForTimeout(600);
    const v = await page.evaluate(() =>
      document.querySelector('[data-wv-summary]').classList.contains('is-visible'));
    return `${name}=${v ? 'BAR SHOWN' : 'hidden'}`;
  };

  const out = [];
  for (const [sel, name] of [['.wv-hero','hero'],['.wv-ways','ways'],
    ['.wv-christmas','christmas'],['.wv-parent','parent'],['.wv-founding','founding'],
    ['#winter-packages','configurator'],['.wv-dates','dates'],['.wv-close','close'],['.wv-faq','faq']]) {
    out.push(await check(sel, name));
  }
  console.log(label, '|', out.join('  '));
  await page.close();
}
await browser.close();
