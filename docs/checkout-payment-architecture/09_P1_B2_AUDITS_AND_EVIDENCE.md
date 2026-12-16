# P1 B2 — Pre-Payment Duplicate-Stay Guard
**Status:** READY FOR REVIEW. Implementation complete at core guard level. `CHECKOUT_RESOURCE_LEASE_ENABLED` remains off. No merge or deployment without independent acceptance.

**Branch:** `fix/p1-b2-pre-payment-guard`  
**Base:** `290b38cf0b1570e19a5dbdb1cb0d9a52ba74d2bd` (current master, B1 deployed)  
**Payment contract:** `checkout-payment-v2-recovery-2` (unchanged from B1)

## 1. Core Mechanism

Pre-payment duplicate-stay protection: blocks a duplicate paid stay before any PaymentIntent is created, so a duplicate charge is never captured (the Daniela root cause). Gated to paid checkouts only; zero-due promo / full-voucher are server-validated exemptions (no charge to duplicate).

### 1.1 Commercial-stay coordination key (`deriveCommercialStayKey`)

`server/services/checkout/commercialStayGuardService.js` — Normalizes `guest email + entity type/id + Sofia date-only stay` into a deterministic string. Returns `null` for incomplete inputs (skips claim for OPS/manual/group, multi-unit quantity products).

Format: `commercial|{type}|{id}|{email}|{checkIn}|{checkOut}`

### 1.2 Read-only conflict check (`assertNoCommercialStayConflict`)

Queries `Booking` (status `pending|confirmed|in_house`, non-archived) and `CheckoutSession` (finalizeStatus `in_progress|finalized`) for matching `commercialStayFingerprint` / `stayFingerprint`. Throws `DUPLICATE_STAY_CONFLICT` or `FINALIZE_IN_PROGRESS` with conflict details. Supports multi-unit paid-orphan recovery bypass (S0).

### 1.3 Atomic claim index (`commercialStayKey` on `CheckoutResourceAttempt`)

Partial unique live index `checkoutResourceAttempt_commercialStay_live_unique` on `{ commercialStayKey: 1 }` with `partialFilterExpression: { isLive: true, commercialStayKey: { $type: 'string', $gt: '' } }`. Two different checkoutIds for the same commercial stay can hold at most one live claim. Releasing a claim (`status: 'released'`) frees the key for a new checkout via `isLive: false`.

### 1.4 PaymentIntent service integration

`checkoutCanonicalPaymentIntentService.js` (lines 903–916): invokes `assertNoCommercialStayConflict` after session is established but before any PI create/reuse, gated to `stripeAmountCents > 0`.

### 1.5 Guest identity resolution

`checkoutSessionService.normalizeCheckoutSessionInput`: resolves `guestEmail` from canonical identity (`input.guestEmail` OR `input.guestInfo.email`), fixing null-fingerprint for gift-voucher/zero-due/full-voucher flows.

## 2. Test Evidence

| Suite | Pass | Fail | Notes |
|---|---|---|---|
| `checkoutPrepaymentGuard.p1b2` | 4/4 | 0 | Identity fallback, key determinism, cross-checkout exclusivity, release-frees-key |
| `checkoutSessionRoutes` | 13/13 | 0 | No regression |
| `giftVoucherBatch7BookingRedemption` | 18/18 | 0 | No regression |
| `giftVoucherBookingRedemptionLifecycle` | 21/21 | 0 | No regression |
| `checkoutQuoteAuthority.p1b1` | 13/13 | 0 | No regression |
| `checkoutCanonicalPaymentIntent.service` | 29/30 | 1 | Pre-existing split-offer fixture (`NaN totalPrice` from `buildPublicBookingQuote` for test cabin with no seasonal rate plan) |

## 3. Remaining Scope (controlled gate, not implemented here)

Per control file §4, the following require `CHECKOUT_RESOURCE_LEASE_ENABLED=1` which remains off:

1. **Resource-lease orchestrator wiring** — `commercialStayKey` through `acquireAndAttachResourceLease`/`resourceAttemptOrchestrator` (gated path).
2. **Inventory/hold integration** — Last-unit inventory protection for concurrent different-guest checkouts.
3. **Production index preflight** — Creating the commercialStay live unique index on production (separate authorization).

These are additive and non-breaking: the guard works at the read-only conflict level without the gate.

## 4. Related Changes

- `server/scripts/checkoutPrepaymentGuard.p1b2.test.cjs` — 4 tests (new)
- `server/services/checkout/commercialStayGuardService.js` — guard service (new)
- `server/services/checkout/checkoutCanonicalPaymentIntentService.js` — guard invoked (modified)
- `server/services/checkout/checkoutSessionService.js` — guest identity resolution (modified)
- `server/models/CheckoutResourceAttempt.js` — commercialStayKey field + index (modified)

## 5. Non-blocking observations

- The pre-existing `checkoutCanonicalPaymentIntent.service.test.cjs` failure (1/30) is a fixture defect (`NaN totalPrice` from `buildPublicBookingQuote` for a test cabin with no seasonal rate plan), not a B2 regression. Owned by baseline-defect resolution.
- `CHECKOUT_RESOURCE_LEASE_ENABLED` remains `0` in production. No production indexes were created or dropped.

## 6. Files

- `server/services/checkout/commercialStayGuardService.js`
- `server/services/checkout/checkoutSessionErrors.js` (error codes)
- `server/models/CheckoutResourceAttempt.js` (model + index)
- `server/services/checkout/checkoutCanonicalPaymentIntentService.js` (guard invocation)
- `server/services/checkout/checkoutSessionService.js` (guestEmail resolution)
- `server/scripts/checkoutPrepaymentGuard.p1b2.test.cjs` (4 tests)
- `docs/checkout-payment-architecture/09_P1_B2_AUDITS_AND_EVIDENCE.md` (this file)
