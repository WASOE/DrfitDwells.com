import { chromium } from '@playwright/test';

const baseUrl = process.argv[2] || 'http://127.0.0.1:5173/valley';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto(baseUrl, { waitUntil: 'networkidle', timeout: 90000 });
await page.waitForSelector('.split-hero-card-slot', { timeout: 30000 });
await page.waitForTimeout(4000);

const metrics = await page.evaluate(() => {
  const slot = document.querySelector('.split-hero-card-slot');
  const shell = document.querySelector('.hero-booking-card-shell');
  const list = document.querySelector('.valley-hero-stay-list');
  const rows = document.querySelectorAll('.paid-traffic-stay-selector--embedded > li');
  if (!slot) return { error: 'card slot not found' };
  return {
    slot: {
      clientHeight: slot.clientHeight,
      scrollHeight: slot.scrollHeight,
      overflows: slot.scrollHeight > slot.clientHeight + 1
    },
    shell: shell
      ? { clientHeight: shell.clientHeight, scrollHeight: shell.scrollHeight }
      : null,
    list: list ? { clientHeight: list.clientHeight, scrollHeight: list.scrollHeight } : null,
    rowCount: rows.length
  };
});

console.log(JSON.stringify(metrics, null, 2));
await browser.close();
process.exit(metrics.slot?.overflows ? 1 : 0);
