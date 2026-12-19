# P1 B2 — Pre-Payment Duplicate-Stay Protection (COMPLETE)

**Status:** B2 COMPLETE — awaiting independent review. Not merged/deployed.

**Branch:** `fix/p1-b2-pre-payment-guard` (base = `290b38cf0b1570e19a5dbdb1cb0d9a52ba74d2bd`, current master with B1 deployed)

## Implemented

### Core cross-checkout concurrency claim (B2 baseline)

1. `server/models/CheckoutResourceAttempt.js` — additive `commercialStayKey` (nullable string) + partial unique live index `checkoutResourceAttempt_commercialStay_live_unique` on `{ commercialStayKey: 1 }` (`partialFilterExpression: { isLive: true, commercialStayKey: { $type: 'string', $gt: '' } }`). Two different checkoutIds for the same commercial stay can hold at most one live claim.
2. `server/services/checkout/commercialStayGuardService.js` — `deriveCommercialStayKey({ guestEmail, entityType, entityId, checkInDateOnly, checkOutDateOnly })` (normalized guest email + entity + Sofia date-only stay; returns null for incomplete inputs → skips the claim, e.g. OPS/manual/group/multi-unit quantity products).
3. `acquireCommercialStayLiveClaim` — atomic claim creation with defense-in-depth read-only conflict checks against blocking Bookings and in-progress CheckoutSessions.
4. `releaseCommercialStayLiveClaim` — idempotent release / `expireCommercialStayLiveClaims`.

### B2 completion (this commit)

1. **Blocking-booking/active-session conflict checks** — Wired into `acquireCommercialStayLiveClaim` as defense-in-depth after the unique index proves no concurrent claim. Restores the read-only checks from the B1 baseline.
2. **Orchestrator wiring** — `commercialStayKey` parameter added to `prepareCheckoutResourceBundle`. The orchestrator sets the key on the fence's CheckoutResourceAttempt document. `acquireAndAttachResourceLease` derives the key from session data and passes it through.
3. **Stripe failure release** — `handleGatedStripeCreateFailure` releases the commercial-stay claim on known rejection before releasing the lease. `handleGatedBindFailure` releases on definitive cancel. Ambiguous outcomes retain resources (function throws before release).
4. **Production index preflight** — `attempt_commercialStay_live_unique` spec entry added to `REQUIRED_INDEX_SPECS` in `checkoutResourceLeaseProductionIndexPreflight.cjs`.
5. **Runbook updated** — `docs/runbooks/checkout-resource-lease-production-indexes.md` includes the new index (23 total) and createIndex command.

## Test evidence

`server/scripts/checkoutPrepaymentGuard.p1b2.test.cjs` — **14/14**:
1. key derivation normalizes email case and is deterministic/discriminating.
2. live commercial-stay claim is exclusive across different checkoutIds (duplicate-key rejection).
3. same-session retries are idempotent.
4. expired attempts free the key.
5. different guests have different keys → both can claim concurrently.
6. blocking Booking with same commercialStayFingerprint prevents claim acquisition.
7. in-progress CheckoutSession with stayFingerprint prevents claim acquisition.
8. OPS/manual/group bypass (empty email, empty entity id, empty dates → skip).
9. voucher-only and zero-due flows skip the claim (no CI).
10. release is idempotent.
11. concurrent payment-service requests (racing checkouts → at most one live claim).
12. missing-index fail-closed (without unique index, two claims coexist; autoIndex=false protects production).
13. defense-in-depth conflict check (acquire + reject when blocking Booking exists; claim released on rejection).

Regression suites (B1 baseline, unchanged):
- `checkoutSessionRoutes` 13/13
- `giftVoucherBatch7BookingRedemption` 18/18
- `checkoutQuoteAuthority.p1b1` 13/13

## Null-fingerprint regression — RESOLVED

The null-`stayFingerprint` regression (gift-voucher/zero-due/full-voucher flows) is resolved by two changes:

1. `normalizeCheckoutSessionInput` now resolves `guestEmail` from the canonical identity (`input.guestEmail` **or** `input.guestInfo.email`).
2. The pre-payment guard is gated to **paid** checkouts only (`stripeAmountCents > 0`) — a duplicate charge is only possible when there is an amount to charge, so zero-due promo / full-voucher checkouts (no charge) are a server-validated exemption.

## Fixture-defect root cause (deeper than "slug")

The two "fixture" baseline failures are **not** caused by the missing `slug`. Adding a slug did not resolve them; the real error is `stripeAmountCents: NaN` from `buildPublicBookingQuote` (the quote total is NaN for a test cabin with no seasonal rate plan). This is a deeper quote-calculation issue owned by the baseline-defect-resolution workstream, not a B2 change.