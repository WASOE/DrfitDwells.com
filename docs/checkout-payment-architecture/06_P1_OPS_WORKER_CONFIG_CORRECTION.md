# P1 OPS Correction Proposal — Production Worker Configuration Drift

**Status:** PROPOSAL (read-only). No production mutation is performed or authorized by this document. OPS is the canonical system of record for review/approval.

**Parent control:** `docs/checkout-payment-architecture/05_P1_CHECKOUT_REMEDIATION_CONTROL.md`  
**Date:** 2026-12-16

---

## 1. Purpose

Record and correct a configuration drift between the declared production worker configuration, the locked control-file baseline, and the observed production runtime. The drift was surfaced during the B1 correction round and is **outside** the B1 application-code scope, so it is documented here as a separate OPS correction.

## 2. Observed discrepancies

| Worker / flag | `ecosystem.config.cjs` (declared) | Control-file baseline (§0.2) | Production runtime (observed) | Drift? |
|---|---|---|---|---|
| `driftdwells-checkout-finalization-worker` → `FINALIZE_JOB_EXECUTE` | `env_production = '1'` | "absent/unset (default-off)" | `'1'` | Yes — control baseline stale |
| `driftdwells-accommodation-hold-expiry-worker` → `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE` | `env_production = '0'` ("Disabled until production index ensure + explicit ops enablement") | "unset/0" + "separate authorization" | `'1'` | **Yes — critical, undeclared enablement** |
| Production capabilities → `frontendRelease` / `frontendReleaseHint` | — | — | `null` | Yes — provenance gap |

### 2.1 `FINALIZE_JOB_EXECUTE` (finalize worker)

Production runs the finalize worker with `FINALIZE_JOB_EXECUTE='1'`, which is the **intended** state: `ops/driftdwells-production/verify-worker-provenance.cjs` requires `expectedFlags: { FINALIZE_JOB_EXECUTE: '1' }` for the `finalize` role, and `ecosystem.config.cjs` `env_production` sets `'1'`.

The control-file §0.2 baseline lists `FINALIZE_JOB_EXECUTE` under "Absent/unset (default-off)", which is **stale**. No runtime change is required; the control-file baseline should be corrected to reflect that the finalize worker is enabled in production (`FINALIZE_JOB_EXECUTE='1'`, `FINALIZE_WORKER_SEND_CONFIRMATION='0'`).

### 2.2 `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE` (hold-expiry worker) — CRITICAL

Production runs the accommodation hold-expiry worker with `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE='1'`, but:

1. `ecosystem.config.cjs` `env_production` declares `'0'` with the explicit comment "Disabled until production index ensure + explicit ops enablement".
2. The control-file §0.2 baseline states the expiry worker requires "separate authorization" and that `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE` is unset/0.
3. `verify-worker-provenance.cjs` defines the `hold-expiry` role with `expectedFlags: {}`, so this drift is **not detected** by the existing provenance check.
4. The resource lease / payment gate (`CHECKOUT_RESOURCE_LEASE_ENABLED`) is default-off (control §0.2). The expiry worker should not be executing expiry while the gate that acquires holds is off and the production cleanup index (`docs/runbooks/accommodation-checkout-lease-cleanup-index.md`) has not been confirmed by OPS.

**Recommended correction (requires OPS review/approval; not executed here):**

- Confirm whether the `'1'` was applied by an approved enablement. If not, set the production hold-expiry worker back to `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE='0'` (clean stop; the worker exits `0`/`78` per `ecosystem.config.cjs` `stop_exit_codes`).
- Add `expectedFlags: { ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE: '0' }` to the `hold-expiry` role in `verify-worker-provenance.cjs` (and its test) so future drift fails the provenance check (exit 2).
- Do **not** enable `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE='1'` until the B2 production index/slug preflight and explicit enablement are approved.

### 2.3 `frontendRelease` / `frontendReleaseHint` null

Production capabilities report `frontendRelease` and `frontendReleaseHint` as `null`, while the B1 staging build sets `VITE_FRONTEND_RELEASE=worktree-b1` and the payment contract surfaces `frontendRelease`. This is an observability/provenance gap: the deployed frontend release is not being surfaced to the capabilities/contract output used by release gates.

**Recommended correction:** populate `frontendRelease` (and a hint) from the deployed frontend artifact (`/home/illoc/releases/frontend/...` SHA or `VITE_FRONTEND_RELEASE` compile-time value) in the capabilities/contract path, and record it in the production monitor/readiness checks.

## 3. What this proposal does not do

- No flag change, no worker restart, no index creation, no DB edit, no refund.
- No change to the locked control-file gates (B1–B4 remain gated by §7).
- No B2 enablement of the resource-lease/hold-expiry gate.

## 4. Open questions for OPS

1. Was `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE='1'` applied by an approved change? (If yes, the control-file baseline and `ecosystem.config.cjs` must be updated to match; if no, it is an undeclared enablement to be reverted.)
2. Is the production hold-expiry worker actively releasing any `AccommodationCheckoutLease` / night-claim records today (given `CHECKOUT_RESOURCE_LEASE_ENABLED` is off), or is it a no-op?
3. Should `verify-worker-provenance.cjs` be extended to assert `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE` and `FINALIZE_WORKER_SEND_CONFIRMATION`?
