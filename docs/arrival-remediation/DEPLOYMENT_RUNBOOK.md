# Controlled deployment — synchronized API + workers

Date: 9 December 2026
Status: plan and tooling only. Nothing has been deployed.

## Why synchronization is mandatory

The arrival fix spans two processes that must run the same commit:

- the API finalizes paid checkouts and enqueues durable handoff state;
- the checkout finalization worker executes the webhook/worker finalize path
  and owns the crash-recovery sweep.

Shipping only the API leaves the incident path unfixed. Shipping only the
worker leaves the durable handoff marker and coverage monitor absent. The
policy-evidence skew (finalize worker on `2778b8bb` vs API `1f62b132`) is the
same class of defect.

## Build one release for every role

1. Merge order: PR #93 independently; then the arrival PR; then legacy
   retirement and provenance/iCal only with separate business approval.
2. Package the exact merged commit:
   ```bash
   node ops/driftdwells-production/package-api-release.cjs <full-sha> <artifact-dir>
   ```
3. Extract into a new isolated directory under `/home/illoc/releases/`.
   Keep the sidecar manifest and verify every blob hash.
4. Do **not** start workers from `/home/illoc/apps/...`. That path is the
   current source-repo skew for hold-expiry and split-collection.

## Deployment order

1. **API cutover** with `deploy-api-guarded.cjs` (candidate → rollback probe →
   preflight → `--cutover`). It already verifies required worker roles, release
   SHA, disabled API runtimes and health.
2. **Worker release sync** with `sync-worker-releases.cjs`:
   ```bash
   # read-only plan (exit 2 on any drift)
   node ops/driftdwells-production/sync-worker-releases.cjs --sha <full-sha>

   # review, then repin every role to the same release
   node ops/driftdwells-production/sync-worker-releases.cjs \
     --sha <full-sha> --apply --confirm-worker-sync
   ```
   The planner refuses to run unless the live API already reports the target
   SHA. It repoints source-tree pins, restarts the finalize worker first, then
   arrival, confirmation, reconciler, hold-expiry, split-collection, and the
   optional email workers.
3. **Provenance gate** (must exit 0):
   ```bash
   node ops/driftdwells-production/verify-worker-provenance.cjs
   ```
4. **Coverage gate** (must exit 0 after deploy):
   ```bash
   node server/scripts/checkArrivalCoverage.cjs
   ```
   The expected pre-deploy gap is the February group parent (`missing`). After
   deploy the group scheduler creates one parent job. If it remains missing,
   run the dry-run then the gated repair:
   ```bash
   node server/scripts/reconcileArrivalSchedules.cjs
   node server/scripts/reconcileArrivalSchedules.cjs --apply --confirm-schedule-only
   ```
5. **Continuous monitoring** (new PM2 role
   `driftdwells-arrival-coverage-monitor`):
   - alerts are on by default (`ARRIVAL_COVERAGE_ALERTS_ENABLED=1`), opening
     idempotent Ops review items + push for every gap;
   - schedule-only repair stays off
     (`ARRIVAL_COVERAGE_REPAIR_ENABLED=0`) until reviewed. The durable handoff
     sweep is already active inside the finalize worker.
6. **Policy evidence recovery** (dry-run first, see
   `WINTER_POLICY_EVIDENCE.md`):
   ```bash
   node server/scripts/recoverWinterCancellationPolicyEvidence.cjs --strict
   ```
   Only after reviewing the report, and with authorization, apply the exact
   recorded identities. Never default to the latest policy.

## Pre-deploy checklist

- Both release-safety workflows are green on the exact commit
  (`Release safety`, `Release safety arrival guard`).
- `npm test` targeted suites green (arrival, checkout finalize, monitoring,
  policy recovery, worker sync).
- Release manifest hashes verified; no `.git` directory in the release.
- `checkArrivalCoverage.cjs` baseline captured (JSON).
- `recoverWinterCancellationPolicyEvidence.cjs` report captured.
- `verify-worker-provenance.cjs` current drift recorded.
- No stale `ScheduledMessageJob` is claimed by the old worker during cutover;
  the finalize worker is stopped while its release is replaced.

## Post-deploy checklist

- `/api/health` reports the target release and a connected DB.
- One API listener on :5000; one process per required worker role.
- Finalize worker health shows `lastArrivalHandoffsCompleted` advancing when a
  handoff was pending.
- Coverage monitor reports 0 gaps for individual bookings; the group parent is
  `covered_scheduled` (or `covered_sent` after the T-3 send).
- No new `overdue` or `failed` arrivals appeared.
- A test booking in staging (webhook path) produces exactly one V2 job.

## Rollback

`deploy-api-guarded.cjs --rollback` restores the previous API release.
For workers, rerun `sync-worker-releases.cjs` with the rollback SHA once that
release exists and the API has been rolled back. Never roll back only the API
while leaving the newer finalize worker running.

## Explicitly out of scope for this deployment

- Retiring the 19 legacy day-before access jobs (business decision).
- Enabling the iCal scheduler (business decision).
- Sending historical access emails.
