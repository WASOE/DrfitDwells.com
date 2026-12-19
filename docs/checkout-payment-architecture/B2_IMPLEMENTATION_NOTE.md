# P1 B2 — Pre-Payment Duplicate-Stay Protection

**Status:** CORRECTED implementation — awaiting independent review. Not merged/deployed. No production mutations. `CHECKOUT_RESOURCE_LEASE_ENABLED` remains off.

**Branch:** `fix/p1-b2-pre-payment-guard` (base = current master `290b38cf0b1570e19a5dbdb1cb0d9a52ba74d2bd`).

## Implemented

1. **One indexed row owns the commercial key continuously.** `acquireCheckoutResourceAttemptFence` stores `commercialStayKey` on the authoritative `CheckoutResourceAttempt`. After the exact resource lease is attached, the same row transitions `open → leased` (still `isLive: true`). There is no release-then-reinsert handoff and no second document. The partial unique index `checkoutResourceAttempt_commercialStay_live_unique` (`{ commercialStayKey: 1 }`, `partialFilterExpression: { isLive: true, commercialStayKey: { $type: 'string', $gt: '' } }`) enforces cross-checkout exclusivity for the whole chargeable lifecycle, for both the ordinary and voucher-aware orchestrator paths.
2. **Interrupted retries preserve the exact owner.** Because the row is never released before attachment, a crash or lost response leaves it live; a retry proves `checkoutId + attemptId + generation + quoteSnapshotHash + validUntil` against the durable lease and promotes the same row.
3. **Canonical conflict check.** `assertNoCommercialStayConflict` uses `commercialStayFingerprint` from `buildStayFingerprint` against blocking Bookings and non-superseded CheckoutSessions that carry a canonical PI (covers B1 `pi_active` records).
4. **Ownership verified before every PI create or reuse.** `verifyActiveResourceLeaseForPayment` proves active status, exact generation/attempt/hash, a ≥60s remaining floor, matching accommodation hold, facility holds and sealed voucher, and the exact indexed commercial row.
5. **Unknown Stripe status / failed cancellation are unresolved.** `PAYMENT_INTENT_OUTCOME_AMBIGUOUS` retains the lease, inventory and claim and never creates a replacement PI. A `createKey` persisted before the Stripe call turns a lost response into durable `needs_review`. `supersedeCanonicalPaymentIntent` retains canonical identity unless cancellation is proven.
6. **Protected resources are not reclaimable by wall clock.** Night-claim takeover, hold expiry, facility expiry and voucher expiry defer to `protectedLeaseOwnsResource`, so only exact lease reconciliation releases, and only after re-verifying the PI is canceled.
7. **Zero-due / voucher-only finalization.** The same claim and inventory are acquired and validated, then converted through the existing lease-aware `finalizePaidCheckout` (`zero_due` / `full_voucher`); the sealed V1 redemption is confirmed via `confirmVoucherRedemptionV1`.
8. **Runtime index verification / fail closed.** Both the checkoutId live unique index and the exact commercial live unique index are verified at runtime; `RESOURCE_ATTEMPT_INDEX_MISSING` (503) otherwise. `autoIndex` is false.
9. **Index preflight / runbook.** One `checkoutResourceAttempt_commercialStay_live_unique` entry; total inventory 23.

## Test evidence

`server/scripts/checkoutPrepaymentGuard.p1b2.test.cjs` — **21/21** (real MongoDB, authoritative fence, durable lease, real night-claim/facility/voucher allocation, instrumented Stripe). Combined regression **128/128**: `checkoutCanonicalPaymentIntent.service` 30, `checkoutResourceLeaseProductionIndexPreflight`, `checkoutSessionRoutes` 13, `checkoutQuoteAuthority.p1b1` 13, `giftVoucherBatch7BookingRedemption` 18. The lease/finalization/fence/hold suites show **zero new failures** versus the previous head (49 previously failing fixtures now pass); the 2 remaining b8f4 failures and the residual b8f3 failures reproduce identically on the previous head (pre-existing fixture clock defects).

## Remaining (separate authorization)

- Production index creation (23 of 23) and `CHECKOUT_RESOURCE_LEASE_ENABLED` enablement.
- Cabin slug remediation; expiry-worker authorization.
