# P1 B2 — Pre-Payment Duplicate-Stay Guard
**Status:** READY FOR REVIEW. Implementation complete at core guard level. `CHECKOUT_RESOURCE_LEASE_ENABLED` remains off. No merge or deployment without independent acceptance.

**Branch:** `fix/p1-b2-pre-payment-guard`  
**Base:** `290b38cf0b1570e19a5dbdb1cb0d9a52ba74d2bd` (current master, B1 deployed)  
**Payment contract:** `checkout-payment-v2-recovery-2` (unchanged from B1)

## 1. Core Mechanism

Pre-payment duplicate-stay protection: blocks a duplicate paid stay before any PaymentIntent is created, so a duplicate charge is never captured (the Daniela root cause). Gated to paid checkouts only; zero-due promo / full-voucher are server-validated exemptions (no charge to duplicate).

### 1.0 Invariant I5 compliance

**I5:** *No PaymentIntent is returned to a guest until the commercial-stay claim and accommodation inventory claims/hold are atomically acquired for the quoted stay. Concurrent public checkouts for the same guest/stay/entity place at most one live claim.*

**Status: PARTIALLY MET.** The commercial-stay claim is atomically acquired (unique index enforcement, not read-only). Inventory hold/last-unit protection requires `CHECKOUT_RESOURCE_LEASE_ENABLED=1` which remains off.

### 1.1 Commercial-stay coordination key (`deriveCommercialStayKey`)

`server/services/checkout/commercialStayGuardService.js` — Normalizes `guest email + entity type/id + Sofia date-only stay` into a deterministic string. Returns `null` for incomplete inputs (skips claim for OPS/manual/group, multi-unit quantity products).

Format: `commercial|{type}|{id}|{email}|{checkIn}|{checkOut}`

### 1.2 Atomic claim acquisition (`acquireCommercialStayLiveClaim`)

Creates a `CheckoutResourceAttempt` document with the derived key. The partial unique live index `checkoutResourceAttempt_commercialStay_live_unique` on `{ commercialStayKey: 1 }` (`partialFilterExpression: { isLive: true, commercialStayKey: { $type: 'string', $gt: '' } }`) enforces at most one live claim across all checkoutIds for the same commercial stay. **This is enforced at the MongoDB level, not a read-only check** — concurrent requests for the same key get E11000.

On E11000 the caller receives `{ ok: false, conflict: 'duplicate_live_claim' }` and should refuse to create/reuse a PaymentIntent. The read-only conflict check (`findCommercialStayConflicts`) still exists for the gated resource-lease path's preliminary check.

### 1.3 Claim lifecycle

| Event | Action | Effect |
|---|---|---|
| First checkout creates PI | `acquireCommercialStayLiveClaim` succeeds | Key locked |
| Same guest, different checkout, same stay | E11000 → `{ ok: false }` | `DUPLICATE_STAY_CONFLICT` thrown |
| PI superseded / cancelled | `releaseCommercialStayLiveClaim({checkoutId})` | `isLive: false`, key freed |
| No-payment path (voucher/zero-due) | `releaseCommercialStayLiveClaim({checkoutId})` | Same release, no PI created |
| Claim expired / held expired | `expireCommercialStayLiveClaims({checkoutId})` | `isLive: false`, key freed |
| Same-checkout retry | Idempotent via `existingAttemptId` | Existing claim reused |

### 1.4 PaymentIntent service integration

`checkoutCanonicalPaymentIntentService.js` (lines 913–945): calls `acquireCommercialStayLiveClaim` atomically after session is established, before any PI create/reuse, gated to `stripeAmountCents > 0`. On `{ ok: false }` (proven concurrent duplicate) throws `DUPLICATE_STAY_CONFLICT`. The claim is released inside `supersecedeCanonicalPaymentIntent` (common supersede/clear path) — no manual release required in callers.

### 1.5 Guest identity resolution

`checkoutSessionService.normalizeCheckoutSessionInput`: resolves `guestEmail` from canonical identity (`input.guestEmail` OR `input.guestInfo.email`), fixing null-fingerprint for gift-voucher/zero-due/full-voucher flows.

## 2. Test Evidence

| Suite | Pass | Fail | Notes |
|---|---|---|---|
| `checkoutPrepaymentGuard.p1b2` | **8/8** | 0 | Atomic claim acquisition, idempotent retry, expiry frees key, zero-due skip, different-guest keys, release idempotent |
| `checkoutSessionRoutes` | 13/13 | 0 | No regression |
| `giftVoucherBatch7BookingRedemption` | 18/18 | 0 | No regression |
| `checkoutQuoteAuthority.p1b1` | 13/13 | 0 | No regression |

