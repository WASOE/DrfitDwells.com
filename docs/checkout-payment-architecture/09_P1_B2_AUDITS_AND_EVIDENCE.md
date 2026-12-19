# P1 B2 — Pre-Payment Duplicate-Stay Guard
**Status:** CORRECTED — awaiting independent review. No merge/deploy. `CHECKOUT_RESOURCE_LEASE_ENABLED` remains off.

**Branch:** `fix/p1-b2-pre-payment-guard`
**Base:** `290b38cf0b1570e19a5dbdb1cb0d9a52ba74d2bd` (current master, B1 deployed)
**Payment contract:** `checkout-payment-v2-recovery-2` (unchanged from B1)

## 1. Core mechanism

### 1.1 Commercial-stay coordination key (`deriveCommercialStayKey`)

`server/services/checkout/commercialStayGuardService.js` — Normalizes guest email + entity type/id + Sofia date-only stay into a deterministic key `commercial|{type}|{id}|{email}|{checkIn}|{checkOut}`. Returns `null` for incomplete inputs (OPS/manual/group, multi-unit quantity products).

### 1.2 Authoritative fence carries the key

`checkoutResourceAttemptFenceService.acquireCheckoutResourceAttemptFence` accepts `commercialStayKey` and stores it on the authoritative `CheckoutResourceAttempt` fence document. The partial unique index `checkoutResourceAttempt_commercialStay_live_unique` on `{ commercialStayKey: 1 }` (`partialFilterExpression: { isLive: true, commercialStayKey: { $type: 'string', $gt: '' } }`) **actively enforces cross-checkout exclusivity**: a concurrent checkout for the same guest/stay/entity (different checkoutId, same key) is rejected at create with E11000 and surfaced as `DUPLICATE_STAY_CONFLICT`. The same-checkout fence remains the `{ checkoutId: 1 }` live unique index; the two indexes coexist on one document — no competing live attempt is created.

### 1.3 Protection survives the preparation fence release

The preparation fence is released after a successful bundle prepare. So that cross-checkout protection is not lost, the orchestrator then creates a **durable commercial-stay claim** (`acquireCommercialStayLiveClaim`) on the same model with a namespaced `checkoutId` (`commercial:<checkoutId>`). The namespace keeps it independent of the fence's `{ checkoutId: 1 }` index while the `commercialStayKey` index keeps enforcing cross-checkout exclusivity for the entire chargeable PaymentIntent lifecycle.

### 1.4 Booking / active-session conflict check uses the canonical fingerprint

`acquireCommercialStayLiveClaim` accepts `commercialStayFingerprint` (from `buildStayFingerprint`) and, after the unique index proves no concurrent claim, runs a read-only check against blocking Bookings (`pending|confirmed|in_house`, non-archived) and in-progress/finalized CheckoutSessions using that canonical fingerprint. This matches genuine B1 records. A conflict releases the just-created claim and throws `DUPLICATE_STAY_CONFLICT` / `FINALIZE_IN_PROGRESS`.

### 1.5 Runtime index verification and fail-closed

`acquireCheckoutResourceAttemptFence` verifies the authoritative live index at runtime via `assertCheckoutResourceAttemptAuthoritativeIndex` and fails closed with `RESOURCE_ATTEMPT_INDEX_MISSING` when it is absent. `autoIndex` is false on the model; indexes are never auto-created. The preflight lists exactly one `checkoutResourceAttempt_commercialStay_live_unique` entry.

### 1.6 Release only after verified unpaid / cancellation

`supersedeCanonicalPaymentIntent` releases the durable claim only when the PaymentIntent is definitively unpaid (verified cancellation, `canceled`, `requires_payment_method`, or an unretrievable PI with no known chargeable state). A `processing`/`requires_*`/succeeded outcome retains the claim. The zero-due / voucher-only path (`clearCanonicalForNoPayment`) releases because no chargeable PI exists.

### 1.7 Guest identity

`checkoutSessionService.normalizeCheckoutSessionInput` resolves `guestEmail` from the canonical identity (`guestEmail` OR `guestInfo.email`).

## 2. Test evidence

`server/scripts/checkoutPrepaymentGuard.p1b2.test.cjs` — **12/12**, real MongoDB constraints (MongoMemoryServer), the authoritative fence, the durable claim, and instrumented Stripe:

1. Guest identity resolves from `guestInfo.email` fallback.
2. `deriveCommercialStayKey` normalizes and is deterministic.
3. Same guest / same stay / different checkouts: the fence admits exactly one; the second is refused before any PI.
4. Different guests for the last unit carry independent keys and both fences succeed; a repeat for one guest is refused.
5. Same-checkout retries reuse the existing durable claim (idempotent).
6. The durable claim survives the preparation fence release; a concurrent different checkout is still refused.
7. A genuine existing Booking with the canonical `stayFingerprint` blocks the claim; the refused claim is released.
8. Voucher-only / zero-due acquire no claim.
9. Expired claims free the key.
10. Release is idempotent.
11. Ambiguous Stripe outcome (`processing`) retains the durable claim; verified cancellation frees it.
12. Missing authoritative index fails closed (`RESOURCE_ATTEMPT_INDEX_MISSING`).

Regression (unchanged): `checkoutSessionRoutes` 13/13, `checkoutQuoteAuthority.p1b1` 13/13, `giftVoucherBatch7BookingRedemption` 18/18 — 44/44 combined.

**Test-count reconciliation.** Earlier B2 reports mixed helper-only assertions and a suite total that included `checkoutCanonicalPaymentIntent.service.test.cjs` (29/30, a pre-existing `NaN totalPrice` fixture defect). Those are not payment-service concurrency proofs. The corrected suite exercises the real services; the reported figures above are the actual observed results.

## 3. Remaining scope (separate authorization)

Per control §4, with `CHECKOUT_RESOURCE_LEASE_ENABLED` off:

1. **Last-unit inventory protection** — Two different guests carry different keys; concurrent allocation for the last unit is serialized by the gated resource-lease path (`checkoutResourceLeaseService` / accommodation hold / night claims). Enabling the gate is a separate step.
2. **Production index preflight / creation** — The `commercialStayKey` index must be created on production (23 of 23 inventory) before the gate is enabled. No production index was created or dropped.
3. **Cabin slug remediation** and **expiry-worker authorization** remain separate prerequisites.

## 4. Index migration prerequisites

- Name: `checkoutResourceAttempt_commercialStay_live_unique`
- Keys: `{ commercialStayKey: 1 }`
- Options: `{ unique: true, partialFilterExpression: { isLive: true, commercialStayKey: { $type: 'string', $gt: '' } } }`
- Preflight: `checkoutResourceLeaseProductionIndexPreflight.cjs` (one entry, 23 total).
- Preflight duplicate probe on `{ commercialStayKey }` where `{ isLive: true }`.
- Rollback: preserve the index (additive only).

## 5. Files

- `server/services/checkout/commercialStayGuardService.js`
- `server/services/checkout/checkoutResourceAttemptFenceService.js`
- `server/services/checkout/resourceAttemptOrchestrator.js`
- `server/services/checkout/checkoutCanonicalPaymentIntentService.js`
- `server/services/checkout/checkoutSessionService.js`
- `server/models/CheckoutResourceAttempt.js`
- `server/scripts/checkoutPrepaymentGuard.p1b2.test.cjs`
- `server/scripts/checkoutResourceLeaseProductionIndexPreflight.cjs`
- `docs/runbooks/checkout-resource-lease-production-indexes.md`
