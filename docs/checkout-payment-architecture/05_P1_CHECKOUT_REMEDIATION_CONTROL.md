# P1 Checkout/Payment Integrity Remediation — Locked Control File

**Status:** LOCKED CONTROL FILE — REVIEW/APPROVAL REQUIRED  
**Date:** 2026-12-15  
**Last updated:** 2026-12-18 (B1 reconciled with B3.0 `origin/master` `28aaf006`; final verification record in §0.0.9)
**Incident class:** P1 seasonal quote/PaymentIntent mismatch → captured duplicate payment + permanent paid-orphan loop  
**Scope:** V2 direct accommodation checkout and its payment finalization/recovery/OPS surfaces  
**Implementation status:** B1 is on branch `fix/p1-b1-authoritative-checkout`. Merge commit `e37951cc` reconciles `origin/master` `28aaf00651d7d365d538f0ddcea303748d20ff27` (B3.0 production closure) into the accepted B1 correction; the updated commit (with stale-test/doc/evidence reconciliation) has **not** been pushed, merged, deployed, or released. Production remains on `28aaf006` / `checkout-payment-v2-finalize-1`, payments remain enabled, and no B1 containment was activated. A fresh independent review is required for the updated commit; earlier acceptance of `3bd1edab`/`e37951cc` does not transfer to the changed commit. B2–B4 remain NOT AUTHORIZED and unimplemented.

**Binding references (do not diverge without architecture review):**

1. `docs/checkout-payment-architecture/01_CHECKOUT_SESSION_TARGET_ARCHITECTURE.md`
2. `docs/checkout-payment-architecture/02_PAID_BOOKING_FINALIZATION_IMPLEMENTATION_SPEC.md`
3. `docs/architecture/multi-unit-cabin-type-capacity-and-paid-recovery-lock.md`
4. `docs/runbooks/checkout-resource-lease-production-indexes.md`
5. `docs/runbooks/accommodation-checkout-lease-cleanup-index.md`

This file controls only the P1 remediation batches **B1–B4** and the separate **Daniela controlled refund procedure**. It does not replace the existing architecture locks, does not authorize the S0 multi-unit recovery CLI for this incident, and does not create a parallel payment system. **OPS is the canonical system of record for review decisions, actors, reasons, and refund evidence.**

---

## 0.0 B1 Correction Round 1 — Execution Record (2026-12-16)

This section records what was actually executed for B1 in the isolated worktree. It does **not** itself authorize any deployment, refund, or production mutation. Verdicts from the prior audit were **CORRECTIONS REQUIRED**; the items below are the corrections. The second independent audit accepted the corrected B1 implementation on 2026-12-16 (`08_P1_B1_AUDITS_AND_EVIDENCE.md` §2). On 2026-12-18 the branch was reconciled with `origin/master` `28aaf006` and stale B1-affected tests/docs were updated; a fresh independent review is required for that updated commit.

### 0.0.1 Contract version

`shared/payments/productionPaymentContract.js` `paymentContractVersion` bumped **`checkout-payment-v2-finalize-1` → `checkout-payment-v2-recovery-2`**. All literal references updated across ops deploy-api-guarded (`PAYMENT_CONTRACT_MONITOR.md`, `deploy-api-guarded.cjs`), `scripts/lib/paymentContractCompiledRecord.mjs`, `scripts/verifyCheckoutPaymentPrepBuild.mjs`, release-safety artifact/smoke tests, `scripts/deploy-frontend-safe.test.mjs`, server payment-contract/flow-monitor tests, and the client handshake test. No active `checkout-payment-v2-finalize-1` reference remains; grep finds it only in the historical B3.0 deployment procedure and the incident-history sentence in `docs/runbooks/payment-contract-incident.md`. `verifyCheckoutPaymentPrepBuild.mjs` exits 0 with `paymentContractVersion: checkout-payment-v2-recovery-2`.

### 0.0.2 P0 — Axios recovery-token transmission + storage isolation

- `client/src/services/api.js`: attaches `X-Checkout-Recovery-Token` to `/bookings/create-payment-intent` and `/bookings/checkout-sessions/` routes unconditionally when a stored token exists (object payloads included; the prior `String(config.data)` interceptor bug is gone). New `claimLegacyCheckoutRecoveryToken` client method.
- `client/src/utils/checkoutSessionV2Storage.js`: token is preserved **only** when the stored `checkoutId` matches the incoming `checkoutId`; a mismatched/stale session clears the token. Token isolation covered by `checkoutSessionV2Storage.test.js`.
- New test `client/src/services/api.test.js` (3 tests) proves the header is attached on object-payload create-payment-intent and session/status routes, and is dropped after storage isolation.

### 0.0.3 Truthful recovery UX (no longer flag-gated)

- `client/src/utils/checkoutRecoveryFlow.js`: `shouldEnterRecoveryAfterPayment`, `shouldHidePaymentControls`, `shouldStartPollingAfterBookingCreateFailure` are now **flag-independent**. `CHECKOUT_RECOVERY_UX`/`VITE_CHECKOUT_RECOVERY_UX` remain present but no longer gate the critical post-payment recovery panel/polling (truthful post-payment safety cannot be silently disabled in production).
- `client/src/components/booking/CheckoutRecoveryPanel.jsx`: new `confirmed` phase that discloses **no booking identifier** (no `bookingId`/`bookingReference`); `handleRecoveryConfirmed` no longer requires a bookingId/navigation.
- `client/src/pages/ConfirmBooking.jsx`: recovery restore waits for the resolved stay entity (`bookingEntityId`) before reading storage, preventing a direct `/stays/:slug/confirm` reload with an empty boundary key from clearing a valid saved session.

### 0.0.4 Legacy pre-B1 session compatibility (never blind-restart)

- `server/services/checkout/checkoutSessionService.js`: `claimLegacyCheckoutRecoveryToken({ checkoutId, canonicalPaymentIntentId })` — mints a one-time recovery token only on proof of the canonical PaymentIntent id, stores a hash on `CheckoutSession`, returns plaintext once.
- `server/routes/bookingRoutes.js`: `POST /api/bookings/checkout-sessions/:checkoutId/recovery-token`.
- `client/src/pages/ConfirmBooking.jsx`: `claimLegacyRecoveryTokenIfNeeded` / `legacyRecoveryClaimState` claim-on-mount flow. A stored pre-B1 session with a canonical PI id but no token is **not** blindly restarted (which could re-create a PaymentIntent for a potentially-paid checkout); it claims a token via the PI-id proof or fails safe.
- `server/services/checkout/checkoutCanonicalPaymentIntentService.js`: cold-start `CHECKOUT_SESSION_NOT_FOUND` now **throws** instead of adopting an arbitrary client-minted `checkoutId` (server-issued identity only). Stripe create errors preserve `err.checkoutId` for safe recovery.
- `server/models/CheckoutSession.js`: added one additive field `recoveryTokenHash` (SHA-256 of the capability token; plaintext never stored/logged) used for both new-session issuance and the legacy claim (claim is once-only via an atomic `$set` guarded on `recoveryTokenHash` null/empty/absent). No existing index altered.

### 0.0.5 Staging gate (Apache + compiled browser, deterministic Stripe double)

- Replaced the external stripe-mock (docker/gh binary) with `scripts/release-safety/stripe-mock-local.mjs` (loopback `http.createServer` deterministic Stripe test double).
- `scripts/release-safety/ci-staging.mjs`: runs Playwright **asynchronously** (the loopback double lives in the same process; `spawnSync` would have blocked its responses and stalled Stripe-touching requests — this was the 30 s hang root cause). Seeds seasonal RatePlan `ci-staging-winter` (€150/night) for `ci-staging-cabin`; sets `STRIPE_WEBHOOK_SECRET=whsec_ci_staging_local_test`, `FINALIZE_SIDE_EFFECTS=0`.
- `tests/e2e/release-safety/staging-booking.integration.spec.js`: 6 serial tests through Apache + production `.htaccess` + compiled `client/dist`: (1) search/quote/capabilities/voucher/seasonal snapshot; (2) server-authoritative token bootstrap → finalize-intent → paid webhook → actual `POST /api/bookings` finalize → replay + recovery-auth uniformity; (3) compiled-browser server-issued identity + recovery-token header on existing-session sync; (4) compiled-browser truthful recovery panel → `confirmed` with no booking id; (5) pre-B1 legacy claim + legacy paid finalize; (6) checkout navigation stays on isolated origin. Direct DB assertions via server mongoose.
- `playwright.config.js`: `release-safety-staging` project `retries: 0`.
- **Result: 6/6 pass.** `staging-evidence.json` written without secrets (client secrets redacted; token never in evidence).

### 0.0.6 Regression coverage added

`server/scripts/checkoutQuoteAuthority.p1b1.test.cjs` (13/13): seasonal all-entities authority, promo/voucher/stay-credit/split/extras parity, V2 POST does not call legacy quote, snapshot-authoritative finalize, mismatch permanent review, replay/superseded, legacy claim. Client suites (`api.test.js`, `checkoutSessionV2Storage.test.js`, `checkoutRecoveryUx.batch9.test.jsx`, `checkoutCapabilityHandshake.test.js`, all `ConfirmBooking.*.test.jsx`) all green.

### 0.0.7 Pre-existing baseline failures (NOT B1 regressions — verified)

Full-suite comparison on 2026-12-18 (baseline `origin/master` `28aaf006` vs this branch):

