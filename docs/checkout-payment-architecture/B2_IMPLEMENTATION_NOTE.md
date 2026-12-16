# P1 B2 — Pre-Payment Duplicate-Stay Protection (partial implementation)

**Status:** LOCAL IMPLEMENTATION (partial) — awaiting independent review. Not committed/merged/deployed. No refunds, no production mutations.

**Worktree:** `fix/p1-b2-pre-payment-guard` (base = accepted B1 commit `3bd1edab72d59add7307ed987c4418e48d99a6cd`).

## Implemented (core cross-checkout concurrency claim)

1. `server/models/CheckoutResourceAttempt.js` — additive `commercialStayKey` (nullable string) + partial unique live index `checkoutResourceAttempt_commercialStay_live_unique` on `{ commercialStayKey: 1 }` (`partialFilterExpression: { isLive: true, commercialStayKey: { $type: 'string', $gt: '' } }`). Two different checkoutIds for the same commercial stay can hold at most one live claim.
2. `server/services/checkout/commercialStayGuardService.js` — `deriveCommercialStayKey({ guestEmail, entityType, entityId, checkInDateOnly, checkOutDateOnly })` (normalized guest email + entity + Sofia date-only stay; returns null for incomplete inputs → skips the claim, e.g. OPS/manual/group/multi-unit quantity products).

## Test evidence

`server/scripts/checkoutPrepaymentGuard.p1b2.test.cjs` — **3/3**:
1. key derivation normalizes email case and is deterministic/discriminating.
2. live commercial-stay claim is exclusive across different checkoutIds (duplicate-key rejection).
3. releasing a claim frees the key for a new checkout.

No regression: `checkoutResourceAttemptFence.b8f2a1` 25/25.

## Remaining (full B2 scope, not yet implemented)

Per control §4: wiring `commercialStayKey` through `acquireAndAttachResourceLease`/`resourceAttemptOrchestrator` (gated path), inventory/hold integration for the last unit, and the production index/slug preflight. The read-only conflict check and the resource-lease path already exist in the B1 baseline.

## Null-fingerprint regression — RESOLVED

The null-`stayFingerprint` regression (gift-voucher/zero-due/full-voucher flows) is resolved by two changes:

1. `normalizeCheckoutSessionInput` now resolves `guestEmail` from the canonical identity (`input.guestEmail` **or** `input.guestInfo.email`).
2. The pre-payment guard is gated to **paid** checkouts only (`stripeAmountCents > 0`) — a duplicate charge is only possible when there is an amount to charge, so zero-due promo / full-voucher checkouts (no charge) are a server-validated exemption.

Regression-verified: `checkoutSessionRoutes` 13/13, `giftVoucherBatch7BookingRedemption` 18/18, `giftVoucherBookingRedemptionLifecycle` 21/21, `checkoutQuoteAuthority.p1b1` 13/13, `checkoutCanonicalPaymentIntent.service` 29/30 (unchanged pre-existing split-offer fail). `checkoutPrepaymentGuard.p1b2` 4/4.

## Fixture-defect root cause (deeper than "slug")

The two "fixture" baseline failures are **not** caused by the missing `slug`. Adding a slug did not resolve them; the real error is `stripeAmountCents: NaN` from `buildPublicBookingQuote` (the quote total is NaN for a test cabin with no seasonal rate plan). This is a deeper quote-calculation issue owned by the baseline-defect-resolution workstream, not a B2 change.
