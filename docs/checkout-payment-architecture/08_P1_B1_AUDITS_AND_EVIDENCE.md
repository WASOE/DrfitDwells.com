# P1 B1 — Independent Audits and Test Evidence

**Status:** Record of the two independent audits of Batch B1 plus the test evidence.  
**Parent control:** `docs/checkout-payment-architecture/05_P1_CHECKOUT_REMEDIATION_CONTROL.md`  
**Branch:** `fix/p1-b1-authoritative-checkout` (baseline `cb1b11e3ad7d35e4190c148217fa1f520041894d`)

---

## 1. First independent audit — verdict: CORRECTIONS REQUIRED

The first audit reviewed the original (pre-correction) B1 implementation and returned **CORRECTIONS REQUIRED**. Its findings drove the correction round. Summarized (the full transcript was delivered in-session; this is the durable record):

| # | Severity | Finding | Correction delivered |
|---|---|---|---|
| 1 | P0 | Axios recovery-token interceptor wrapped the request body in `String(config.data)`, so object-payload requests never carried `X-Checkout-Recovery-Token`. | `client/src/services/api.js` attaches the header unconditionally on object payloads. |
| 2 | P0 | Checkout token storage was not isolated to the matching `checkoutId`; a stale token could carry across sessions. | `checkoutSessionV2Storage.js` preserves the token only when the stored `checkoutId` matches. |
| 3 | P1 | Payment contract version not incremented after behavior change; deployment verification gates still pinned to the old version. | Bumped to `checkout-payment-v2-recovery-2` and updated all 26 references. |
| 4 | P1 | No safe compatibility path for pre-B1 in-flight sessions / previously issued PaymentIntents; a returning guest risked a duplicate PI/charge. | Legacy `POST /checkout-sessions/:checkoutId/recovery-token` claim endpoint + client claim flow + "never blindly restart" blocking. |
| 5 | P1 | Recovery UX was gated behind a disabled flag (`CHECKOUT_RECOVERY_UX`/`VITE_CHECKOUT_RECOVERY_UX`), so the truthful post-payment safety was not live. | Recovery helpers made flag-independent; panel `confirmed` phase discloses no booking id. |
| 6 | P1 | Staging gate depended on an external stripe-mock (docker/`gh` binary) that hung; no compiled-browser checkout flow actually executed. | Deterministic loopback `stripe-mock-local.mjs` + async Playwright; 6 compiled-browser staging tests. |
| 7 | P2 | Baseline test failures not investigated/classified. | 13 server + 4 client pre-existing failures classified (fixture vs application defect); none are B1 regressions. |
| 8 | P2 | Production worker-config drift not documented. | `06_P1_OPS_WORKER_CONFIG_CORRECTION.md`. |
| 9 | P2 | No separate Daniela terminal-reconciliation spec. | `07_B3_0_EMERGENCY_TERMINAL_RECONCILIATION.md`. |

## 2. Second independent audit — verdict: ACCEPTED

Full read-only re-audit of the corrected implementation. Method: re-read every diff, re-ran the staging gate and all B1 suites, wrote and removed a throwaway cross-session security test, and re-verified the baseline failure counts against the clean baseline worktree.

### 2.1 Findings

1. **Prior P0/P1/P2 corrections** — all independently re-verified (interceptor, token isolation, contract version, V2-finalize-before-legacy-quote, legacy claim, truthful UX, staging gate).
2. **Legacy claim endpoint security** — unauthorized acquisition (wrong PI → uniform 404), cross-session (token bound per session, `timingSafeEqual` SHA-256), and replay (once-only atomic `findOneAndUpdate`) are all enforced. One non-blocking recommendation: add guest-email as a second factor.
3. **Token isolation/transmission** — verified at code level and via `api.test.js` + the compiled-browser staging test.
4. **Staging gate** — re-ran: 6/6 pass; webhook is real HMAC-SHA256-signed; the mock does not conceal B1 defects. Minor observation: the mock does not enforce Stripe's amount/currency/metadata constraints (mitigated by unit tests).
5. **Contract version / deployment / rollback / recovery** — version enforced in all gates; changes additive and rollback-safe; "never blindly restart" verified.
6. **47-file review** — all in-scope, no unnecessary complexity, no regressions; test diffs strengthen (not weaken) assertions.
7. **Baseline failures** — all 13 server + 4 client suites fail identically at baseline; classified as fixture vs application defects (see §4). No B1 regressions, no waivers.
8. **Financial invariants + truthful recovery** — staging DB assertions confirm I1/I2/I4/I8/I10; recovery panel `confirmed` is identifier-free.

### 2.2 Verdicts

- **B1: ACCEPT** (2 non-blocking recommendations — see §5).
- **06 OPS worker-config correction: ACCEPT** (critical drift correctly identified).
- **07 B3.0 spec: ACCEPT** (reconciler-loop mechanism verified in code; refund-independence conclusion sound).

## 3. Test evidence

### 3.1 Apache/Playwright compiled-browser staging gate (6/6)
`node scripts/release-safety/ci-staging.mjs` → **6 passed** (20.3s). `staging-evidence.json`: 24 checks all `true`, `paymentContractVersion: checkout-payment-v2-recovery-2`, no secrets/token/client-secret.

