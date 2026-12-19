import { chromium } from '@playwright/test';
import { mkdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, 'shots');
const base = process.argv[2] || 'http://127.0.0.1:5173';
mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch();
const results = [];

function record(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function bookingModalOpen(page) {
  return page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"][aria-labelledby="booking-modal-title"]');
    return !!dialog;
  });
}

for (const width of [375, 390, 430]) {
  const page = await browser.newPage({
    viewport: { width, height: 812 },
    reducedMotion: 'reduce'
  });
  try {
    await page.goto(`${base}/valley`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('section.split-video-hero', { timeout: 30000 });
    await page.waitForTimeout(2000);

    // Dismiss cookie if blocking
    const accept = page.getByRole('button', { name: /Accept|Приемам/i });
    if (await accept.count()) await accept.first().click().catch(() => {});

    const h1 = (await page.locator('.lg\\:hidden h1').first().textContent())?.trim();
    record(`mobile ${width} title`, h1 === 'The Valley', JSON.stringify(h1));

    const h2 = (await page.locator('.lg\\:hidden h2').first().textContent())?.trim();
    record(
      `mobile ${width} subtitle`,
      /Private Village Above the Clouds/i.test(h2 || ''),
      JSON.stringify(h2)
    );

    const primary = page.locator('.lg\\:hidden button', {
      hasText: /Check Availability|Провери наличност/i
    });
    const secondary = page.locator('.lg\\:hidden button', {
      hasText: /Explore Stays|Разгледай престои/i
    });
    record(`mobile ${width} both CTAs`, (await primary.count()) >= 1 && (await secondary.count()) >= 1, `p=${await primary.count()} s=${await secondary.count()}`);

    const viewStays = page.locator('.lg\\:hidden button', { hasText: /View stays|Виж престоите/i });
    record(`mobile ${width} no View stays CTA`, (await viewStays.count()) === 0, `count=${await viewStays.count()}`);

    await primary.first().click();
    await page.waitForTimeout(1000);
    const modal = await bookingModalOpen(page);
    record(`mobile ${width} Check Availability opens modal`, modal, `modal=${modal}`);

    // Escape modal if open
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(400);

    const drawer = page.locator('.fixed.bottom-0 button', {
      hasText: /Check Availability|Провери наличност/i
    });
    record(`mobile ${width} BookingDrawer present`, (await drawer.count()) >= 1, `count=${await drawer.count()}`);

    await page.screenshot({ path: path.join(outDir, `valley-${width}.png`), fullPage: false });
  } catch (err) {
    record(`mobile ${width}`, false, err.message.split('\n')[0]);
  } finally {
    await page.close();
  }
}

// Drawer openModal
{
  const page = await browser.newPage({
    viewport: { width: 375, height: 812 },
    reducedMotion: 'reduce'
  });
  try {
    await page.goto(`${base}/valley`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(2000);
    const accept = page.getByRole('button', { name: /Accept|Приемам/i });
    if (await accept.count()) await accept.first().click().catch(() => {});
    await page.evaluate(() => window.scrollTo(0, 500));
    await page.waitForTimeout(400);
    await page.locator('.fixed.bottom-0 button', { hasText: /Check Availability/i }).click();
    await page.waitForTimeout(1000);
    const modal = await bookingModalOpen(page);
    record('BookingDrawer opens modal', modal, `modal=${modal}`);
  } catch (err) {
    record('BookingDrawer', false, err.message.split('\n')[0]);
  } finally {
    await page.close();
  }
}

// BookingCTABand secondary default (openModal)
{
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce'
  });
  try {
    await page.goto(`${base}/valley`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(2000);
    const compare = page.getByRole('button', { name: /Compare stays/i });
    await compare.scrollIntoViewIfNeeded();
    await compare.click();
    await page.waitForTimeout(1000);
    const modal = await bookingModalOpen(page);
    record('BookingCTABand Compare stays opens modal', modal, `modal=${modal}`);
  } catch (err) {
    record('BookingCTABand secondary', false, err.message.split('\n')[0]);
  } finally {
    await page.close();
  }
}

// Desktop 1280 + buyout captures
for (const [name, url] of [
  ['valley-1280', `${base}/valley`],
  ['retreat-1280', `${base}/retreats/the-valley`],
  ['retreat-375', `${base}/retreats/the-valley`]
]) {
  const page = await browser.newPage({
    viewport: name.includes('375')
      ? { width: 375, height: 812 }
      : { width: 1280, height: 800 },
    reducedMotion: 'reduce'
  });
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('section.split-video-hero', { timeout: 30000 });
    await page.waitForTimeout(2500);
    await page.screenshot({ path: path.join(outDir, `${name}.png`), fullPage: false });
    if (name === 'valley-1280') {
      const card = page.locator('.split-hero-card-slot').first();
      if (await card.count()) {
        await card.screenshot({ path: path.join(outDir, 'valley-1280-card.png') });
      }
      const list = await page.locator('.valley-hero-stay-list').count();
      record('desktop stay list present', list > 0, `lists=${list}`);
    }
    record(`${name} captured`, true, '');
  } catch (err) {
    record(name, false, err.message.split('\n')[0]);
  } finally {
    await page.close();
  }
}

await browser.close();

// Pixel compare against Phase 4 card
const phase4 = path.resolve(__dirname, '../phase4-verification/valley-1280x800-card.png');
const phase5 = path.join(outDir, 'valley-1280-card.png');
if (existsSync(phase4) && existsSync(phase5)) {
  const a = PNG.sync.read(readFileSync(phase4));
  const b = PNG.sync.read(readFileSync(phase5));
  if (a.width === b.width && a.height === b.height) {
    const diff = new PNG({ width: a.width, height: a.height });
    const ae = pixelmatch(a.data, b.data, diff.data, a.width, a.height, { threshold: 0.1 });
    record('desktop card AE vs Phase 4', ae === 0, `AE=${ae}`);
  } else {
    record('desktop card AE vs Phase 4', false, `dims ${a.width}x${a.height} vs ${b.width}x${b.height}`);
  }
} else {
  record('desktop card AE vs Phase 4', false, 'missing capture files');
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