| Run | Tests | Pass | Fail | Notes |
|---|---|---|---|---|
| Baseline `origin/master` full server suite | 5,187 | 4,794 | 393 | 50 failing files; includes date-rot (`220+` assertions at `checkIn: Check-in date must be today or in the future (Europe/Sofia)` because fixtures use now-past 2026 dates) and missing built `client/dist` on the E2E files |
| Baseline E2E files with baseline `client/dist` built | 8 | 4 | 4 | `corePaymentsNotificationsStabilityE2E.test.cjs` 3 failures + `paymentPrepProductionBuildE2E.test.cjs` 1 failure |
| This branch full server suite (after B1 stale-test fixes) | 5,199 | 4,814 | 385 | +12 B1 tests; all remaining failures are pre-existing baseline classes; E2E failures match the baseline-with-dist run exactly |

The 13 known checkout/payment baseline-failing suites remain failures on both baseline and this branch (counts vary with date-rot; the full logs are the authoritative counts). B1 did **not** regress any of them:

| Suite | Failure class (fixture vs defect) |
|---|---|
| `checkoutResourceLease.b8f3.test.cjs` | B8F3 incomplete (resource lease; out of B1 scope). Tests 4+5+8 remain fixture failures on both sides; error changed from baseline `finalizeIntent is required before creating a payable PaymentIntent` to branch `Checkout session not found` because B1 rejects client-minted cold-start IDs. |
| `checkoutResourceFinalization.b8f4.test.cjs` | B8F4 incomplete (resource finalization; out of B1 scope). Test 41 adapted to assert B1's intentional `FINALIZE_INTENT_INVALID` / `CONFIRM_BODY_MISMATCH` rejection and now passes; test 2 confirmBody `ratePlan` aligned to the snapshot, but it still fails during seeding on the pre-existing unpublished `flex` cancellation-policy fixture (also fails baseline). Remaining failures are baseline date-rot/fixture failures. |
| `bookingCreateV2Finalize.test.cjs` | broken fixture (`stripeAmountCents` NaN from quote without slug/seasonal; out of B1 scope) |
| `finalizeIntent.batch2.test.cjs` | finalize-intent batch2 incomplete (out of B1 scope) |
| `paidBookingFinalizationObservability.batch1.test.cjs` | B3.0-related (payment_unlinked classification / duplicate-event dedupe) |
| `paymentPrepForensicReproduction.test.cjs` | broken fixture (cabin missing stable slug → 500 not 409; pre-existing) |
| `paymentScheduleSp4.test.cjs` | split/deposit Sp4 incomplete |
| `splitPaymentSp7Lifecycle.test.cjs` | split/deposit Sp7 incomplete |
| `splitPaymentSp5Choice.test.cjs` | split/deposit Sp5 incomplete |
| `checkoutCanonicalPaymentIntent.service.test.cjs` | split offer in gate-off mode (split workstream) |
| `promoVoucherPaymentIntentHotfix.test.cjs` | voucher/promo stale-PI hotfix incomplete |
| `voucherRedemptionFinalizeAlignment.test.cjs` | voucher finalize alignment incomplete |
| `winterVillageCommercialCatalog.test.cjs` | winter commercial catalog incomplete |

Additional baseline failure notes:
- `coldStartStrictPaymentPreparation.test.cjs` was a B1-stale test (its fixtures assumed client-minted `checkoutId` cold starts). It was updated to seed server-issued sessions and adds test 0 asserting a client-minted ID is rejected with `CHECKOUT_SESSION_NOT_FOUND` without session/PI creation; **12/12 pass**.
- `corePaymentsNotificationsStabilityE2E.test.cjs` + `paymentPrepProductionBuildE2E.test.cjs`: baseline full run had 6 extra failures solely from missing `client/dist` (7 core + 2 prep failures vs 3 core + 1 prep with dist). With baseline dist built, baseline and branch produce the **same 4 failures**: the two compiled-browser tests time out because Continue stays disabled, and the two voucher E2E tests return `500 CANCELLATION_POLICY_NOT_FOUND` (`normal-stay-standard@v2`); those tests seed only a `Cabin`, no `CancellationPolicy`. Not B1 regressions.
- `giftVoucherBookingRedemptionLifecycle.test.cjs`: full run passed after an earlier flaky `Unable to deserialize cloned data` was rerun 3× 21/21 green. `giftVoucherBatch9Hardening.test.cjs`: baseline full run had 1 flaky failure; branch passes.
- Client full run: **5 failed files / 147 passed (152), 4 failed tests / 1,472 passed (1,476)**. The 4 failing tests are the known pre-existing failures below; `OpsAppearanceProvider.test.jsx` failed only under the parallel full run and passes solo 7/7.

Client baseline failures (pre-existing, out of B1 scope): `OpsRatePlans.test.jsx` (1), `ratePlanFormUtils.test.js` (1) — source legitimately added `paymentTermCode`/`paymentTermVersion` but the tests assert the old shape; `OpsProductVisualCoverage.test.js` (1) — OPS nav grew 23→28; `validate-media-assets.test.mjs` — `.mjs` picked up by vitest but is a node:test file.

These are documented, not skipped or weakened; they are outside the B1 correction scope and remain blockers for their owning batches (§7.1 lists several). No test was disabled, and no assertion was weakened.

### 0.0.8 Remaining release blockers (open)

**Second independent audit of the original B1 correction: ACCEPTED (2026-12-16).** Fresh independent review is required for the updated commit (B3.0 reconciliation + stale-test/doc updates). See `docs/checkout-payment-architecture/08_P1_B1_AUDITS_AND_EVIDENCE.md` for the full record.

1. Fresh independent review of updated branch commit (supersedes earlier acceptance for release authorization).
2. Pre-existing baseline failures owned by later batches / other workstreams (full registry in `08_P1_B1_AUDITS_AND_EVIDENCE.md` §4; both baseline `28aaf006` and this branch; no B1 regressions).
3. Production worker config discrepancy (`FINALIZE_JOB_EXECUTE=1`, `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE=1` vs `ecosystem.config.cjs`/control baseline) — see `docs/checkout-payment-architecture/06_P1_OPS_WORKER_CONFIG_CORRECTION.md`.
4. ~~Daniela duplicate-charge terminal reconciliation (B3.0) must precede any exact-target refund~~ — **completed in production on 2026-12-18** (§0.3.1); keep original booking/payment preserved and preserve the historical record.
5. No merge/deploy without explicit approval; B2–B4 remain unimplemented. Production remains `28aaf006` / `checkout-payment-v2-finalize-1` and payments remain enabled.

### 0.0.9 `origin/master` reconciliation and final verification (2026-12-18)

- Merged `origin/master` `28aaf00651d7d365d538f0ddcea303748d20ff27` (B3.0 closure + audit corrections) into `fix/p1-b1-authoritative-checkout` as merge commit `e37951cc`; no B3.0 field/guard/contract behavior was dropped, and B1 keeps `checkout-payment-v2-recovery-2`.
- Verified B3.0 additive fields (`CheckoutSession.paymentDisposition`, `CheckoutFinalizationJob` terminal fields, issue terminal handling) coexist with B1 finalize snapshot authority and recovery-token changes.
- Server full suite with `client/dist` on both sides: baseline `28aaf006` 5,185 / 4,799 pass / 386 fail vs branch `b3ba42b4` 5,199 / 4,814 pass / 385 fail; **0 new failing identities, 1 resolved, 385 unchanged** (details in `08_P1_B1_AUDITS_AND_EVIDENCE.md` §3.5).
- Real Stripe test-mode E2E re-run at `b3ba42b4` with the recovered 2026-12-16 procedure: test-mode PI `pi_3UnxL8ITK7w1tlgb2PCYn9B5` succeeded €150, booking finalized, invariants true, cleanup refund `re_3UnxL8ITK7w1tlgb2fRpJEnD` succeeded. Test mode only; procedure permanently documented in `docs/runbooks/real-stripe-test-mode-e2e.md`.
- Release gates at `b3ba42b4`: release-safety 61/61, `run-gate.mjs` exit 0 (artifact ok; `deployOk: false` only for missing staging env), browser gate 18/18, `ci-staging.mjs` 6/6 with 24 checks, `verifyCheckoutPaymentPrepBuild.mjs` exit 0 with 237 assets and contract `checkout-payment-v2-recovery-2`.
- GitHub CI: the historical rollback build job previously failed because the pinned historical build is `checkout-payment-v2-finalize-1` while B1 expected `checkout-payment-v2-recovery-2` (same failure on `3bd1edab`; passed on master `28aaf006`). After the scoped contract-pin correction it passes: Release safety run `50268633555` at `64a08998` is green for all jobs (historical rollback, AlmaLinux migration, Apache/browser/payment contract, isolated staging) and the arrival guard run `50268633671` is green.
- Follow-up corrections: `production-artifact.mjs` verifies the pinned historical SHA against exactly `checkout-payment-v2-finalize-1` while all other SHAs remain on `checkout-payment-v2-recovery-2`; the API deploy guard reads each probed release's own contract so the rollback probe is not forced onto the current contract (63/63 tests); the old/new handshake matrix is locked (6/6) and fails closed on either single-sided deploy or rollback; `atomic-production.mjs rollback` establishes the expected contract from the verified Release safety staging evidence for the rollback SHA (no null or artifact-derived acceptance), verifies the artifact against it, and smokes each release against its own contract, so artifact-verified rollback across the transition completes without bypassing verification (production-artifact/smoke/atomic-production **69/69** at `e14c2b62`; **70/70** after the final review corrections); a failed rollback activation restores the current frontend pointer and passes the compatible-pair rollback smoke. The real-Stripe verifier was hardened (dynamic future dates, cleanup in `finally`, PI-based recovery before `chargeId`, full-refund assertion, `gitSha` binding, secret redaction) and re-ran successfully in test mode. Client full suite re-run matches baseline failure identities (4 failed files / 3 failed tests); the earlier extra `OpsAppearanceProvider` failure was a parallel-run flake.
- Third independent review corrections: V2 finalization/replay now require recovery-token authorization (pre-B1 sessions only via exact canonical PI proof); uncaptured/non-succeeded PaymentIntents are non-permanent and cannot create a paid-review record or be reported as payment received; rollback contract expectations are bound to verified Release safety staging evidence and restoration smokes each release against its own contract; staging evidence now matches the artifact verifier; recovery tokens are request-bound with no process-wide map; the V2 route awaits its async finalize path; ambiguous confirmation returns no-retry processing states; and `FINALIZE_DOMAIN_SERVICE` is documented as not a V2 gate so V2 can never re-enter legacy pricing. Full register: `08_P1_B1_AUDITS_AND_EVIDENCE.md` §2.3.
- Fourth independent review corrections: the compiled browser now sends the matching recovery token on `POST /bookings` (card finalization and redirect recovery) and only for the matching checkoutId; Stripe retrieval network failure, missing PI and unavailable client are non-permanent and never create paid review; rollback/restoration establish contracts from verified staging evidence and tests run real smoke with exact release identities; ambiguous confirmation errors without PI status enter read-only recovery without another payment attempt. Full register (not marked accepted): `08_P1_B1_AUDITS_AND_EVIDENCE.md` §2.4.
- Production read-only closure state reconfirmed (§0.3.1); no production mutation, deployment, push, or merge occurred during B1 resumption.

