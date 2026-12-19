import { chromium } from '@playwright/test';

const baseUrl = process.env.BASE_URL || 'http://127.0.0.1:5173/retreats/the-valley';

async function pickStayRange(page) {
  await page.waitForSelector('.booking-modal-daypicker', { timeout: 30000 });
  await page.waitForFunction(
    () => !document.querySelector('[aria-busy="true"].booking-modal-daypicker'),
    null,
    { timeout: 30000 }
  ).catch(() => {});

  const enabledDays = page.locator('.booking-modal-daypicker button.rdp-day_button:not([disabled])');
  await enabledDays.first().waitFor({ state: 'visible', timeout: 30000 });
  const count = await enabledDays.count();
  if (count < 3) throw new Error(`Need at least 3 enabled days, found ${count}`);

  await enabledDays.nth(0).click();
  await page.waitForTimeout(400);
  await enabledDays.nth(2).click();
  await page.waitForTimeout(1500);
}

async function assertQuoteAndStripe(page, label) {
  const continueBtn = page.locator('[data-booking-primary-cta="true"]').first();
  await continueBtn.waitFor({ state: 'visible', timeout: 30000 });
  const priceText = await page.locator('.booking-modal-daypicker').locator('xpath=ancestor::div[contains(@class,"rounded-2xl")]').locator('text=/€|EUR|\\d/').first().textContent({ timeout: 15000 }).catch(() => null);
  console.log(`[${label}] price area:`, priceText?.trim() || '(see continue button)');

  await continueBtn.click();
  await page.waitForTimeout(2000);

  const stripeFrame = page.frameLocator('iframe[name^="__privateStripeFrame"], iframe[src*="stripe.com"]').first();
  await stripeFrame.locator('input, [class*="Card"], [data-testid]').first().waitFor({ timeout: 30000 });
  console.log(`[${label}] Stripe element rendered`);
}

const browser = await chromium.launch();
const context = await browser.newContext({ reducedMotion: 'reduce' });
const page = await context.newPage();

// Desktop hero card flow
await page.setViewportSize({ width: 1280, height: 900 });
await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('section.retreat-hero', { timeout: 30000 });
await page.waitForTimeout(3000);
await pickStayRange(page);
await assertQuoteAndStripe(page, 'desktop');

// Mobile sheet flow
const mobileContext = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 375, height: 812 } });
const mobile = await mobileContext.newPage();
await mobile.goto(baseUrl, { waitUntil: 'domcontentloaded' });
await mobile.waitForSelector('section.retreat-hero', { timeout: 30000 });
await mobile.waitForTimeout(2000);
await mobile.getByRole('button', { name: /check availability/i }).first().click();
await mobile.waitForSelector('.retreat-booking-sheet-panel', { timeout: 15000 });
await pickStayRange(mobile);
await assertQuoteAndStripe(mobile, 'mobile');

await browser.close();
console.log('CLICKTHROUGH_OK');