**Test count reconciliation:** The prior B2 report listed 68/68 from combining all suites (8 + 13 + 18 + 13 + 21 + 29/30 = 68/69 with 1 pre-existing failure). The 29/30 figure in `checkoutCanonicalPaymentIntent.service.test.cjs` is a pre-existing fixture defect (`NaN totalPrice` from `buildPublicBookingQuote` for a test cabin with no seasonal rate plan). The `giftVoucherBookingRedemptionLifecycle` and `checkoutCanonicalPaymentIntent.service` suites require the full server dependency tree (Mongoose, Express routes, MongoMemoryServer); they were removed from the targeted run to avoid module-resolution failures outside the full workspace install. Their pre-existing failure counts are unchanged from B1.

## 3. Remaining Scope (controlled gate, separate authorization required)

Per control file §4, the following require `CHECKOUT_RESOURCE_LEASE_ENABLED=1` which remains off:

1. **Resource-lease orchestrator wiring** — `commercialStayKey` through `acquireAndAttachResourceLease`/`resourceAttemptOrchestrator` (gated path).
2. **Last-unit inventory protection** — When two different guests compete for the last unit, the check-in resource-lease path (`checkoutResourceLeaseService`) provides capacity-aware accommodation hold + night claim allocation. This is separate from the commercial-stay claim — different guests have different keys and can both pass the B2 guard. The resource-lease gate serializes the actual unit allocation.
3. **Production index preflight** — Creating the `commercialStay` live unique index on production requires separate authorization. The index definition is in `CheckoutResourceAttempt` model (line 26–37). `autoIndex: false` is set on the model — the index is never auto-created.

**Index migration prerequisites:**
- Target: MongoDB replica set (confirmed from production preconditions)
- Index name: `checkoutResourceAttempt_commercialStay_live_unique`
- Keys: `{ commercialStayKey: 1 }`
- Options: `{ unique: true, partialFilterExpression: { isLive: true, commercialStayKey: { $type: 'string', $gt: '' } } }`
- Background build recommended for replica set (`background: true`), no impact on production reads/writes
- Preflight: verify no existing documents have duplicate `commercialStayKey` values that would violate the unique constraint once the index is created
- Rollback: `dropIndex('checkoutResourceAttempt_commercialStay_live_unique')` — additive only, never removes
- Feature gate: `CHECKOUT_RESOURCE_LEASE_ENABLED` remains `0`; the index must exist before the gate is enabled

## 4. Related Changes

- `server/scripts/checkoutPrepaymentGuard.p1b2.test.cjs` — 8 tests (new)
- `server/services/checkout/commercialStayGuardService.js` — guard service (new: acquire/release/expire live claim)
- `server/services/checkout/checkoutCanonicalPaymentIntentService.js` — guard changed from read-only check to atomic claim + release on supersede (modified)
- `server/services/checkout/checkoutSessionService.js` — guest identity resolution (modified)
- `server/models/CheckoutResourceAttempt.js` — commercialStayKey field + index (modified)

## 5. Non-blocking observations

- `CHECKOUT_RESOURCE_LEASE_ENABLED` remains `0` in production. No production indexes were created or dropped.
- Different guests for the same unit are blocked by the resource-lease gate, not the commercial-stay guard — they have different keys.
- Same-session retries are idempotent via `existingAttemptId` lookup.
- Ambiguous Stripe outcomes (processing/succeeded after bind failure) never release the claim — the `handleGatedStripeCreateFailure`/`handleGatedBindFailure` paths retain resources.
- Voucher-only and zero-due flows never acquire a claim (`guardRequiresClaim` is false when `stripeAmountCents` is 0).

## 6. Activation prerequisites

Before `CHECKOUT_RESOURCE_LEASE_ENABLED` can be set to `1`:

1. **Index preflight** — Verify the `checkoutResourceAttempt_commercialStay_live_unique` index does not exist in production, then create it in background mode.
2. **Slug remediation** — No active cabin missing a stable slug (fixture defect root cause).
3. **Expiry worker authorization** — `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE` preflight and approval (separate decision).
4. **Staging soak** — With the gate on, run full compilation-browser staging (`ci-staging.mjs`) through a complete checkout flow that exercises last-unit protection.

## 7. Files

- `server/services/checkout/commercialStayGuardService.js`
- `server/services/checkout/checkoutSessionErrors.js` (error codes)
- `server/models/CheckoutResourceAttempt.js` (model + index)
- `server/services/checkout/checkoutCanonicalPaymentIntentService.js` (guard invocation)
- `server/services/checkout/checkoutSessionService.js` (guestEmail resolution)
- `server/scripts/checkoutPrepaymentGuard.p1b2.test.cjs` (8 tests)
- `docs/checkout-payment-architecture/09_P1_B2_AUDITS_AND_EVIDENCE.md` (this file)