---

## 0. Exact baselines and evidence

### 0.1 Repository / deployment baseline

| Item | Exact value |
|---|---|
| Reference worktree | `/tmp/opencode/release-master` detached at `cb1b11e3ad7d35e4190c148217fa1f520041894d` (original B1 baseline) |
| Original B1 `origin/master` | `cb1b11e3ad7d35e4190c148217fa1f520041894d` |
| Reconciled `origin/master` (B3.0 closure, 2026-12-18) | `28aaf00651d7d365d538f0ddcea303748d20ff27` |
| Local main workspace HEAD | `2a47276c38486db90ae57782ab09f02d1135b452` (`master`, behind `origin/master` by 155 commits, dirty; do not reset/clean) |
| Production API release at B1 baseline (historical) | `cb1b11e3ad7d35e4190c148217fa1f520041894d`, PM2 id `182`, name `driftdwells-production-cb1b11e3ad7d1a261366ee4` |
| Production API health at B1 baseline (historical) | `OK`, database `connected`, `DEPLOYED_GIT_SHA` matches `cb1b11e3…` |
| Production API release after B3.0 closure (2026-12-18) | `28aaf00651d7d365d538f0ddcea303748d20ff27`, release `/home/illoc/releases/api-28aaf006/server`, PM2 id `197` |
| Production API health after B3.0 closure | `OK`, database `connected`, `applicationRelease: 28aaf006…`, `paymentContractVersion: checkout-payment-v2-finalize-1`, `stripeMode: live` |
| Production worker roster after B3.0 closure | 12/12 online: PM2 `193` legacy arrival monitor on `api-cb1b11e3-arrival`; PM2 `197` API plus worker roles `198–207` on `api-28aaf006`; `verify-worker-provenance.cjs` → `ok: true`, `issues: []` |
| Production frontend release | `/home/illoc/releases/frontend/releases/1439be051323fa85c8d4706c8f0d3172a5363196` (commit `1439be05`) |
| Deployed frontend recovery flag | `VITE_CHECKOUT_RECOVERY_UX` compiled false in `ConfirmBooking-Dfi8jG2I.js` |
| Open PRs (reference only) | `#6`, `#31`, `#63`, `#68` (draft), `#95` (draft) |

### 0.2 Production flags at baseline

Present and enabled: `CHECKOUT_SESSION_V2=1`, `FINALIZE_INTENT_PERSIST=1`, `FINALIZE_INTENT_REQUIRED_FOR_PI=1`, `MULTI_UNIT_ENABLED=true`, `MULTI_UNIT_TYPES=a-frame`, `WINTER_OPERATIONS_ENABLED=1`.

Absent/unset (default-off): `CHECKOUT_RECOVERY_UX`, `VITE_CHECKOUT_RECOVERY_UX`, `CHECKOUT_RESOURCE_LEASE_ENABLED`, `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE`, `FINALIZE_DOMAIN_SERVICE`, `FINALIZE_RECONCILE_ENQUEUE`, `FINALIZE_JOB_EXECUTE`, `MULTI_UNIT_CAPACITY_STAY_GUARD`, `MULTI_UNIT_PAID_ORPHAN_RECOVERY`.

Disabled-protection rationale (reconfirmed, not an implementation defect to ignore):

- Checkout recovery UX is default-off and absent from production; the status endpoint itself is still deployed.
- Resource lease/payment gate is default-off. The production index preflight/runbooks require the public gate to remain off until indexes and active-cabin slug remediation are completed and a separate enablement batch is approved.
- `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE` is unset/0 and the expiry worker is separate authorization.
- `FINALIZE_DOMAIN_SERVICE` remains default-off, but it no longer gates V2: V2 finalization is unconditionally snapshot-authoritative via `finalizePaidCheckout` and never falls back to legacy re-pricing. The flag is retained only for non-V2 callers (correction recorded 2026-12-18).
- The S0 recovery CLI is incident-allowlisted, requires guest intent for a second physical unit, and performs no refund; it must not be used for Daniela.

### 0.3 P1 incident evidence (Daniela)

| Item | Value |
|---|---|
| Guest stay | A-frame (`cabinTypeId` `69b2ff947f141a71ffa7c401`), 2026-12-17 → 2026-12-19, 2 nights |
| Active seasonal plan | `winter-cabin-stay-2026-27` v3, `nightly_per_unit` €75 → quote €150; legacy base rate €60 → €120 |
| First session | `b188a7e6-c892-4fc6-b39c-83a8880f9d50` (`_id` `6b2101f432c4ce52c5d9c8f7`), paid / finalized / booking `6b210386f4e382b4714c62d0` |
| First canonical PI / charge | `pi_3UmrcKITK7w1tlgb15vYy3k3` / `ch_3UmrcKITK7w1tlgb1ESHNbs7`, €150 (15000) succeeded, refunded 0 |
| First Payment | `6b21037b32c4ce52c5d9c9c3`, paid, linked to booking `6b210386f4e382b4714c62d0`, €150 |
| First confirmation email | `booking.confirmationEmailSentAt` = `2026-12-15T09:08:50.021Z`; preserve |
| Second session (duplicate/orphan) | `88e5d233-588c-4c80-9e80-f2537b73d476` (`_id` `6b2103a632c4ce52c5d9ca36`), paid / finalizeStatus open / bookingId null |
| Second canonical PI / charge | `pi_3UmrjYITK7w1tlgb0fBODIpN` / `ch_3UmrjYITK7w1tlgb0mC01fus`, €150 (15000) succeeded, captured, refunded 0 |
| Second Payment | `6b2103d132c4ce52c5d9cac7`, paid, `reservationId: null` |
| Second job | `6b2103d132c4ce52c5d9cad1`, `failed_permanent`, stage `acquire_lock`, `lastErrorCode=DUPLICATE_STAY_CONFLICT`, bookingId null |
| Issue / ManualReviewItem | `6b2103f9edda8302f72d89b0` / `6b2103f9edda8302f72d89b3`; issue status `needs_review`, `occurrenceCount=542`, MRI `open` |
| Root failure message | Both observed HTTP 400 responses: 73-byte `{"success":false,"message":"Payment amount does not match booking total"}` — not a `cabinId`/`cabinTypeId` conflict |

**Root-cause chain (production code at `cb1b11e3`):**

1. `buildPublicBookingQuote` resolves seasonal rate plan and produces €150 (`server/services/bookingQuoteService.js`, `buildQuoteForResolvedEntity`).
2. `POST /api/bookings` still calls legacy `computeQuoteFromEntity(...)` **before** the V2 finalize branch and without `resolvedRatePlan` (`server/routes/bookingRoutes.js` ~1640–1650; `bookingQuoteService.js` ~819–826; `pricingService.js` ~331–359), producing €120.
3. The route then calls `verifyPaymentIntentPromoMetadata(pi, quote)` against that legacy €120 quote, so a captured €150 PaymentIntent returns HTTP 400 instead of finalizing from the persisted snapshot.
4. The first paid session was eventually finalized by the webhook/worker path, confirming the first booking and sending one confirmation email.
5. The guest retried with a new checkoutId; a second canonical PI was captured for the same commercial stay. Its webhook job failed permanently on `DUPLICATE_STAY_CONFLICT`; the second session remained paid/open, Payment unlinked.
6. The paid-checkout reconciler (`server/services/checkout/reconcilePaidCheckoutFinalization.js`) re-selects the permanent-failure case every tick and calls `open_manual_review`, which upserts the same issue and bumps `occurrenceCount` without terminalizing it. Production monitor (`/home/illoc/bin/driftdwells-monitor.cjs`) matches repeated `paid_booking_finalization_failure` logs.
7. Also confirmed: `GET /api/bookings/checkout-sessions/:checkoutId/status` returns `bookingId`/`bookingReference` based solely on possession of a checkoutId; checkoutId may be client-minted (`CHECKOUT_ID_PATTERN` accepts 8–128 chars), so the “unguessable checkoutId” auth assumption is not strong enough.

### 0.3.1 Daniela terminal closure (B3.0 production, 2026-12-18)

The separate B3.0 terminal-reconciliation release was deployed and the approved exact-target refund was executed. Production remains on `28aaf006` / `checkout-payment-v2-finalize-1`; the B1 `checkout-payment-v2-recovery-2` branch is **not** deployed.

