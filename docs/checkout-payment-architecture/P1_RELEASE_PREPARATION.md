# P1 Remediation — Release Preparation and Integration Order

**Status:** PROPOSAL — no merge/deploy/refund without explicit approval. Production payments remain enabled; read-only monitoring continues.

## 1. Integration order

| Step | PR | Content | Dependencies | Deploy effect |
|---|---|---|---|---|
| 1 | **#101** (B1) | Snapshot authority + recovery-token checkout; contract `checkout-payment-v2-recovery-2` | — | Fixes the seasonal quote/PI mismatch (root cause). Client + API ship together. |
| 2 | **#103** (OPS) | Provenance checker asserts hold-expiry flag `0` + correction runbook | — (independent) | Surfacing only; the actual worker disable is a gated OPS action. |
| 3 | **#102** (B3.0) | Terminal reconciliation + verified refund targeting | — (independent of B1, additive) | Stops the Daniela `occurrenceCount` loop; enables the controlled refund. |
| 4 | B2 (partial) | `commercialStayKey` claim + `deriveCommercialStayKey` + guard test | B1 | No-op until `CHECKOUT_RESOURCE_LEASE_ENABLED=1` (still off). |
| 5 | Baseline defect resolution | Fix fixture defects (slugless test cabins) + batch-owned application defects | — | Test-only. |

**Recommended order:** merge B1 → deploy B1 (client+API) → merge/deploy B3.0 → terminalize + controlled-refund Daniela → execute OPS worker correction → complete B2 → merge/deploy B2 with the gate off.

## 2. Remaining baseline defects (payment-related)

**Fixture defects — fix is identified and non-weakening (add `slug` to the test cabin):**
- `bookingCreateV2Finalize.test.cjs` (1/10) — `createCabin()` lacks `slug` → `buildQuote` returns NaN `totalPrice`. Fix: add `slug: 'v2-finalize-cabin'`.
- `paymentPrepForensicReproduction.test.cjs` (1/3) — cabin lacks a stable slug → seasonal resolution 500. Fix: add `slug`.

**Application defects — batch-owned (not weakening tests, not resolved in this round):**
- `checkoutResourceLease.b8f3` (6/45), `checkoutResourceFinalization.b8f4` (45/94) — B8F3/B8F4 resource lease/finalization (incomplete, gate-off).
- `finalizeIntent.batch2` (21/33) — finalize-intent batch2.
- `paidBookingFinalizationObservability.batch1` (17/19) — duplicate-event dedupe / unlinked classification (the secondary occurrenceCount source).
- split/deposit: `paymentScheduleSp4` (24/26), `splitPaymentSp7Lifecycle` (10/12), `splitPaymentSp5Choice` (3/5), `checkoutCanonicalPaymentIntent` split-offer (29/30).
- voucher/promo: `promoVoucherPaymentIntentHotfix` (1/5), `voucherRedemptionFinalizeAlignment` (0/5).
- `winterVillageCommercialCatalog` (5/9).

Client (pre-existing, out of scope): `OpsRatePlans` (1), `ratePlanFormUtils` (1), `OpsProductVisualCoverage` (1), `validate-media-assets` (runner mismatch).

## 3. Release gates (per control §7)

1. **§7.1 Local/CI correctness** — B1 staging gate (6/6), B3.0 suites (14/14), release-safety suites green; the remaining baseline application defects above are recorded blockers for their batches.
2. **§7.2 Apache staging gate** — compiled-browser `ci-staging.mjs` 6/6, evidence clean (24 checks, `checkout-payment-v2-recovery-2`).
3. **§7.3 Production smoke** — read-only `production-smoke.mjs` + `payment-contract-monitor` (no mutations).
4. **§7.4 Atomic deployment** — API + frontend cutover with `deploy-api-guarded.cjs` (enforces contract version) and `deploy-frontend-safe` (enforces payment flags); rollback = re-point to prior release SHA + revert the two flags (`FINALIZE_INTENT_PERSIST`/`FINALIZE_INTENT_REQUIRED_FOR_PI`/`CHECKOUT_SESSION_V2`), all gated on the accepted audit.

## 4. Daniela refund (blocked on B3.0 merge + terminalization)

1. Merge #102. 2. Run `terminalizeDuplicateCheckout.cjs --dry-run` against `pi_3UmrjY…`. 3. `--execute` (atomic, verified). 4. Confirm `occurrenceCount` stops. 5. Manual idempotent exact-target refund of `ch_3UmrjY…` (€150). 6. Verify original booking `6b210386…`/charge `ch_3UmrcK…` untouched. **No automatic refunds.**
