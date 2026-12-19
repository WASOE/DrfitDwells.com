import { chromium } from '@playwright/test';

const base = process.argv[2] || 'http://127.0.0.1:5173';
const language = process.argv[3] || 'en';
const prefix = language === 'bg' ? '/bg' : '';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

const results = [];

async function record(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

await page.goto(`${base}${prefix}/valley`, { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForSelector('.split-hero-card-slot', { timeout: 30000 });
await page.waitForTimeout(5000);

const unitButtons = page.locator('.paid-traffic-stay-selector--embedded button', {
  hasText: /Check availability|Провери наличност/
});
const unitCount = await unitButtons.count();
await record('unit row count', unitCount === 3, `found ${unitCount}`);

const expectedUnits = [
  { slug: 'a-frame', hash: '#booking' },
  { slug: 'lux-cabin', hash: '#booking' },
  { slug: 'stone-house', hash: '#booking' }
];

for (let i = 0; i < expectedUnits.length; i += 1) {
  await page.goto(`${base}${prefix}/valley`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('.split-hero-card-slot', { timeout: 30000 });
  await page.waitForTimeout(4000);

  const button = unitButtons.nth(i);
  await button.click();
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(1500);

  const { pathname, hash } = new URL(page.url());
  const expectedPath = `${prefix}/stays/${expectedUnits[i].slug}`;
  const pathOk = pathname === expectedPath || pathname.endsWith(`/stays/${expectedUnits[i].slug}`);
  const hashOk = hash === expectedUnits[i].hash;
  await record(
    `${language} unit ${expectedUnits[i].slug}`,
    pathOk && hashOk,
    `url=${pathname}${hash}`
  );

  const anchor = await page.evaluate(() => {
    const anchors = [...document.querySelectorAll('[data-booking-anchor]')];
    const visible = anchors.find((el) => el.offsetParent !== null);
    if (!visible) return { found: false };
    const rect = visible.getBoundingClientRect();
    return {
      found: true,
      inView: rect.top < window.innerHeight && rect.bottom > 0
    };
  });
  await record(
    `${language} ${expectedUnits[i].slug} booking anchor`,
    anchor.found,
    anchor.found ? `inView=${anchor.inView}` : 'no anchor'
  );
}

await page.goto(`${base}${prefix}/valley`, { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForSelector('.paid-traffic-stay-selector__promoted a', { timeout: 30000 });
await page.waitForTimeout(3000);
await page.locator('.paid-traffic-stay-selector__promoted a').first().click();
await page.waitForLoadState('domcontentloaded');
await page.waitForTimeout(1000);

{
  const { pathname } = new URL(page.url());
  const expected = `${prefix}/retreats/the-valley`;
  const ok = pathname === expected || pathname.endsWith('/retreats/the-valley');
  await record(`${language} buyout route`, ok, pathname);
}

await browser.close();

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
