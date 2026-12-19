# P1 B2 — Pre-Payment Duplicate-Stay Protection

**Status:** CORRECTED implementation — awaiting independent review. Not merged/deployed. No production mutations. `CHECKOUT_RESOURCE_LEASE_ENABLED` remains off.

**Branch:** `fix/p1-b2-pre-payment-guard` (base = current master `290b38cf0b1570e19a5dbdb1cb0d9a52ba74d2bd`).

## Implemented

1. **Authoritative fence carries `commercialStayKey`.** `acquireCheckoutResourceAttemptFence` stores the key on the `CheckoutResourceAttempt` fence. The partial unique index `checkoutResourceAttempt_commercialStay_live_unique` (`{ commercialStayKey: 1 }`, `partialFilterExpression: { isLive: true, commercialStayKey: { $type: 'string', $gt: '' } }`) actively enforces cross-checkout exclusivity. No competing live attempt is created.
2. **Protection survives the preparation fence release.** After the fence is released, the orchestrator creates a durable commercial-stay claim with a namespaced `checkoutId` (`commercial:<checkoutId>`) so it stays independent of the `{ checkoutId: 1 }` fence index while continuing to enforce cross-checkout exclusivity through the whole chargeable PI lifecycle.
3. **Canonical conflict check.** `acquireCommercialStayLiveClaim` uses `commercialStayFingerprint` from `buildStayFingerprint` for the read-only Booking / CheckoutSession conflict check, so it matches genuine B1 records.
4. **Release only on verified unpaid / cancellation.** `supersedeCanonicalPaymentIntent` retains the claim while the PI is chargeable and releases only on verified cancellation / definitive unpaid outcome.
5. **Runtime index verification / fail closed.** The fence fails closed with `RESOURCE_ATTEMPT_INDEX_MISSING` when the authoritative index is absent; `autoIndex` is false.
6. **Index preflight / runbook.** One `checkoutResourceAttempt_commercialStay_live_unique` entry; total inventory 23.

## Test evidence

`server/scripts/checkoutPrepaymentGuard.p1b2.test.cjs` — **12/12** (real MongoDB, authoritative fence, durable claim, instrumented Stripe). Regression unchanged: `checkoutSessionRoutes` 13/13, `checkoutQuoteAuthority.p1b1` 13/13, `giftVoucherBatch7BookingRedemption` 18/18.

## Remaining (separate authorization)

- Last-unit inventory protection is serialized by the gated resource-lease path (gate off).
- Production index creation (23 of 23) and `CHECKOUT_RESOURCE_LEASE_ENABLED` enablement.
- Cabin slug remediation and expiry-worker authorization.
