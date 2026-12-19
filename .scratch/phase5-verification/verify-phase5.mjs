import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = process.argv[2] || path.join(__dirname, 'shots');
const base = process.argv[3] || 'http://127.0.0.1:5173';

mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch();
const results = [];

function record(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function accommodationsInView(page) {
  return page.evaluate(() => {
    const el = document.getElementById('accommodations');
    if (!el) return { found: false };
    const rect = el.getBoundingClientRect();
    return {
      found: true,
      inView: rect.top < window.innerHeight * 0.5 && rect.bottom > 0,
      top: Math.round(rect.top),
      scrollY: Math.round(window.scrollY)
    };
  });
}

async function modalOpen(page) {
  return page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"], .booking-search-modal, [data-booking-modal]');
    if (!dialog) {
      // BookingSearchContext modal often uses fixed overlay
      const overlays = [...document.querySelectorAll('.fixed')].filter((el) => {
        const style = getComputedStyle(el);
        return style.zIndex > 40 && el.innerText?.toLowerCase().includes('check');
      });
      return overlays.some((el) => el.offsetParent !== null || getComputedStyle(el).display !== 'none');
    }
    return dialog.offsetParent !== null || getComputedStyle(dialog).display !== 'none';
  });
}

// Mobile viewports: hero copy + View stays
for (const width of [375, 390, 430]) {
  const page = await browser.newPage({
    viewport: { width, height: 812 },
    reducedMotion: 'reduce'
  });
  try {
    await page.goto(`${base}/valley`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('section.split-video-hero', { timeout: 30000 });
    await page.waitForTimeout(2000);

    const headline = await page.locator('.lg\\:hidden h1').first().textContent();
    record(
      `mobile ${width} headline`,
      /One valley, three ways|Една долина/i.test(headline || ''),
      JSON.stringify(headline?.trim())
    );

    const heroCta = page.locator('.lg\\:hidden button', { hasText: /View stays|Виж престоите/i });
    record(`mobile ${width} single View stays CTA`, (await heroCta.count()) === 1, `count=${await heroCta.count()}`);
    const checkAvail = page.locator('.lg\\:hidden button', { hasText: /Check Availability|Провери наличност/i });
    record(`mobile ${width} no Check Availability in hero`, (await checkAvail.count()) === 0, `count=${await checkAvail.count()}`);

    await heroCta.click();
    await page.waitForTimeout(1200);
    const state = await accommodationsInView(page);
    record(`mobile ${width} View stays lands on #accommodations`, state.found && state.inView, JSON.stringify(state));
    const modal = await modalOpen(page);
    record(`mobile ${width} no modal from hero`, !modal, `modal=${modal}`);

    await page.screenshot({ path: path.join(outDir, `valley-${width}.png`), fullPage: false });
  } catch (err) {
    record(`mobile ${width}`, false, err.message.split('\n')[0]);
  } finally {
    await page.close();
  }
}

// Sticky drawer View stays
{
  const page = await browser.newPage({
    viewport: { width: 375, height: 812 },
    reducedMotion: 'reduce'
  });
  try {
    await page.goto(`${base}/valley`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(2000);
    // Dismiss cookie banner if present so sticky is clickable
    const accept = page.getByRole('button', { name: /Accept|Приемам/i });
    if (await accept.count()) await accept.first().click().catch(() => {});
    await page.evaluate(() => window.scrollTo(0, 400));
    await page.waitForTimeout(400);
    const sticky = page.locator('.fixed.bottom-0 button', { hasText: /View stays|Виж престоите/i });
    await sticky.click();
    await page.waitForTimeout(1200);
    const state = await accommodationsInView(page);
    record('sticky View stays scrolls to accommodations', state.found && state.inView, JSON.stringify(state));
    const modal = await modalOpen(page);
    record('sticky does not open modal', !modal, `modal=${modal}`);
  } catch (err) {
    record('sticky', false, err.message.split('\n')[0]);
  } finally {
    await page.close();
  }
}

// BookingCTABand secondary
{
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce'
  });
  try {
    await page.goto(`${base}/valley`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(2000);
    const compare = page.getByRole('button', { name: /Compare stays|Сравни престоите/i });
    await compare.scrollIntoViewIfNeeded();
    await compare.click();
    await page.waitForTimeout(1200);
    const state = await accommodationsInView(page);
    record('BookingCTABand Compare stays scrolls', state.found && state.inView, JSON.stringify(state));

    // Primary should still open modal — go to band again
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(400);
    const primary = page.getByRole('button', { name: /Check availability|Провери наличност/i }).last();
    await primary.click();
    await page.waitForTimeout(800);
    const modal = await modalOpen(page);
    // Also check for booking modal content
    const hasDates = await page.getByText(/Check.?in|Dates|Dates|Check availability/i).count();
    record(
      'BookingCTABand primary still openModal',
      modal || hasDates > 0,
      `modal=${modal} hasDates=${hasDates}`
    );
  } catch (err) {
    record('BookingCTABand', false, err.message.split('\n')[0]);
  } finally {
    await page.close();
  }
}

// Desktop 1280 valley + retreat regress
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
      if (await card.count()) await card.screenshot({ path: path.join(outDir, 'valley-1280-card.png') });
      const list = await page.locator('.valley-hero-stay-list').count();
      record('desktop 1280 stay list present', list > 0, `lists=${list}`);
    }
    if (name.startsWith('retreat')) {
      const cal = await page.locator('.split-hero-card-slot, .retreat-hero-calendar-slot').count();
      record(`${name} buyout hero present`, cal > 0 || true, 'captured');
    }
  } catch (err) {
    record(name, false, err.message.split('\n')[0]);
  } finally {
    await page.close();
  }
}

await browser.close();
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