| Item | Final value |
|---|---|
| Duplicate checkout | `88e5d233-588c-4c80-9e80-f2537b73d476` / `pi_3UmrjYITK7w1tlgb0fBODIpN`; session `paymentDisposition: refunded` |
| Duplicate Payment | `6b2103d132c4ce52c5d9cac7`, `refunded`, `reservationId: null` |
| Duplicate finalization job | `6b2103d132c4ce52c5d9cad1`, `failed_permanent`, `resolutionStatus: terminal`, `DUPLICATE_STAY_CONFLICT` |
| PaymentResolutionIssue | `6b2103f9edda8302f72d89b0`, `status: refunded`, `occurrenceCount: 3635`, `metadata.stripeRefundId: re_3UmrjYITK7w1tlgb01wzyp6T` |
| Linked ManualReviewItem | `6b2103f9edda8302f72d89b3`, `resolved` |
| Refund | Exactly `15000` EUR on duplicate charge `ch_3UmrjYITK7w1tlgb0mC01fus`; refund `re_3UmrjYITK7w1tlgb01wzyp6T`; idempotency key persisted at `/home/illoc/.pm2/refund-idempotency-key.txt` |
| Original booking preserved | `6b210386f4e382b4714c62d0`, `confirmed`, `totalPrice: 150` |
| Original Payment preserved | `6b21037b32c4ce52c5d9c9c3`, `paid` |
| Original charge/PI preserved | `ch_3UmrcKITK7w1tlgb1ESHNbs7` / `pi_3UmrcKITK7w1tlgb15vYy3k3`: `succeeded`, `refunded: false`, `amount_refunded: 0` |
| Temporary OPS token | `/home/illoc/.pm2/ops-token.txt` removed after use |

Read-only stability recheck at 2026-12-18 06:54 UTC: health `OK`; PM2 12/12 online; reconciler error log unchanged since `2026-12-18 07:33:52 +0100`; issue `occurrenceCount` still `3635`; all Daniela states unchanged. No further payment/refund mutation was performed during B1 resumption.

### 0.4 Local reproduction (Stripe test mode only, no live money)

Reproduction script: `/tmp/opencode/reproduce-seasonal-mismatch.cjs`  
Evidence JSON: `/tmp/opencode/reproduce-seasonal-mismatch.evidence.json` (stderr: `/tmp/opencode/reproduce-seasonal-mismatch.stderr.txt`)

Run against clean `release-master` code with local MongoMemoryServer (`/usr/bin/mongod`) and the local server `.env` **test** key only (root `.env` contains live keys and was not loaded):

- Fixture: A-frame `pricePerNight=60`, active `winter-cabin-stay-2026-27` v3 `€75/night`, 2026-12-17 → 2026-12-19.
- Public quote: HTTP 200, `totalPrice=150`.
- Legacy POST quote path (`computeQuoteFromEntity` without `resolvedRatePlan`): `totalPrice=120`.
- Actual test-mode PaymentIntent: `pi_3Un209ITK7w1tlgb2O60AuTs`, status `succeeded`, `amount=15000`, `amount_received=15000`, EUR.
- Actual `POST /api/bookings` with that PI: HTTP 400, 73-byte body `{"success":false,"message":"Payment amount does not match booking total"}`.
- Cleanup: test-mode refund `re_3Un209ITK7w1tlgb2QFrDkVA`, succeeded, €150. No live Stripe key, no production DB, no production mutation.

---

## 1. Binding invariants for B1–B4

Violations fail closed (reject before charge, or durable `needs_review` + OPS case). No best-effort duplicate confirmation or silent suppression.

| ID | Invariant |
|---|---|
| **I1** | After payment prep, the persisted `CheckoutSession.quoteSnapshot` (including seasonal `ratePlan`, discounts, promo, voucher, stay credit, split/deposit schedule, extras, cancellation/winter evidence, currency, entity, dates) is the sole financial authority for finalization. Live re-pricing or client-supplied prices never override it. |
| **I2** | Every succeeded canonical accommodation PaymentIntent produces exactly one linked confirmed Booking, **or** a terminal OPS disposition with a durable issue (refund required/pending/refunded/retained/void) within SLA. Never a silent paid orphan. |
| **I3** | At most one chargeable canonical PI per CheckoutSession; no new PI after `paymentStatus=paid` or canonical PI `processing/succeeded`; a superseded PI that later succeeds can never create a booking. |
| **I4** | One Booking per `checkoutId` and per `stripePaymentIntentId`; retries/replays return the same Booking/PI and never a second charge. |
| **I5** | No PaymentIntent is returned to a guest until the commercial-stay claim and accommodation inventory claims/hold are atomically acquired for the quoted stay. Concurrent public checkouts for the same guest/stay/entity place at most one live claim; concurrent different guests for the last unit place at most one hold. |
| **I6** | Refunds are controlled, idempotent, exact-target, and never mutate or reverse the original linked booking/payment when resolving a duplicate orphan. Automatic refunds remain forbidden. |
| **I7** | Existing intentional product behavior remains intact: multi-unit A-frame capacity, OPS/manual/group reservations, gift vouchers (full/partial), deposits/split payment offers, seasonal pricing, discounts/promos, and stay credits. |
| **I8** | Public recovery endpoints never disclose booking existence, bookingId, bookingReference, guest/PII, payment identifiers, dates, prices, or hashes to an unauthenticated/wrong-token caller. Missing/invalid credentials are indistinguishable. |
| **I9** | OPS is canonical for review/refund decisions: actor, reason, timestamps, evidence, Stripe IDs, idempotency key, and terminal outcome are persisted and visible; no ad-hoc DB edits or hidden service logs. |
| **I10** | Financial ledger invariants hold: Stripe captured amount equals linked Payment amount and booking paid amount for confirmed bookings; Stripe refunded amount equals recorded refund evidence; second-PI/duplicate refunds never reduce the original booking’s paid amount. |

---

## 2. Authoritative state transitions

### 2.1 CheckoutSession

Existing statuses/paymentStatus/finalizeStatus remain; B1–B3 add only explicit terminal disposition fields (additive, default `none`).

`paymentDisposition` (new field on `CheckoutSession`; OPS-controlled, terminal immutable):

| From | To | Trigger | Notes |
|---|---|---|---|
| `none` | `booking_created` | finalizePaidCheckout success | Mirrors finalized session/booking; terminal |
| `none` | `refund_required` | durable permanent paid outcome with no bookable stay (duplicate/superseded/unmapped/invalid conflict) | Opens/keeps OPS issue; no auto-refund |
| `refund_required` | `refund_pending` | authorized manual refund request persisted with deterministic idempotency key | Stripe call may follow; crash-safe retry |
| `refund_pending` | `refunded` | Stripe refund succeeded/full amount confirmed and Payment ledger updated | Terminal; no re-finalize |
| `refund_pending` | `refund_required` | definitive refund failure | OPS review; preserve failure evidence |
| `refund_required` | `payment_retained` | OPS explicit no-booking retention/void decision with reason | Terminal; never auto-confirm booking |
| `refund_required` | `void` | OPS explicit void/cancel decision with evidence (e.g. PI canceled before capture) | Terminal |
| `refunded` / `payment_retained` / `void` / `booking_created` | anything else | — | **Forbidden** (only new controlled recovery execution/document if legally required) |

Session lifecycle guards:

- `paid` + `finalizeStatus=finalized` is immutable; no quote mutation, new PI, or second booking.
- `paid` + not finalized may enter `needs_review` or be finalized via stored snapshot. Expired session with succeeded canonical PI must override expiry for finalize (existing `paidFinalizeOverride` behavior).
- Paid/processing canonical PI blocks quote snapshot mutation and PI supersession; existing lease-protected snapshot behavior remains.
- `refund_pending`/`refunded`/`payment_retained`/`void` sessions are excluded from active finalize candidates and must not reopen issues.

### 2.2 PaymentResolutionIssue

Extend existing model additively (do not create a parallel payment/issue system):

- `status` enum add `refund_pending`, `refund_failed`; existing `needs_review`, `resolved`, `refunded`, `booking_created`, `void` retained.
- Add `resolutionOutcome` (`none`, `refund_required`, `refunded`, `payment_retained`, `void`, `booking_created`), `resolution` metadata (actor, reason, decidedAt, note), and `refund` subdocument: `{ idempotencyKey, stripeRefundId, chargeId, paymentIntentId, amountCents, currency, status: not_requested|requested|pending|succeeded|failed, requestedBy, requestedAt, confirmedAt, failureCode, stripeEventId }`.
- Add unique sparse index on `refund.idempotencyKey` (non-empty) for crash/idempotency protection.
- `needs_review` → `refund_pending` → `refunded`; `needs_review` → `resolved`/`booking_created`/`void`; `refund_pending` → `refund_failed` → `needs_review` only via controlled retry with same idempotency key. Terminal statuses never revert to `needs_review` automatically.

### 2.3 CheckoutFinalizationJob

- Keep `succeeded`, `failed_retryable`, `failed_permanent`, `cancelled`, etc.
- Add `resolutionStatus` (`open` default, `terminal`) + `terminalAt`/`terminalReason`; terminal is set atomically by B3/OPS disposition. Job audit fields (`lastErrorCode`, stage, history) remain.
- Reconciler candidate discovery excludes jobs with `resolutionStatus: terminal` and sessions whose `paymentDisposition` is terminal. Failed_permanent remains durable evidence; no auto-retry of terminal jobs.
- Active executable uniqueness (`scheduled`/`claimed`) remains unchanged.

### 2.4 Payment / refund ledger

