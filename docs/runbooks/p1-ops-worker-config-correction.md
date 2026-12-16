# P1 OPS — Worker Configuration Correction Procedure (runbook)

**Status:** PROPOSED CORRECTION PROCEDURE — no production configuration change is authorized or performed by this document. OPS is the canonical system of record for review/approval.

**Parent:** `docs/checkout-payment-architecture/06_P1_OPS_WORKER_CONFIG_CORRECTION.md` (B1 PR #101) and `docs/checkout-payment-architecture/05_P1_CHECKOUT_REMEDIATION_CONTROL.md` §0.2.

---

## 1. Investigation findings (completed)

Three discrepancies were identified during the B1 correction round:

| # | Item | Declared | Observed production | Verdict |
|---|---|---|---|---|
| 1 | `driftdwells-accommodation-hold-expiry-worker` → `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE` | `ecosystem.config.cjs` `env_production='0'` ("Disabled until production index ensure + explicit ops enablement") | **`1`** | **Critical undeclared enablement** |
| 2 | `driftdwells-checkout-finalization-worker` → `FINALIZE_JOB_EXECUTE` | `ecosystem.config.cjs` `env_production='1'` | `1` | Intended (control §0.2 baseline is stale) |
| 3 | Production capabilities → `frontendRelease` / `frontendReleaseHint` | — | `null` | Provenance gap |

### 1.1 Provenance-checker gap (root cause of undetected drift)

`ops/driftdwells-production/verify-worker-provenance.cjs` defines the `hold-expiry` role with `expectedFlags: {}`, so the drift checker does **not** assert `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE`. The `finalize` role correctly asserts `FINALIZE_JOB_EXECUTE: '1'`. The fix is to add `expectedFlags: { ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE: '0' }` to the `hold-expiry` role (and a matching test case).

### 1.2 Index preflight requirement

The expiry worker must **not** execute until the released-cleanup index `accommodationCheckoutLease_released_cleanup_v2` is proven by the read-only preflight (`server/scripts/accommodationCheckoutLeaseIndexPreflight.cjs`, classification `MATCH`, exit `0`). See `docs/runbooks/accommodation-checkout-lease-cleanup-index.md`.

---

## 2. Exact correction procedure (to be executed by OPS, after approval)

### Step 0 — Confirm current state (read-only)

```bash
# Confirm the drift is still present and capture evidence:
pm2 jlist | node -e '
  const a = JSON.parse(require("fs").readFileSync(0,"utf8"));
  for (const app of a) {
    const n = app.name || "";
    const e = app.pm2_env || {};
    if (/hold-expiry|finalize-worker/.test(n)) {
      console.log(n, "status="+e.status,
        "ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE="+e.ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE,
        "FINALIZE_JOB_EXECUTE="+e.FINALIZE_JOB_EXECUTE,
        "pm_exec_path="+e.pm_exec_path);
    }
  }
'
```

### Step 1 — Read-only index preflight (authorization-gated, no mutation)

```bash
# Requires operator-confirmed MongoDB URI. Exits 0 only on MATCH; 2 = ABSENT; 78 = conflict/failure.
ACCOMMODATION_CHECKOUT_INDEX_PREFLIGHT_EXECUTE=1 \
MONGODB_URI='<operator-confirmed-uri>' \
node server/scripts/accommodationCheckoutLeaseIndexPreflight.cjs
```

Stop if the preflight returns anything other than `MATCH`/exit `0`. Do **not** enable the worker without the index.

### Step 2 — Disable the hold-expiry worker execute flag (the critical correction)

The worker must be stopped/disabled regardless of Step 1 outcome, because the observed `'1'` is undeclared.

```bash
# Preferred: restart the worker from the ecosystem config (declares env_production '0').
pm2 stop driftdwells-accommodation-hold-expiry-worker
pm2 restart driftdwells-accommodation-hold-expiry-worker --env production

# Verify the flag is now '0' (or unset):
pm2 jlist | node -e '
  const a = JSON.parse(require("fs").readFileSync(0,"utf8"));
  const w = a.find(x => /hold-expiry/.test(x.name||""));
  console.log("ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE =",
    w && w.pm2_env ? (w.pm2_env.ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE ?? "(unset)") : "(worker missing)");
'
```

If the flag persists as `1` (e.g., it was injected outside the ecosystem config), set it explicitly:

```bash
pm2 set driftdwells-accommodation-hold-expiry-worker ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE 0
pm2 restart driftdwells-accommodation-hold-expiry-worker
```

Confirm the worker enters the clean-stop path (`stop_exit_codes: [0, 78]`) and does **not** auto-restart into execution.

### Step 3 — Close the provenance-checker gap (repo change, separate PR)

Edit `ops/driftdwells-production/verify-worker-provenance.cjs`: change the `hold-expiry` role `expectedFlags` from `{}` to `{ ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE: '0' }`.

Add a test case to `ops/driftdwells-production/verify-worker-provenance.test.cjs` that flags a `hold-expiry` worker whose `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE` is `'1'` (`WORKER_FLAG_MISMATCH`).

### Step 4 — Correct the stale control baseline (documentation only)

Update `05_P1_CHECKOUT_REMEDIATION_CONTROL.md` §0.2: move `FINALIZE_JOB_EXECUTE` out of "Absent/unset (default-off)" into "Present and enabled" (the finalize worker is intentionally `FINALIZE_JOB_EXECUTE='1'`), and keep `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE` explicitly `unset/0` until the index preflight + explicit enablement.

### Step 5 — `frontendRelease` / `frontendReleaseHint` provenance (observability)

Populate `frontendRelease` (and a hint) in the production capabilities/contract path from the deployed frontend artifact (`/home/illoc/releases/frontend/...` SHA or the `VITE_FRONTEND_RELEASE` compile-time value), and surface it in `payment-contract-monitor`/readiness. This is an observability improvement, not a gate change.

---

## 3. Stop conditions (do not proceed past any of these)

- Index preflight is not `MATCH`/exit `0` — do **not** enable the expiry worker, and keep it disabled.
- Public gate `CHECKOUT_RESOURCE_LEASE_ENABLED` is not unset/`0` — do **not** touch the expiry worker until the gate is off.
- The observed `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE='1'` was authorized by an approved change — then instead of disabling, reconcile `ecosystem.config.cjs` + the control baseline + the provenance checker to document the enabled state (and its required index/authorization evidence).

## 4. Out of scope (unchanged by this procedure)

No flag change, index creation, worker restart, or refund is performed by this document itself; all actions are read-only until OPS approval. The resource-lease/expiry gate remains off pending the B2 batch.
