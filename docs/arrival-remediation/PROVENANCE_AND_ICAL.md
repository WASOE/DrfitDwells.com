# Worker provenance, configuration drift and iCal verification

Date: 9 December 2026
Read-only investigation. No worker was restarted or repinned by this work.

## What was verified

### API

- Live release `1f62b132f9a9701b837e8911b21e56292ac0b920`.
- The packaged manifest matches the Git commit for all 1,073 files.
- No `.git` directory in the live API release.
- Live health reports the same release and a connected database.

### Worker releases observed

| Role | Executable release | Release SHA marker | Note |
|---|---|---|---|
| confirmation | `arrival-automation-worker-2a47276c…` | `2a47276c…` | correct guest-wide arrival flags absent; confirmation enabled |
| arrival | `arrival-automation-worker-2a47276c…` | `2a47276c…` | guest-wide flags correct; worker ticking |
| finalize | `paid-checkout-race-2778b8bb…` | `2778b8bb…` | **older than the API**; missing policy-evidence commits |
| paid reconciler | `payment-recovery-9731d3ed…` | `9731d3ed…` | reconcile file matches API; finalize file older |
| ops push | `ops-push-age-guard-5ebc51aa…` | short SHA | ticking; no new demand in window |
| build enquiry | `build-enquiry-7d24458…` | `7d24458…` | carries inert legacy GMA flags |
| cabin priority | `cabin-welcome-45f5951…` | short SHA | no fresh send evidence |
| corporate gift | `wishlist-verification-01d-20261114…` | candidate | no fresh send evidence |
| hold expiry | `/home/illoc/apps/driftdwells-booking-portal` | none | **source-repo pin, not a versioned release** |
| split collection | `/home/illoc/apps/driftdwells-booking-portal` | none | **source-repo pin, not a versioned release** |

The source repo is at `d219d708` (18 Oct) with uncommitted local edits,
including `server/server.js`, chat files and ops scripts. The two workers above
therefore do not run a reproducible release.

### Configuration drift

- Arrival worker: `ARRIVAL_EMAIL_V2=1`, `ARRIVAL_AUTOMATION_V2=1`,
  `ARRIVAL_AUTOMATION_WORKER_MODE=1`,
  `ARRIVAL_AUTOMATION_WORKER_ALLOW_ALL_GUESTS=1`, empty allowlist,
  `MESSAGE_SCHEDULER_WORKER_ENABLED=1`, dispatcher/orchestrator 0. Correct.
- Confirmation worker: arrival flags 0, confirmation delivery enabled. Correct.
- Finalize worker: `FINALIZE_JOB_EXECUTE=1`. Correct.
- Build-enquiry worker: `MESSAGE_DISPATCHER_ENABLED=1` and
  `MESSAGE_ORCHESTRATOR_ENABLED=1` are present. The build-enquiry script does
  not start GMA and its logs show only its own ticks, so the flags are inert,
  but they violate the intended per-worker isolation and must be removed.
- The 8 December worker re-creation used explicit environment variables from an
  `ai-audit` session. It re-created workers from mixed pinned releases. It did
  not change worker code, but it is an undocumented topology event.

### iCal / channel sync

- Three `CabinChannelSyncState` rows were last synced 18 November 2026.
- `OPS_ICAL_SYNC_SCHEDULER_ENABLED` is off on the API, and no separate iCal
  worker was observed.
- Whether external feeds are intentionally retired is a business decision. If
  they are still expected, the stale imports are an availability risk.

## Tools added

- `ops/driftdwells-production/verify-worker-provenance.cjs` — read-only PM2
  role/release/flag check. Exit 2 on drift.
- `server/scripts/checkChannelSyncHealth.cjs` — read-only last-sync check.
  Exit 2 on never/stale/failed.
- Unit tests for both pure evaluators.

## Expected current result

`verify-worker-provenance.cjs` is expected to flag:

1. hold-expiry and split-collection outside a versioned release,
2. build-enquiry legacy GMA flags,
3. finalize worker release different from the active API release (the
   policy-evidence skew).

That is intentional: the tool records the known drift instead of assuming PM2
"online" means a correct deployment.

## Remediation order

1. Repin hold-expiry and split-collection to versioned releases built from the
   current master. Do not restart them from the source tree again.
2. Remove `MESSAGE_DISPATCHER_ENABLED` and `MESSAGE_ORCHESTRATOR_ENABLED` from
   the build-enquiry worker environment.
3. Redeploy the finalize worker with a release that includes the policy-evidence
   commits (`81083be8`, `d9a6258a`) before relying on winter cancellation
   evidence.
4. Decide iCal ownership: retire the feeds and remove the stale rows, or enable
   the scheduler and alert on `lastSyncedAt` exceeding the agreed threshold.
5. Install both checks as read-only timers with `OnFailure` alerting.