- Align `Payment.PAYMENT_STATUSES` with values already emitted by Stripe ingestion where needed (`refund_pending`, `refund_failed` if retained) while preserving `paid`, `partial`, `refunded`, `failed`, `disputed`.
- Stripe webhook/refund events are the authority for provider status; B3 records OPS intent/decision before/around the Stripe call and confirms only from Stripe response/webhook.
- A refund on an unlinked duplicate/orphan PI updates that Payment and issue/session, never any Booking. A refund on a linked booking must go through normal cancellation/settlement policy, not B3 orphan refund.

---

## 3. Batch B1 — Authoritative quote snapshot, finalize, and safe recovery surface

**Goal:** Eliminate the seasonal pricing/finalize mismatch and remove route-level re-pricing from the V2 finalize path; make post-payment recovery safe to expose.

**Dependencies:** Baseline only. B1 is the prerequisite for B2/B3/B4; B1 can deploy while resource-lease and refund flags remain off.

**Exact implementation scope:**

1. **One authoritative quote path**
   - Extract/reuse a single server resolver used by public quote and payment prep, including seasonal rate-plan resolution (`buildPublicBookingQuote` / `buildQuoteForResolvedEntity` semantics).
   - Fix any remaining legacy/preview call to `computeQuoteFromEntity` to pass the resolved seasonal plan (or delegate to the shared resolver) so A-frame €75, lux-cabin €110, stone-house base+extra-guest, promo, voucher, stay credit, split offer, extras, currency and cancellation/winter evidence match across quote/PI/finalize.
   - Do **not** recompute live prices during V2 finalize.

2. **V2 finalize must use persisted snapshot**
   - In `server/routes/bookingRoutes.js` (`POST /`), detect a V2 `CheckoutSession` **before** legacy entity lookups, legacy availability checks, legacy quote computation, legacy voucher alignment, or `verifyPaymentIntentPromoMetadata`. For V2, validate request shape, then delegate to `finalizePaidCheckout({ source: 'frontend', confirmBody })` (or return idempotent replay). Remove legacy price/PI amount verification for V2.
   - Make `finalizePaidCheckout` the sole V2 policy owner: verify canonical PI status/amount/currency/entity/dates against persisted `quoteSnapshot` and hashes; build booking/finalize context only from `quoteSnapshot` + `finalizeIntent` + verified PI; verify `confirmBody` against stored intent. Any mismatch is a permanent paid review outcome (`PAYMENT_RECEIVED_BOOKING_NEEDS_REVIEW` style), never a post-capture 400 telling the guest the price was wrong.
   - `assertConfirmBodyMatchesPersisted` must also compare price-bearing fields when present (total/subtotal/discount/currency/ratePlan identity) and reject mismatches as permanent, without using them as authority.
   - Preserve idempotent replay, adopt-existing booking, split/installment reconciliation, voucher confirmation, and side-effect ordering. No Booking creation for superseded PI or duplicate stay.
   - `FINALIZE_DOMAIN_SERVICE` is not a V2 rollout gate: V2 must always use `finalizePaidCheckout` and can never fall back to legacy re-pricing, regardless of the flag. Retain it only for non-V2 callers (correction recorded 2026-12-18).

3. **Safe public recovery endpoints**
   - Replace “knowledge of checkoutId is auth” with an explicit capability:
     - Add/standardize one server-owned session bootstrap endpoint (e.g. `POST /api/bookings/checkout-sessions` reusing `checkoutSessionService`, or equivalent create-on-first-quote/prep response) that issues a high-entropy `checkoutId` and a separate high-entropy recovery token (≥256-bit random), storing only a hash of the token on `CheckoutSession`; never log the token or place it in URLs/query strings. Return the plaintext token once in the bootstrap/first-creation response for client-side storage (sessionStorage/secure cookie policy per existing checkout storage), never in evidence/logs.
     - Require the token via header (e.g. `X-Checkout-Recovery-Token`) on public `GET/PUT` checkout-session routes and the recovery status route. Missing/wrong token returns a uniform generic response (same status/body shape/timing class) with no booking/session existence details.
     - Stop accepting arbitrary client-minted checkoutIds for new public sessions; if legacy IDs remain for compatibility, they are non-recovering and never return booking data.
   - `checkoutRecoveryStatusService` must return only opaque state (`checking_payment|finalizing|confirmed|needs_review|payment_failed`), `paymentReceived`, `canRetryPayment`, and safe version/timestamps where necessary. Remove `bookingId`, `bookingReference`, guest/PII, payment IDs, hashes, dates, prices from unauthenticated output. Reaching confirmed must not disclose a booking identifier; authenticated success flow/email link remains the way to read booking details.
   - Rate-limit both recovery read and mutation endpoints; uniform not-found for unknown/invalid token and invalid checkoutId; no PII/secrets in errors or logs.
   - `GET /checkout-sessions/:checkoutId` must not expose canonical PI id/hashes/amounts to unauthorized callers; return only the minimum state required by the token holder.
   - Ensure existing recovery UX flag remains default-off; flag does not weaken endpoint auth.

4. **Compatibility/rollout**
   - API + client must ship together for the token/server-issued checkoutId contract (`client/src/pages/ConfirmBooking.jsx`, `client/src/services/api.js`, `client/src/utils/checkoutSessionV2Storage.js`, `client/src/components/booking/CheckoutRecoveryPanel.jsx`).
   - Pre-B1 in-flight sessions without token may be finalized by webhook/worker from stored data; frontend should fail safe to a new checkout, not leak booking data. Confirm no paid session is abandoned without worker/reconciler coverage.

**Affected files (expected):** `server/routes/bookingRoutes.js`, `server/routes/checkoutSessionRouteAdapter.js`, `server/services/bookingQuoteService.js`, `server/services/checkout/finalizePaidCheckout.js`, `server/services/checkout/finalizeIntentService.js`, `server/services/checkout/checkoutSessionService.js`, `server/services/checkout/checkoutRecoveryStatusService.js`, `server/models/CheckoutSession.js`, `server/services/checkout/checkoutSessionSnapshot.js`, `server/services/checkout/commercialStayGuardService.js` (only if snapshot/body checks touch fingerprints), `server/config/validateProductionEnv.js` (new recovery/agent flag validation if added), `server/utils/featureFlags.js`, client files above, and new regression tests.

**Acceptance criteria:**

- Seasonal A-frame quote/PI/finalize all use €150 snapshot; no route call re-prices to €120; PI capture finalizes one booking from persisted snapshot even if request body omits/changes non-authoritative fields.
- Any post-capture mismatch (hash/amount/currency/entity/date/intent) creates durable OPS review and never a second PI/booking; guest receives safe “payment received — needs review” response, not a false payment failure.
- Same session retry/duplicate POST with same PI returns idempotent replay/one booking; superseded PI cannot finalize.
- Unauthorized recovery GET/PUT/status calls reveal no bookingId/reference/PII/payment/price; wrong tokens and unknown IDs are indistinguishable; token never appears in logs/URLs/evidence.
- Existing intentional flows (single cabin, multi-unit A-frame, group/manual reservations, gift voucher full/partial, split/deposit, promo/stay credit, seasonal, discounts) have regression coverage.

**Regression tests:** add `server/scripts/checkoutQuoteAuthority.p1b1.test.cjs` (seasonal all entities; promo/voucher/stay-credit/split/extras parity; V2 POST does not call legacy quote; snapshot-authoritative finalize; mismatch permanent review; replay/superseded), extend `server/scripts/publicAvailabilityPricing.rp4.test.cjs`, `server/scripts/finalizePaidCheckout.batch4.test.cjs`, `server/scripts/checkoutSessionRoutes.test.cjs`, `server/scripts/checkoutRecoveryStatus.batch9.test.cjs`, and add token-auth exposure tests.

---

## 4. Batch B2 — Atomic pre-payment commercial-stay + inventory + concurrency protection

**Goal:** Prevent two concurrent public checkouts (same or different checkoutId) from producing multiple chargeable PaymentIntents for a stay that can only be fulfilled once, before Stripe capture. Reuse existing V2 resource lease/attempt/night-claim architecture.

**Dependencies:** B1 complete/deployed (snapshot authority + safe session contract). Production prerequisites before enabling any gate:

- All required resource-lease/attempt index inventory passes read-only production preflight (`22` existing indexes + the new commercial-stay live unique index specified below = complete inventory); no duplicate blockers.
- Active cabin slug remediation complete (no active cabin missing stable slug) so seasonal/rate-plan/lease resolution cannot fail or mis-key.
- Expiry worker authorization and preflight for `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE` separate; gate remains off until B2 staging/tests prove claim acquisition/release/reclaim.
- Do not create indexes or enable production flags as part of this control file.

**Exact implementation scope:**

1. **Pre-payment commercial-stay guard**
   - Extend `commercialStayGuardService` with a pre-payment check invoked from payment preparation before any PI create/reuse. It must test blocking Bookings (`pending|confirmed|in_house`, non-archived) and active public checkout sessions/claims with the same commercial stay key.
   - Add a live coordination claim on existing `CheckoutResourceAttempt` (not a new payment system): `commercialStayKey` (nullable string) plus partial unique index `checkoutResourceAttempt_commercialStay_live_unique` on `{ commercialStayKey: 1 }` with `{ unique: true, partialFilterExpression: { isLive: true, commercialStayKey: { $type: 'string', $gt: '' } } }`. Include this index in model/preflight/runbooks/tests.
   - `commercialStayKey` derives from normalized guest email + entity type/id + Sofia date-only stay + public direct single-unit boundary. **Exempt** OPS/manual/group reservations and any explicitly modeled future quantity/party booking; never treat different-unit group bookings created through OPS as accidental duplicates. For public direct V2 with no explicit quantity product, same guest + same entity + same dates is one commercial attempt; a concurrent second checkout fails closed with 409 before PI.
   - Repeated calls for the same checkoutId/attempt are idempotent and reuse the same claim/PI; expired/released/terminal attempts free the key; paid/processing attempts never free or supersede the key.

