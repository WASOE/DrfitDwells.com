# P1 B2 — Pre-Payment Duplicate-Stay Guard
**Status:** ACCEPTED and FROZEN at implementation SHA `920fde80df6f2089c95abca67c6eac0a195ad50a`; **merged** into master as `0b8c1b1278a70181476f534dfa27122a2e0ae7f8` (PR #107). Not deployed, not activated. `CHECKOUT_RESOURCE_LEASE_ENABLED` remains off. Activation is a separate authorization (§0).

**Branch:** `fix/p1-b2-pre-payment-guard`
**Implementation base:** `290b38cf0b1570e19a5dbdb1cb0d9a52ba74d2bd` (B1 deployed); verified master after documentation merges: `d76af8ff69c109b02ffc6b7428b36a7882391fbb`.
**Payment contract:** `checkout-payment-v2-recovery-2` (unchanged from B1)

## 0. Independent acceptance record (2026-12-20)

**Accepted implementation SHA:** `920fde80df6f2089c95abca67c6eac0a195ad50a` — frozen. The implementation tree at this SHA is the accepted B2 candidate; no code change is permitted under this acceptance. Commits after this SHA are evidence/preflight documentation only.

**Acceptance basis (all verified at the exact SHA):**

| Item | Evidence |
|---|---|
| CI | 5/5 checks success at `920fde80`: Release safety `50534178833`, Release safety arrival guard `50534178885`, plus Apache/browser/payment contract, Historical rollback build, AlmaLinux frontend migration |
| Defect closure | All five prior review defects closed and evidenced: (1) atomic fence→lease ownership on one indexed row, no handoff gap; (2) ownership verified before every PI create/reuse; (3) unknown status / failed cancellation retained, no replacement PI; (4) actual `commercialStayKey` index verified at runtime, fail closed; (5) real service-level concurrency tests |
| Focused suite | `checkoutPrepaymentGuard.p1b2` 21/21 (real MongoDB, real inventory, facility holds, voucher ledger, instrumented Stripe) |
| Regression | 128/128 (`checkoutCanonicalPaymentIntent.service` 30, index preflight, `checkoutSessionRoutes` 13, `checkoutQuoteAuthority.p1b1` 13, `giftVoucherBatch7BookingRedemption` 18) |
| Lease/finalization/fence/hold | Zero new failures versus the previous head; 49 previously failing fixtures now pass |

**Decision:** ACCEPTED and MERGED — PR #107 merged at head `2a2db90f5339c04ea53439f046c9554fb654bef9` into master `0b8c1b1278a70181476f534dfa27122a2e0ae7f8` under explicit owner authorization, with the release artifact packaged and hash-verified (not deployed). Activation remains separately authorized; see `10_P1_B2_PRODUCTION_PREFLIGHT.md`. This record does not authorize deployment, index creation, or flag changes.

**Production preflight:** read-only, completed 2026-12-20 — see `10_P1_B2_PRODUCTION_PREFLIGHT.md`. Result: 22/23 indexes MATCH, the one B2 commercial index ABSENT-eligible, zero duplicate blockers, cabin slugs remediated for all active cabins. Fresh exact-ID evidence confirms **149 no-lease B1 + 14 stale-lease chargeable PIs (163)**; the no-lease cohort also includes two captured exclusions and one canceled PI. The €120 captured PI already has a confirmed Booking/paid Payment; the €150 duplicate is fully refunded. Three no-PI stale leases and three paid leases require explicit treatment/preservation.

**Transition decision remains blocked, not an implementation rejection:** the single final request is `11_P1_B2_CUTOVER_REHEARSAL_AND_AUTHORIZATION.md` §7 (isolation proof 70/70; 45 min containment / 140 s API gap ceilings; exact recovery matrix). It replaces expiry waiting and the incomplete 14-PI cleanup request. `10_P1_B2_PRODUCTION_PREFLIGHT.md` §§3–6 remain the detailed procedure of record. It includes all 163, bounded new-B1-PI delta handling, all resource writers and lease-aware rollback. Frozen code has no continuously available migration/adoption barrier; no production action is authorized unless the owner explicitly approves the scope and availability exception and the rehearsed barrier/drain/rollback is mapped and proven for the real production topology. Session expiry and a 409 do not revoke issued client secrets. No implementation change accompanies these procedure corrections.

## 1. Core mechanism

### 1.1 Commercial-stay coordination key (`deriveCommercialStayKey`)
`server/services/checkout/commercialStayGuardService.js` — Normalizes guest email + entity type/id + Sofia date-only stay into `commercial|{type}|{id}|{email}|{checkIn}|{checkOut}`. Returns `null` for incomplete inputs (OPS/manual/group, multi-unit quantity products).

### 1.2 One indexed row owns the key from preparation through lease attach
The authoritative `CheckoutResourceAttempt` preparation fence stores `commercialStayKey`. After the exact resource lease is attached (still inside `beforeFenceRelease`), the **same row** transitions `open → leased` and stays `isLive: true`. There is no release-then-reinsert handoff and no second document, so the partial unique index `checkoutResourceAttempt_commercialStay_live_unique` (`{ commercialStayKey: 1 }`, `unique: true`, `partialFilterExpression: { isLive: true, commercialStayKey: { $type: 'string', $gt: '' } }`) enforces cross-checkout exclusivity continuously. A concurrent checkout for the same guest/stay/entity (different checkoutId, same key) is rejected at create with E11000 → `DUPLICATE_STAY_CONFLICT` (409). The `{ checkoutId: 1 }` live unique index and the commercial index coexist on the same document.

### 1.3 Interrupted retries preserve the exact owner
Because the indexed row is never released before attachment, a crash or lost response after `attachResourceLeaseFromBundle` leaves the original attempt live. A retry re-reads it, proves `checkoutId + attemptId + generation + quoteSnapshotHash + validUntil` match the durable `resourceLease`, and promotes the same row — no second attempt, no duplicate hold, no duplicate PI, for both the ordinary and voucher-aware orchestrator paths.

### 1.4 Conflict check uses the canonical fingerprint
`assertNoCommercialStayConflict` uses `commercialStayFingerprint` from `buildStayFingerprint` (genuine B1 records). It tests blocking Bookings (`pending|confirmed|in_house`, non-archived) and CheckoutSessions that are either `finalizeStatus in_progress|finalized` **or** carry a canonical PaymentIntent while not `superseded` (covers B1 `pi_active` records).

### 1.5 Runtime index verification and fail-closed
The fence verifies **both** indexes at runtime via `assertCheckoutResourceAttemptAuthoritativeIndex` and `assertCommercialStayLiveIndex` (exact name, keys, partial filter, no collation) and fails closed with `RESOURCE_ATTEMPT_INDEX_MISSING` (503). `autoIndex` is false. The preflight lists exactly one `checkoutResourceAttempt_commercialStay_live_unique` entry (23 of 23 inventory).

### 1.6 Ownership verified before every PI create or reuse
`verifyActiveResourceLeaseForPayment` proves the durable lease: `status: active`, exact `generation`, exact `attemptId`, `quoteSnapshotHash` equal to the session hash, `validUntil` at least 60s ahead (re-checked after the resource probes), matching accommodation hold, matching facility holds, matching sealed voucher, and the exact indexed commercial row. Any mismatch aborts before Stripe.

### 1.7 Unknown Stripe status / failed cancellation are unresolved
A create whose outcome is unknown, an unretrievable PI, a `processing`/unrecognized status, or a cancellation that cannot be proven releases nothing: `PAYMENT_INTENT_OUTCOME_AMBIGUOUS` (409) retains the lease, the inventory and the commercial claim, and never creates a replacement PI. `supersedeCanonicalPaymentIntent` retains canonical identity unless cancellation is proven. A `createKey` is persisted before the Stripe call, so a lost response is recorded as `needs_review` rather than treated as "no PI". Only exact lease reconciliation may release, and only after re-verifying the PI is canceled.

### 1.8 Protected resources are not reclaimable by wall clock
Wall-clock expiry cannot take a night, facility hold, or voucher redemption away from a checkout whose protected lease still owns it; those reclaim paths (`checkoutNightLeaseClaimEngine.takeoverExpired`, `releaseDueHeaderThenCleanupClaims`, `tryConditionalTakeover`, `expireFacilityHolds`, `expireVoucherRedemptionsV1`) defer to `protectedLeaseOwnsResource`. A late paid webhook therefore still finalizes; a paid stay is never double-booked.

### 1.9 Zero-due / voucher-only and finalization
Zero-due (promo/full-voucher) acquires and validates the same claim and inventory, then converts to a Booking through the existing lease-aware `finalizePaidCheckout` (`paymentAuthorityType: zero_due` / `full_voucher`). The sealed V1 voucher redemption is confirmed via `confirmVoucherRedemptionV1`. Gate-on finalization refuses a no-payment session that never prepared inventory (`CHECKOUT_RESOURCE_LEASE_REQUIRED`).

## 2. Test evidence

`server/scripts/checkoutPrepaymentGuard.p1b2.test.cjs` — **21/21**, real MongoDB constraints (MongoMemoryServer), the authoritative fence, the durable lease, real accommodation allocation (Unit/Cabin night claims), facility holds, the voucher ledger, and instrumented Stripe:

1. Same guest / independent sessions race for one indexed stay → exactly one PI; winner retry reuses it.
2. Public `create-payment-intent` handler maps the loser to HTTP 409.
3. Explicit gate-off keeps the B1 preparation path with no commercial indexes.
4. Different guests race for the last A-frame unit → one hold, one PI, one Booking; booking-owned nights retained.
5. Lost response after durable attachment (ordinary and partial-voucher) preserves the same indexed attempt; no duplicate hold/voucher/PI.
6. The indexed preparation row is still the exact owner when Stripe create begins; a lost owner blocks before any retrieve/create.
7. Missing / wrong commercial index fails closed, including on an existing-PI retry.
8. Canonical B1 Booking and active CheckoutSession fingerprints independently block before Stripe.
9. Known rejection releases exact inventory and attempt; a new session can re-acquire.
10. Unknown status / unavailable retrieve / failed cancellation preserve the canonical PI.
11. Ambiguous create and interrupted bind route to durable review and retain nights past TTL.
12. Expiry verifies cancellation and reclaims; a paid late webhook retains and converts inventory.
13. Protected quote refresh refuses drift; a successful PI cannot be replaced.
14. The 60-second floor is enforced before PI reuse.
15. Partial voucher + facility holds share cancellation and expiry authority.
16. Zero-due (promo and full voucher) protects cabin nights through actual Booking conversion.
17. OPS can create two legitimate group stays on distinct units for the same guest and dates.

Regression (no new failures):
- `checkoutCanonicalPaymentIntent.service` 30/30, `checkoutResourceLeaseProductionIndexPreflight` (23 specs, one commercial unique index, eight probes), `checkoutSessionRoutes` 13/13, `checkoutQuoteAuthority.p1b1` 13/13, `giftVoucherBatch7BookingRedemption` 18/18 — **128/128 combined**.
- `checkoutResourceLease.b8f3` + `checkoutResourceFinalization.b8f4` + `checkoutResourceAttemptFence.b8f2a1` + `accommodationCheckoutHoldFoundation` + `accommodationCheckoutHoldExpiryWorker`: **zero new failures** versus the previous head; 49 previously failing fixtures now pass (3 in b8f3, 46 across the others). The residual failing names also reproduce at `2325c899`; this establishes no new failing names, not a fully green legacy suite or a clock-only diagnosis. Residual fixture causes include missing server-issued sessions/finalize intent and policy expectations.

## 3. Remaining scope (separate authorization)
1. **Production index preflight / creation** — the `commercialStayKey` index must be created on production (23 of 23 inventory) before the gate is enabled. No production index was created or dropped.
2. **Cabin slug audit** passed for active cabins. **Expiry-worker replacement/cleanup authorization**, all 163 legacy PIs plus cutover delta, and a proven legacy-writer barrier remain prerequisites under the consolidated transition request.
3. `CHECKOUT_RESOURCE_LEASE_ENABLED` stays default-off; turning it on is a separate activation step after preflight and acceptance.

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
- `server/services/checkout/checkoutResourceLeaseService.js`
- `server/services/checkout/checkoutResourceLeaseReconciliationService.js`
- `server/services/checkout/checkoutCanonicalPaymentIntentService.js`
- `server/services/checkout/checkoutSessionService.js`
- `server/services/checkout/finalizePaidCheckout.js`
- `server/services/checkout/finalizeIntentService.js`
- `server/services/checkout/accommodationCheckoutHoldService.js`
- `server/services/inventory/checkoutNightLeaseClaimEngine.js`
- `server/services/facilityBookingService.js`
- `server/services/giftVouchers/giftVoucherLedgerService.js`
- `server/services/bookings/bookingVoucherRedemptionService.js`
- `server/models/CheckoutResourceAttempt.js`, `CheckoutSession.js`, `Booking.js`
- `server/routes/checkoutSessionRouteAdapter.js`
- `server/scripts/runAccommodationCheckoutHoldExpiryWorker.js`
- `server/scripts/checkoutPrepaymentGuard.p1b2.test.cjs`
- `server/scripts/checkoutResourceLeaseProductionIndexPreflight.cjs`
- `docs/runbooks/checkout-resource-lease-production-indexes.md`