Steps: (1) search/quote/capabilities/voucher/seasonal snapshot; (2) server-authoritative token bootstrap → finalize-intent → signed paid webhook → actual `POST /api/bookings` finalize → replay + recovery-auth uniformity; (3) compiled-browser server-issued identity + recovery-token header on existing-session sync; (4) compiled-browser truthful recovery panel → `confirmed` without booking id; (5) pre-B1 legacy claim + legacy paid finalize; (6) checkout navigation stays on the isolated origin.

### 3.2 Server suites (all green)
- `checkoutQuoteAuthority.p1b1.test.cjs` — 13/13
- `checkoutSessionRoutes.test.cjs` — 13/13
- `checkoutRecoveryStatus.batch9.test.cjs` — 13/13
- `paymentContractRuntime.test.cjs` — 3/3
- `paymentContractMonitor.test.cjs` — 4/4; `paymentFlowMonitor.test.cjs` — 19/19
- `giftVoucherBatch7BookingRedemption.test.cjs` — 18/18; `giftVoucherBookingRedemptionLifecycle.test.cjs` — 21/21
- release-safety: `deploy-api-guarded.test.cjs` 59/59, `production-artifact.test.mjs` 52/52, `production-smoke.test.mjs` 9/9, `deploy-frontend-safe.test.mjs` 40/40, `verifyCheckoutPaymentPrepBuild.test.mjs` 6/6

### 3.3 Client suites (all green)
`api.test.js` (3), `checkoutSessionV2Storage.test.js` (14), `checkoutRecoveryUx.batch9.test.jsx` (12), `checkoutCapabilityHandshake.test.js` (5), `ConfirmBooking.v2Render.test.jsx` (16) — 50/50. Full client run: 1473 passed; only the 4 pre-existing out-of-scope failures remain (§4.2).

### 3.4 Security test (throwaway, removed after run)
Cross-session isolation, unauthorized acquisition, and claim replay were independently exercised against the real service with `mongodb-memory-server`. Result: **AUDIT-PASS** (all three properties enforced).

## 4. Release blockers (pre-existing baseline defects — NOT B1 regressions)

### 4.1 Server suites (fail identically at `cb1b11e3`)

**Fixture defects** (stale/broken test setup, not application bugs):
| Suite | Count | Root cause |
|---|---|---|
| `paymentPrepForensicReproduction.test.cjs` | 1/3 | Cabin created without a stable slug → seasonal resolution 500 (test expects 409) |
| `bookingCreateV2Finalize.test.cjs` | 1/10 | Cabin created without a slug → `buildQuote` returns NaN `totalPrice` |

**Application defects** (incomplete/separate workstreams, out of B1 scope):
| Suite | Count | Owning batch/workstream |
|---|---|---|
| `checkoutResourceLease.b8f3.test.cjs` | 6/45 | B8F3 resource lease (unreleased) |
| `checkoutResourceFinalization.b8f4.test.cjs` | 45/94 | B8F4 resource finalization (unreleased) |
| `finalizeIntent.batch2.test.cjs` | 21/33 | finalize-intent batch2 |
| `paymentScheduleSp4.test.cjs` | 24/26 | split/deposit Sp4 |
| `splitPaymentSp7Lifecycle.test.cjs` | 10/12 | split/deposit Sp7 |
| `splitPaymentSp5Choice.test.cjs` | 3/5 | split/deposit Sp5 |
| `checkoutCanonicalPaymentIntent.service.test.cjs` | 29/30 | split-offer in gate-off mode |
| `promoVoucherPaymentIntentHotfix.test.cjs` | 1/5 | voucher/promo stale-PI hotfix |
| `voucherRedemptionFinalizeAlignment.test.cjs` | 0/5 | voucher finalize alignment |
| `winterVillageCommercialCatalog.test.cjs` | 5/9 | winter commercial catalog |
| `paidBookingFinalizationObservability.batch1.test.cjs` | 17/19 | B3.0 duplicate-event dedupe / unlinked classification (the Daniela loop) |

### 4.2 Client suites (pre-existing, out of scope)
- `OpsRatePlans.test.jsx` (1) + `ratePlanFormUtils.test.js` (1) — source legitimately added `paymentTermCode`/`paymentTermVersion`; tests assert the old shape.
- `OpsProductVisualCoverage.test.js` (1) — OPS nav grew 23 → 28.
- `validate-media-assets.test.mjs` — a node:test file picked up by the vitest runner.

## 5. Non-blocking security recommendations

1. **Legacy claim endpoint**: currently authorizes on `checkoutId` + exact canonical `paymentIntentId` only. Low practical risk (PI id is high-entropy, endpoint rate-limited, once-only, token bound per-session, and the token's blast radius is limited to opaque status + finalizing the guest's own already-paid PI). Recommend adding the guest email as a second factor.
2. **`stripe-mock-local.mjs`**: does not enforce Stripe's amount=integer / currency / metadata constraints (mitigated by unit tests asserting exact params). Recommend fail-closed validation.
3. **`GET /checkout-sessions/:checkoutId`** (pre-existing, B1 added the token requirement): returns internal fields (`stayFingerprint`, `replayFingerprint`, `finalizeIntentHash`) beyond §3.3 "minimum state". Recommend trimming the client-facing response.