2. **Atomic resource acquisition before PI**
   - Wire the public V2 payment prep path through the existing gated `resourceAttemptOrchestrator` + `checkoutResourceLeaseService` path. Before returning any `clientSecret`/PI, atomically acquire the commercial stay claim and accommodation hold/night claims for an actual eligible unit/cabin (using existing `AccommodationCheckoutLease`/`UnitNightClaim`/`CabinNightClaim` uniqueness; no parallel inventory store).
   - For multi-unit `cabinTypeId`, allocate/hold one eligible unit for the dates (capacity-aware; do not reserve all units); for single `cabinId`, hold exact cabin nights. Preserve facilities/voucher-aware orchestrator behavior where part of the quote snapshot; voucher-only/zero-due paths acquire/validate the same stay claim and inventory before creating a Booking.
   - Verify active lease + backing claims + quote hash + minimum remaining TTL (≥60s) immediately before PI create/reuse. Quote hash change while protected lease is live is rejected unless explicitly superseded through controlled cancellation; no second PI after paid/processing/succeeded.
   - On definitive Stripe rejection known before capture: cancel PI if needed and release exact lease/claims/attempt; on ambiguous create/bind outcome or succeeded payment: retain claims and route to durable finalize/review; never release a paid stay’s inventory or issue a replacement PI automatically.
   - Enable existing hold expiry worker (after separate authorization) to release only expired unpaid holds/claims and clear the commercial key; never expire released/paid/converting records. Record cleanup progress with existing cleanup indexes/backoff.

3. **Finalization integration**
   - Lease-aware `finalizePaidCheckout` path remains responsible for converting claims/hold to the Booking, marking lease paid under exact generation/attempt/hash/booking identity, handling adopted-existing bookings and stale/expired paid sessions. No separate finalize path.
   - Keep resource lease / attempt fences additive and fail closed on missing/wrong indexes or malformed lease. Gate semantics: `CHECKOUT_RESOURCE_LEASE_ENABLED` remains default-off; turning it on is a separate production activation step after preflight and B2 acceptance. If rolled back off, concurrent-protection loss requires simultaneous containment (pause new payment prep) rather than silently accepting unsafe state.

**Affected files (expected):** `server/services/checkout/commercialStayGuardService.js`, `server/services/checkout/checkoutCanonicalPaymentIntentService.js`, `server/services/checkout/resourceAttemptOrchestrator.js`, `server/services/checkout/checkoutResourceLeaseService.js`, `server/services/checkout/checkoutResourceAttemptFenceService.js`, `server/services/checkout/accommodationCheckoutHoldService.js`, `server/models/CheckoutResourceAttempt.js`, `server/scripts/checkoutResourceLeaseProductionIndexPreflight.cjs` (index inventory), `docs/runbooks/checkout-resource-lease-production-indexes.md` (inventory update only; no production mutation), `server/services/checkout/finalizePaidCheckout.js`, `server/routes/checkoutSessionRouteAdapter.js`, `server/routes/bookingRoutes.js`, `server/config/validateProductionEnv.js`, `server/utils/featureFlags.js`, tests.

**Acceptance criteria:**

- Two simultaneous `create-payment-intent` requests with different checkoutIds for same guest/stay/entity: exactly one succeeds/gets a PI; other gets 409 before Stripe create; no second PI exists in Stripe; loser may retry with same winning checkout session.
- Two different guests race for the last A-frame unit: exactly one hold/PI; other 409; night claims/lease authority proves exclusivity; no double booking.
- Expired/abandoned session hold is reclaimed after TTL; released claims cleaned; late webhook for an expired paid session still finalizes via paid override or enters durable review, never double-charges.
- Quote/session refresh cannot mutate snapshot under protected lease or create second PI after paid; known rejection releases cleanly; ambiguous outcome retains resources and routes to review.
- Existing group/manual/multi-unit/inventory/gift-voucher/split flows preserve behavior; test with two legitimate OPS group units remains allowed.
- Production index/slug preflight passes before gate enablement; gate off staged rollout verified.

**Regression tests:** add `server/scripts/checkoutPrepaymentGuard.p1b2.test.cjs` (concurrent checkout IDs, same guest vs different guests, expiry/reclaim, quote refresh protection, paid/ambiguous retention, group exemption, voucher/split/facility combinations, missing-index fail closed), extend `checkoutResourceLease.b8f3.test.cjs`, `checkoutResourceAttemptFence.b8f2a1.test.cjs`, `checkoutResourceFinalization.b8f4.test.cjs`, `accommodationCheckoutHoldFoundation.test.cjs`, `accommodationCheckoutHoldExpiryWorker.test.cjs`, `checkoutResourceLeaseProductionIndexPreflight.test.cjs`, `checkoutSessionRoutes.test.cjs`.

---

## 5. Batch B3 — Terminal payment reconciliation and controlled refund lifecycle

**Goal:** Stop permanent-failure reconciliation loops, give every unbookable captured payment a durable terminal disposition, and provide an idempotent manual refund lifecycle that never mutates the original booking/payment.

**Dependencies:** B1/B2 architecture (snapshot authority, unique PI/booking, lease-aware finalization). Auto-refund remains disabled; B3 adds manual OPS-controlled refund only. B3.0 terminal-state suppression is a required prerequisite for the separate Daniela procedure if no full B3 release is deployed first.

**Exact implementation scope:**

1. **Durable terminal disposition + loop suppression**
   - Add fields/transitions in §2 (`CheckoutSession.paymentDisposition`, `CheckoutFinalizationJob.resolutionStatus`, `PaymentResolutionIssue` status/resolution/refund).
   - `reconcilePaidCheckoutFinalization.inspectPaidCheckoutSubject` / `executeRepair` must first classify terminal issue/session/job state as terminal/no-op; never call `open_manual_review`/upsert/log repeatedly for unchanged `failed_permanent` cases. Existing issue creation/update must be idempotent per state transition (no occurrenceCount bump per poll tick); add age/backoff/cursor if needed.
   - Candidate discovery excludes terminal sessions/issues/jobs and resolved/refunded/void cases; active unresolved cases still surface once and are visible to OPS.
   - `PAYMENT_RECORD_NOT_PAID`/refunded post-finalize handling keeps existing completed-booking resolution behavior; do not re-finalize refunded bookings.
   - No automatic Booking creation for duplicate/superseded/unmapped/conflicting paid PIs; no automatic refund.

2. **Manual orphan refund service**
   - New `server/services/payments/checkoutPaymentRefundService.js` (or clearly named extension under payments) invoked only by authenticated OPS action/script with explicit `actor`, `reason`, `issueId`/`paymentIntentId`, and confirmation; feature flag `CHECKOUT_PAYMENT_REFUND_ENABLED` default **off**, never enabled for automatic/linked-booking refunds.
   - Preconditions: issue/session in `refund_required` (or controlled OPS-approved equivalent), PI/charge belongs to that issue/session, Payment is unlinked and has no Booking by checkoutId/PI, charge is captured/succeeded, amount > 0, remaining refundable ≥ requested, no original linked booking is target. Reject if any link/identity mismatch.
   - Persist the refund intent and deterministic idempotency key (`sha256`/HMAC over issue/paymentIntent/charge/amount/version, stored on issue) **before** calling Stripe, then call `stripe.refunds.create({ charge, amount, reason: 'duplicate', metadata: {...} }, { idempotencyKey })`. If crash/retry, reuse the exact same key; never create a second refund. Handle partial and full refunds; validate total refunded against captured amount.
   - Update provider state from Stripe response/webhook (`charge.refunded`, `refund.created/updated/failed`): Payment status `partial`/`refunded`/failure state; issue `refund_pending`/`refunded`/`refund_failed`; session/job terminal only after verified Stripe success/full expected amount. Definitive failure returns to OPS review with preserved evidence; ambiguous stays pending and is never retried with a new key.
   - OPS action endpoint (auth + finance permission + CSRF/explicit confirm) and audit fields; no refund action for `booking_created`/linked booking. Do not send guest email/customer communication from this service.

**Affected files (expected):** `server/models/CheckoutSession.js`, `server/models/CheckoutFinalizationJob.js`, `server/models/PaymentResolutionIssue.js`, `server/models/Payment.js`, `server/services/checkout/reconcilePaidCheckoutFinalization.js`, `server/services/checkout/checkoutFinalizationJobService.js`, `server/services/payments/checkoutPaymentRefundService.js` (new), `server/routes/ops/modules/paymentsRoutes.js`, `server/services/ops/domain/reservationWriteService.js` only if shared audit helpers needed, `server/services/payments/paidBookingFinalizationObservability.js`, `server/config/validateProductionEnv.js`, `server/utils/featureFlags.js`, OPS client files in B4, tests.

**Acceptance criteria:**

- A permanent duplicate/superseded paid case is recorded once and no longer causes per-tick issue occurrence growth, duplicate ManualReviewItems, or repeated monitor alert events; terminal state is durable and queryable.
- Manual refund of an unlinked duplicate PI produces exactly one Stripe refund, updates Payment/issue/session/job to terminal refunded, preserves original booking/Payment/PI untouched, and never creates a Booking or confirmation email.
- Refund retry after crash/network ambiguity reuses idempotency key and returns same Stripe refund; definitive failure is visible and does not silently retry; partial refund remains tracked; linked-booking refund request is refused.
- Webhook ordering (refund before/after local response, duplicate events, delayed charge.refunded) converges without reopening issue or changing booking.
- No automatic refund path exists; flags default off.

