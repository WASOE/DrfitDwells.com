import { chromium } from '@playwright/test';

const base = process.argv[2] || 'http://127.0.0.1:5173';

const browser = await chromium.launch();
const results = [];

function record(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function waitForStayLoaded(page) {
  await page.waitForFunction(
    () => [...document.querySelectorAll('[data-booking-anchor]')].some((el) => el.offsetParent !== null),
    null,
    { timeout: 45000 }
  );
  await page.waitForTimeout(1500);
}

async function bookingAnchorInView(page) {
  return page.evaluate(() => {
    const anchors = [...document.querySelectorAll('[data-booking-anchor]')];
    const visible = anchors.find((el) => el.offsetParent !== null);
    if (!visible) return { found: false };
    const rect = visible.getBoundingClientRect();
    const inView = rect.top < window.innerHeight * 0.85 && rect.bottom > 0;
    return {
      found: true,
      inView,
      top: Math.round(rect.top),
      scrollY: Math.round(window.scrollY),
      hash: location.hash,
      pathname: location.pathname
    };
  });
}

async function clickValleyAFrame(page) {
  await page.waitForSelector(
    '.paid-traffic-stay-selector--embedded:not([aria-hidden="true"]) button',
    { timeout: 45000 }
  );
  await page.waitForTimeout(1000);
  const buttons = page.locator(
    '.paid-traffic-stay-selector--embedded:not([aria-hidden="true"]) button',
    { hasText: /Check availability|Провери наличност/ }
  );
  await buttons.nth(0).click();
}

async function clickOffgridAFrame(page, isMobile) {
  if (isMobile) {
    // Mobile uses stack layout; open stays sheet or use visible stack selector
    const stack = page.locator('.lg\\:hidden ul.flex.flex-col.gap-3').first();
    await stack.waitFor({ state: 'visible', timeout: 45000 });
    await page.waitForTimeout(1500);
    const row = stack.locator('li').filter({ hasText: /A-Frame|А-рамков|a-frame/i }).first();
    await row.getByRole('button', { name: /Check availability|Провери наличност/i }).click();
    return;
  }
  const rows = page.locator('.hidden.lg\\:block ul.flex.flex-col.gap-3 > li');
  await rows.first().waitFor({ state: 'visible', timeout: 45000 });
  await page.waitForTimeout(1500);
  const row = rows.filter({ hasText: /A-Frame|А-рамков|a-frame/i }).first();
  await row.getByRole('button', { name: /Check availability|Провери наличност/i }).click();
}

async function runAFrameCase({ label, path, viewport, source }) {
  const page = await browser.newPage({
    viewport,
    reducedMotion: 'reduce'
  });
  try {
    await page.goto(`${base}${path}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    if (source === 'valley') await clickValleyAFrame(page);
    else await clickOffgridAFrame(page, viewport.width < 1024);
    await page.waitForURL(/\/stays\/a-frame/, { timeout: 30000 });
    await waitForStayLoaded(page);
    await page.waitForTimeout(800);
    const state = await bookingAnchorInView(page);
    const expectedPrefix = path.startsWith('/bg') ? '/bg' : '';
    const pathOk = state.pathname === `${expectedPrefix}/stays/a-frame`;
    record(`${label} route`, pathOk && state.hash === '#booking', `${state.pathname}${state.hash}`);
    record(
      `${label} booking in view`,
      state.found && state.inView,
      `found=${state.found} inView=${state.inView} top=${state.top} scrollY=${state.scrollY}`
    );
  } catch (err) {
    record(label, false, err.message.split('\n')[0]);
  } finally {
    await page.close();
  }
}

// Desktop valley + offgrid EN/BG
for (const lang of ['en', 'bg']) {
  const prefix = lang === 'bg' ? '/bg' : '';
  await runAFrameCase({
    label: `valley/${lang}/1280`,
    path: `${prefix}/valley`,
    viewport: { width: 1280, height: 800 },
    source: 'valley'
  });
  await runAFrameCase({
    label: `offgrid/${lang}/1280`,
    path: `${prefix}/off-grid-stays-bulgaria`,
    viewport: { width: 1280, height: 800 },
    source: 'offgrid'
  });
}

// Mobile: off-grid has the selector; /valley hero list is desktop-only (Phase 5)
for (const lang of ['en', 'bg']) {
  const prefix = lang === 'bg' ? '/bg' : '';
  await runAFrameCase({
    label: `offgrid/${lang}/375`,
    path: `${prefix}/off-grid-stays-bulgaria`,
    viewport: { width: 375, height: 812 },
    source: 'offgrid'
  });
  // Direct hash on mobile (validates the A-frame page itself at 375)
  const page = await browser.newPage({
    viewport: { width: 375, height: 812 },
    reducedMotion: 'reduce'
  });
  try {
    await page.goto(`${base}${prefix}/stays/a-frame#booking`, {
      waitUntil: 'domcontentloaded',
      timeout: 60000
    });
    await waitForStayLoaded(page);
    await page.waitForTimeout(800);
    const state = await bookingAnchorInView(page);
    record(
      `direct/${lang}/375 booking in view`,
      state.hash === '#booking' && state.found && state.inView,
      `inView=${state.inView} top=${state.top} scrollY=${state.scrollY}`
    );
  } catch (err) {
    record(`direct/${lang}/375`, false, err.message.split('\n')[0]);
  } finally {
    await page.close();
  }
}

// Regression lux + stone from valley EN 1280
for (const [slug, index] of [
  ['lux-cabin', 1],
  ['stone-house', 2]
]) {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
    reducedMotion: 'reduce'
  });
  try {
    await page.goto(`${base}/valley`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector(
      '.paid-traffic-stay-selector--embedded:not([aria-hidden="true"]) button',
      { timeout: 45000 }
    );
    await page.waitForTimeout(1000);
    await page
      .locator('.paid-traffic-stay-selector--embedded:not([aria-hidden="true"]) button', {
        hasText: /Check availability/
      })
      .nth(index)
      .click();
    await page.waitForURL(new RegExp(`/stays/${slug}`), { timeout: 30000 });
    await waitForStayLoaded(page);
    await page.waitForTimeout(800);
    const state = await bookingAnchorInView(page);
    record(
      `regression ${slug}`,
      state.hash === '#booking' && state.found && state.inView,
      `hash=${state.hash} inView=${state.inView} top=${state.top}`
    );
  } catch (err) {
    record(`regression ${slug}`, false, err.message.split('\n')[0]);
  } finally {
    await page.close();
  }
}

await browser.close();
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
