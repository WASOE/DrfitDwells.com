import { chromium } from 'playwright';

const browser = await chromium.launch();

for (const [label, width, height] of [
  ['desktop', 1440, 900],
  ['mobile', 390, 844]
]) {
  const page = await browser.newPage({ viewport: { width, height } });
  await page.goto('http://localhost:5199/winter-village', { waitUntil: 'networkidle' });
  const accept = page.getByRole('button', { name: /^accept$/i });
  if (await accept.count()) await accept.first().click().catch(() => {});

  // scroll so the configurator top is at the top of the viewport
  await page.locator('#winter-packages').evaluate((el) =>
    window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 40)
  );
  await page.waitForTimeout(600);

  const info = await page.evaluate(() => {
    const bar = document.querySelector('[data-wv-summary]');
    const sec = document.querySelector('#winter-packages');
    const r = bar.getBoundingClientRect();
    const cs = getComputedStyle(bar);
    // what is painted at the bar's centre point?
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      viewportH: window.innerHeight,
      position: cs.position,
      zIndex: cs.zIndex,
      barTop: Math.round(r.top),
      barBottom: Math.round(r.bottom),
      sectionBottom: Math.round(sec.getBoundingClientRect().bottom),
      pinnedToViewportBottom: Math.abs(r.bottom - window.innerHeight) < 4,
      inViewport: r.top < window.innerHeight && r.bottom > 0,
      topmostAtBarCentre: hit ? `${hit.tagName}.${hit.className}`.slice(0, 70) : null
    };
  });
  console.log(label, JSON.stringify(info, null, 2));
  await page.close();
}

await browser.close();