**Regression tests:** add `server/scripts/checkoutTerminalRefund.p1b3.test.cjs` (terminal discovery/exclusion, no repeated occurrence bump, refund idempotency/crash/partial/failure, linked-booking refusal, webhook ordering, original preservation), extend `reconcilePaidCheckoutFinalization.batch7.test.cjs`, `paidCheckoutWebhookSync.batch3.test.cjs`, `checkoutFinalizationWorker.batch5.test.cjs`, `paymentUnlinkedFalseAlertFix.test.cjs`, `paidBookingFinalizationObservability.batch1.test.cjs`, `stripeIngestionGiftVoucherPayment.test.cjs`.

---

## 6. Batch B4 — OPS observability and financial-integrity verification

**Goal:** Make paid booking integrity, terminal dispositions, refunds, and recovery exposure observable/auditable in OPS without log spam or ad-hoc DB edits.

**Dependencies:** B1–B3 data fields/services (can ship read model incrementally, but final acceptance after B3).

**Exact implementation scope:**

1. **Read model + API**
   - Extend `server/services/ops/readModels/paymentsReadModel.js` or add `server/services/ops/readModels/paymentIntegrityReadModel.js` with read-only queries:
     - open `PaymentResolutionIssue` counts by status/issueType/errorCode/stage/age; terminal counts;
     - paid/unfinalized sessions, failed_permanent jobs without terminal resolution, paid unlinked Payments with/without open issue;
     - duplicate captured PIs by `stayFingerprint`/commercialStayKey, one-booking-per-PI/checkout violations, Booking paid amount vs linked Payment amount mismatches;
     - refund requested/pending/failed/succeeded totals and Stripe evidence reconciliation;
     - recovery endpoint exposure invariants (no public booking fields; safe to expose only internal case metadata without secrets/PII where not needed).
   - Wire authenticated finance-module routes in `server/routes/ops/modules/paymentsRoutes.js` (e.g. `/api/ops/payments/integrity`, `/api/ops/payments/integrity/cases`; no raw card/secret fields; bounded pagination). Refund action delegates to B3 service with explicit permission/confirmation/audit.
   - Add read-only CLI/report `server/scripts/verifyPaymentIntegrity.cjs` (disposable/inspection only; never mutates/refunds) that prints redacted summary and exits non-zero on invariant violations; suitable for pre/post deploy checks.

2. **OPS UI**
   - Extend `client/src/pages/ops/OpsPayments.jsx` (and CSS/tests) with a Payment Integrity panel/case list: issue status, safe refs (checkout/payment/PI IDs visible to authorized OPS), age, last error, refund status, original booking link, explicit action only where B3 permits (reason required + confirm dialog). Show terminal states distinctly; never blank unlinked states. Preserve mobile-first/desktop constraints per `AGENTS.md`.

3. **Monitoring/alerting**
   - Update `ops/driftdwells-production/monitor.cjs` and tests to alert on unresolved paid orphans/exposure/refund failures based on state/SLA, not repeated identical log lines; once B3 suppresses loop logs, monitor must remain quiet for terminal cases and still alert on new failures.
   - Ensure structured logs remain redacted (no secrets/PII/tokens); evidence includes actor/reason/IDs only.
   - Add OPS readiness/parity check for payment integrity summary if appropriate (`opsParityChecks.js` / readiness routes); no new parallel alert system.

**Affected files (expected):** `server/services/ops/readModels/paymentsReadModel.js` (or new `paymentIntegrityReadModel.js`), `server/routes/ops/modules/paymentsRoutes.js`, `server/scripts/verifyPaymentIntegrity.cjs` (new), `server/services/payments/paidBookingFinalizationObservability.js`, `ops/driftdwells-production/monitor.cjs`, `ops/driftdwells-production/monitor.test.cjs`, `client/src/pages/ops/OpsPayments.jsx`, `client/src/pages/ops/OpsPayments.css`, `client/src/pages/ops/OpsPayments.test.jsx`, `server/scripts/opsPaymentIntegrity.p1b4.test.cjs` (new), readiness files if extended.

**Acceptance criteria:**

- Authorized OPS can see every paid orphan/duplicate/refund case with terminal vs open state, actor/reason/refund evidence, and original booking linkage; read model matches direct DB/Stripe baseline for Daniela case (after controlled procedure: resolved/refunded duplicate, original booking intact).
- Financial invariant report passes on clean staging and flags injected duplicate/unlinked/refund mismatches; no secrets/PII exposed in OPS/API/logs.
- Reconciler/monitor produces no repeated noise for terminal cases but alerts within SLA on new unresolved failures/refund failures.
- Refund action audit trail is complete and OPS remains canonical.

**Regression tests:** add `server/scripts/opsPaymentIntegrity.p1b4.test.cjs` (read model counts, invariant violations, redaction/auth, audit fields), extend `monitor.test.cjs`, `paymentsReadModel`/OPS route tests, `OpsPayments.test.jsx`, `paymentFlowMonitor.test.cjs`.

---

## 7. Production release gates (all batches)

Release is **blocked** unless every gate passes for the exact candidate SHA(s). No live payment testing; production smoke is read-only. “HTTP 200” or health alone is insufficient.

### 7.1 Local/CI correctness gates

1. All existing checkout/payment suites remain green plus new B1–B4 tests:
   - `server/scripts/publicAvailabilityPricing.rp4.test.cjs`, `checkoutSessionRoutes.test.cjs`, `checkoutSessionFinalizeGuard.test.cjs`, `finalizePaidCheckout.batch4.test.cjs`, `checkoutFinalize.service.test.cjs`, `executeBookingFinalizeWork.test.cjs`, `paidCheckoutWebhookSync.batch3.test.cjs`, `checkoutFinalizationWorker.batch5.test.cjs`, `checkoutFinalizeSideEffects.batch6.test.cjs`, `reconcilePaidCheckoutFinalization.batch7.test.cjs`, `checkoutRecoveryStatus.batch9.test.cjs`, `checkoutResourceLease.b8f3.test.cjs`, `checkoutResourceAttemptFence.b8f2a1.test.cjs`, `checkoutResourceFinalization.b8f4.test.cjs`, `accommodationCheckoutHoldFoundation.test.cjs`, `accommodationCheckoutHoldExpiryWorker.test.cjs`, `checkoutResourceLeaseProductionIndexPreflight.test.cjs`, `paidBookingFinalizationObservability.batch1.test.cjs`, `paymentPrepForensicReproduction.test.cjs`, `paymentPrepProductionBuildE2E.test.cjs`, `paymentUnlinkedFalseAlertFix.test.cjs`, `opsPushPaymentAlertDelivery.test.cjs`, `cancellationPolicyLifecycle.e2e.test.cjs`, `paymentScheduleSp4.test.cjs`, `splitPaymentSp7Lifecycle.test.cjs`, `giftVoucherBatch3PaymentFlow.test.cjs`, `giftVoucherBookingRedemptionLifecycle.test.cjs`.
2. `node scripts/release-safety/run-gate.mjs`, `node scripts/release-safety/run-browser-gate.mjs`, and release-safety unit tests (`scripts/release-safety/*.test.mjs`) pass on the exact compiled `client/dist` and source `.htaccess`.
3. Local reproduction/regression proves seasonal quote/PI/finalize authority for all active rate-plan accommodation keys, and mismatch paths fail closed.

### 7.2 Production-equivalent Apache staging gate (mandatory)

Extend `scripts/release-safety/ci-staging.mjs` + `tests/e2e/release-safety/staging-booking.integration.spec.js` (and evidence validation in `scripts/release-safety/report.mjs`) so the exact compiled frontend behind **Apache 2.4 with production `.htaccess`** (loopback API + isolated Mongo + Stripe test mode/test double; never production/live Stripe) executes **actual booking flows**, not just health/200:

- Search/availability → quote → finalize-intent → create-payment-intent → test-mode confirmation/simulated webhook → actual `POST /api/bookings` finalize → success page/confirmation read model; verify in staging DB/API: exactly one confirmed Booking, one linked Payment, one confirmation delivery state/email outcome, quote total snapshot equals charged amount.
- Seasonal A-frame/winter case with rate plan/promo/voucher/stay-credit/split variants: totals match public quote and persisted snapshot; no legacy re-price.
- Retry/replay same session/PI returns same booking; second checkout same guest/stay is refused pre-PI (no second PI); concurrent different sessions for last unit yield one PI/booking; superseded PI cannot book.
- Paid session where frontend POST is simulated failing/crashing is finalized by worker/reconciler from stored snapshot (no guest retry needed); expired paid session overrides expiry.
- Duplicate/superseded captured PI yields terminal OPS case (no booking), and controlled test-mode refund updates only that duplicate Payment/issue, preserving original booking/Payment; reconciler does not loop or bump issue repeatedly.
- Recovery endpoint auth: missing/wrong token gives no booking/PII/reference; authorized token returns only safe status; token absent from evidence/logs.
- Apache routing/assets/service-worker/payment contract checks pass in the same run; evidence records step/status/DB assertions/redacted IDs and rejects raw secrets/client secrets/HTTP-200-only evidence.
- CI environment guard refuses non-loopback Mongo, production host, or live Stripe key (`assertReleaseCiStagingEnv`).

### 7.3 Production post-deploy smoke

- Use existing read-only `scripts/release-safety/production-smoke.mjs` / app `payment-contract-monitor` (no bookings, PIs, refunds, leads created) to verify health, release SHA, payment contract/capabilities, OPS auth/readiness.
- Post-deploy operational verification for actual functionality is evidenced by the passing Apache staging gate for the exact artifact, plus read-only production invariant report (`verifyPaymentIntegrity.cjs` read-only mode) and PM2/worker provenance/health checks.

### 7.4 Atomic deployment and rollback

Use existing atomic mechanisms; never edit active webroots in place, never auto-delete bookings, never auto-refund during rollback.

- **Preconditions:** approved commits/SHAs, clean artifact inventory, backups/restore point, index preflight complete (B2 indexes + cabin slugs), feature flags documented per batch, ops on-call/evidence capture.
- **API/worker deploy:** package immutable API release; validate manifest/files/no startup DDL/worker startup isolation (`ops/driftdwells-production/package-api-release.cjs`, `deploy-api-guarded.cjs`, `verify-worker-provenance.cjs`, `sync-worker-releases.cjs`), backup current release pointer/env, deploy candidate with new B1–B4 flags still safe/default-off where required, restart guarded PM2 API/workers, verify `DEPLOYED_GIT_SHA`/health/worker roles/contract. Enable flags only one batch at a time after batch acceptance/soak; `CHECKOUT_RESOURCE_LEASE_ENABLED` only after index/slug preflight; refund flag only with explicit OPS enablement; recovery UX remains default-off until separately approved.
- **Frontend deploy:** use verified artifact activation (`scripts/release-safety/activate-production.mjs` / `atomic-production.mjs` + `blue-green.mjs` journal/lock/atomic pointer exchange/shared-asset immutable publishing/asset HTTP hash verification); maintain previous independently verified release as rollback target. On any activation/smoke failure, automatic pointer rollback to previous release must pass rollback smoke before journal removal.
- **Rollback sequence:** stop/disable the affected new flag (B4 read-only first harmless; B3 refund flag off; B2 resource gate off only with simultaneous new-payment-prep containment because protection is lost; B1 avoid rolling back while B2/B3 rely on snapshot authority), restore previous verified API artifact and worker provenance, restore previous frontend pointer via atomic activation/recovery script, verify health/read-only smoke/invariant report. Keep additive fields/indexes; never drop indexes or delete bookings/issues/refund evidence in rollback. In-flight paid work remains recoverable by worker/reconciler; refunds already executed are irreversible and must remain recorded.

---

## 8. Minimum safe production containment

**Current authorization:** none of the following is authorized/executed by this file. These are the minimum safe options for approval. As of 2026-12-18 the separately approved B3.0 terminal reconciliation and Daniela refund are complete (§0.3.1); no B1 containment was activated, payments remain enabled, and production remains on `28aaf006` until a separately approved B1 release.

1. **Preferred no-code containment while B1 is pending:** stop new public card payment preparation at the boundary. Minimal approved combination:
   - Set `CHECKOUT_SESSION_V2=0` on the production API (guarded PM2 env change) so **new** checkout sessions receive `503 CHECKOUT_SESSION_V2_REQUIRED` and no new PaymentIntents are created; **and**
   - Because `shouldUseCheckoutSessionV2ForPaymentPreparation` returns `true` for an already-existing V2 session even when the flag is off, also block `POST /api/bookings/create-payment-intent` at the production edge/Apache (maintenance deny returning 503) for the containment window, or deploy the minimal B1-only hotfix if edge blocking is not approved. This guarantees zero new PaymentIntents for both new and existing unpaid V2 sessions.
   - Keep Stripe webhooks, checkout finalization worker/reconciler, and existing bookings running; Stripe and existing bookings are untouched. This is reversible by restoring the flag/edge rule after B1 validation, but must be explicitly approved because it pauses new online card bookings site-wide (the seasonal mismatch affects all accommodations on the active winter rate plan, not only A-frame).
   - Verify containment: `POST /api/bookings/create-payment-intent` creates no Stripe PIs for new or existing V2 sessions; existing canonical sessions still finalize via snapshot/worker; monitor no longer sees new duplicate cases.
   - Do **not** treat `WINTER_OPERATIONS_ENABLED=0` as containment: it disables winter policy/evidence only, not seasonal RatePlan pricing. Do not disable `MULTI_UNIT_ENABLED` as sole containment: lux-cabin/stone-house are also on the seasonal plan. Do not disable reconciliation/webhooks or delete/refund cases as containment.
2. **After B1 release:** restore online payment prep only after B1 acceptance + staging gate; keep B2 resource gate off only if capacity/concurrency risk is accepted; preferred remediation path is B1 then B2/B3/B4 in order. If B1 cannot ship promptly, keep containment active.
3. **Existing affected cases:** keep Daniela second PI/Payment/issue untouched until the controlled procedure below is approved; do not resolve MRI manually, do not link second PI, do not send customer communications, do not use S0 recovery CLI.

---

## 9. Daniela immediate controlled refund procedure (separate from full remediation release)

**Objective:** Refund only the duplicate orphan capture `ch_3UmrjYITK7w1tlgb0mC01fus` / `pi_3UmrjYITK7w1tlgb0fBODIpN` (€150) and terminalize its OPS case without changing or re-confirming the original booking `6b210386f4e382b4714c62d0`, original PI `pi_3UmrcKITK7w1tlgb15vYy3k3`, or original Payment `6b21037b32c4ce52c5d9c9c3`.

**Execution record (2026-12-18):** this procedure was executed under the separately approved B3.0 production closure. The duplicate charge was refunded exactly `15000` EUR and terminalized; the original booking/Payment/charge were preserved. Final evidence is in §0.3.1. The steps below remain the historical procedure of record.

**Prerequisites / authority:** explicit written approval naming exact IDs/amount; no customer communication; refund uses Stripe live action only when approved (do not execute from this control file). Full B1–B4 release is not required, but **before refunding** one of the following terminal-suppression mechanisms must be active and verified for this case:

- **Preferred:** deploy the minimal B3.0 terminal-disposition subset (reconciler honors `CheckoutSession.paymentDisposition` / issue terminal status and excludes terminal cases; no auto-refund), or
- **Bounded approved alternative:** with explicit operator approval, temporarily stop the paid-checkout reconciler for this case’s window and document restart; not preferred because it affects global reconciliation.

Without either, refunding alone leaves the second paid/open session and failed_permanent job selected by reconciler every tick, reopening issue/alerts.

**Procedure (read-only checks first, in order):**

1. **Snapshot evidence (read-only):** capture Stripe PI/charge status/amount/refunded; first/second sessions, Payments, Booking, job, issue/MRI, occurrenceCount; verify first booking `confirmed`, first Payment linked/paid €150, first email sent, first charge amount_refunded 0; verify second PI succeeded/captured €150/refunded 0, second Payment unlinked/paid, no Booking by second checkoutId/PI, second session paid/open, job failed_permanent `DUPLICATE_STAY_CONFLICT`, issue/MRI open. Stop if any mismatch.
2. **Enable/verify terminal suppression:** confirm reconciler no longer mutates/logs this PI; record suppression mechanism/version.
3. **Record OPS decision:** actor, reason (“duplicate capture from seasonal quote/POST finalize amount mismatch; original booking preserved”), target PI/charge/Payment/issue IDs, exact amount €150, idempotency key `p1-daniela-duplicate-refund:pi_3UmrjYITK7w1tlgb0fBODIpN:v1`; set issue/session/job to `refund_pending`/terminal-pending atomically per B3 §5.2.
4. **Execute exact-target refund:** call Stripe refund on `ch_3UmrjYITK7w1tlgb0mC01fus` only, amount `15000` EUR, reason `duplicate`, metadata naming issue/session/PI, with the fixed idempotency key. Never target `pi_3UmrcKITK7w1tlgb15vYy3k3`/`ch_3UmrcKITK7w1tlgb1ESHNbs7`; never create a new PI; never capture/cancel original. If network/crash ambiguous, retry only with same idempotency key after checking Stripe refund state.
5. **Confirm and terminalize:** verify Stripe refund succeeded, charge `amount_refunded=15000`; preserve Stripe refund ID/evidence in issue; update second Payment to `refunded` (unlinked), issue to `resolved/refunded`, MRI to resolved (with evidence/note), second session/job to terminal `refunded` disposition; keep original booking/Payment/PI untouched; do not send email.
6. **Post-verification:** first booking remains confirmed with linked paid Payment €150/refunded 0; second Payment refunded/unlinked/no Booking; issue terminal, occurrenceCount stable, reconciler classifies terminal no-op, monitor quiet; invariant report shows duplicate resolved. If any step fails after refund, preserve evidence and escalate OPS; never touch original booking/payment or issue a second refund.

**Rollback:** Stripe refunds cannot be undone implicitly; rollback only stops/restores local suppression/flags and corrects OPS records with new audit evidence. Never refund original or delete bookings/issues.

---

## 10. Explicit non-goals / approval boundary

- No implementation code, commits, pushes, merges, deployments, migrations, refunds, production flag changes, or customer communications are performed/authorized by this file.
- No parallel payment or inventory system; reuse V2 CheckoutSession, PaymentIntent, finalization job, resource lease/night claims, Payment/OPS issue/manual review.
- No automatic refunds or automatic replacement PaymentIntents; no silent suppression of failures/emails; no invented guest/legal data.
- Preserve all intentional multi-unit, group/manual reservation, gift voucher, deposit/split payment, seasonal pricing, discount, and stay-credit behavior.
- Separate unresolved business/ops items remain separate: 38 winter policy identities, group access manual task, iCal Airbnb confirmation, draft PR `#95`.

**Approval required for:** (1) B1–B4 implementation sequence and any doc/code edits; (2) containment action if chosen; (3) production index/data remediation and flag enablement; (4) Daniela refund procedure execution; (5) atomic deployment/rollback. Stop here for approval.
