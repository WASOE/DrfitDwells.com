# Production verification — arrival remediation (9 December 2026)

Read-only verification. No production writes, deployments, restarts, queue
replays, emails or test transactions were performed by this work.

## Baseline

- API release: `1f62b132f9a9701b837e8911b21e56292ac0b920` (PR #92 merge)
- API release manifest: 1,073/1,073 files match the Git commit
- MongoDB: `driftdwells-rs0`, primary, MongoDB 7.0.28, transactions supported
- Public health: `status=OK`, database connected, Stripe live
- PM2: one production API + 10 workers online

## 11 previously uncovered reservations — now scheduled

Verified from production `ScheduledMessageJob` and `MessageDispatch`:

| Booking | Check-in (Europe/Sofia) | Scheduled send (UTC) | Status |
|---|---|---|---|
| `6b1698fada3c11a4447df469` | 12 Dec 2026 | 2026-12-09 15:00 | scheduled V2 |
| `6ae9a108da3c11a4447a3149` | 18 Dec 2026 | 2026-12-15 15:00 | scheduled V2 |
| `6b0b03a0da3c11a4447cfc4a` | 18 Dec 2026 | 2026-12-15 15:00 | scheduled V2 |
| `6b0540dcda3c11a4447c80ce` | 29 Dec 2026 | 2026-12-26 15:00 | scheduled V2 |
| `6b0be5aeda3c11a4447d0f55` | 2 Jan 2027 | 2026-12-30 15:00 | scheduled V2 |
| `6b029c9fda3c11a4447c4707` | 7 Jan 2027 | 2027-01-04 15:00 | scheduled V2 |
| `6b11bb8dda3c11a4447d8c51` | 29 Jan 2027 | 2027-01-26 15:00 | scheduled V2 |
| `6b016a95da3c11a4447c2d45` | 5 Feb 2027 | 2027-02-02 15:00 | scheduled V2 |
| `6b034460da3c11a4447c554e` | 12 Feb 2027 | 2027-02-09 15:00 | scheduled V2 |
| `6b03464fda3c11a4447c55b5` | 12 Feb 2027 | 2027-02-09 15:00 | scheduled V2 |
| `6b114224da3c11a4447d81e7` | 22 Apr 2027 | 2027-04-19 14:00 | scheduled V2 |

`47df469` checks in on **12 December 2026 (Europe/Sofia)** and is scheduled
for **9 December 2026 at 17:00 Europe/Sofia** (15:00 UTC), which matches the
requested incident recovery. These rows were already produced before this
implementation; this work does not recreate them.

Check-in values above are the authoritative Europe/Sofia calendar dates. The
stored `checkIn` timestamps are 22:00Z on the previous calendar day (midnight
Sofia), so reading the UTC date directly shows a date one day early. Scheduled
sends are listed in UTC; 15:00Z is 17:00 Sofia in winter and 14:00Z is 17:00
Sofia in summer.

Four suppressed children of the February whole-Valley buyout remain
intentionally excluded; the parent will receive one automated group email
(`arrival_group_pre_arrival_valley`).

## Live coverage scan (read-only, 9 December 2026)

`checkArrivalCoverage.cjs` was executed against production from a `/tmp`
symlink farm of the live release; the production release and database were not
modified.

- All upcoming stays scanned (no horizon or row cap): 19 individual stays.
- 18 `covered_scheduled`, 1 `covered_sent`.
- 0 `missing`, 0 `stale_itinerary_revision`, 0 `overdue`, 0 `failed`,
  0 ambiguous/duplicate dispatches and 0 pending durable handoffs.
- 1 expected pre-deploy group gap: whole-Valley `LocationBooking 6b17bea7…`
  (19–21 Feb 2027) is `missing` (`no_group_job_or_accepted_send`) because no
  automated parent job existed yet. Its four child bookings are suppressed by
  design. After deploy, the group scheduler creates one parent job; the old
  manual handoff is retired.

## 19 legacy day-before access jobs

- 19 scheduled, past due, zero attempts, never claimed.
- 14 Valley, 5 Cabin; 3 bookings cancelled.
- All are legacy (`payloadSnapshot.arrivalAutomationV2` absent/false).
- 7 received an accepted generic V2 T-3 arrival email; 12 have no separate
  arrival dispatch. All 19 missed the legacy access template.
- Last successful legacy access dispatch: 2026-09-24. Oldest overdue job:
  2026-10-01. The legacy GMA worker last logged ~2026-09-26.
- Four future legacy access rows also exist and require a business decision.

These are historical and are not recreated or sent by this work. See PR #95
(legacy retirement proposal).

## Other subsystems checked

| Subsystem | Result | Evidence |
|---|---|---|
| Booking confirmation email | PASS | recent bookings `succeeded`/`success`; confirmation worker due 0 |
| Stripe payments | PASS | 154 paid, 5 refunded, 4 paid in 7d, no open payment issues |
| Checkout finalization | PASS | 87/87 jobs succeeded; 3 in 7d |
| Installments | PASS | 10 rows, 6 paid, 4 scheduled, 0 due; worker ticks clean |
| Inventory/holds | PASS | 0 expired active blocks/leases, 0 active orphan night claims |
| Cancellations/vouchers | PASS | 2 real weather credits active, 1 test voucher voided |
| Ops push/notifications | PASS | last sent 6 Dec, 14 scheduled, 0 due, subscriptions present |
| Database/transactions | PASS | replica-set primary, transactions supported |
| Backups | PASS | 20261209-034501 set; prior checksums OK |
| iCal sync | UNVERIFIED / stale | last stored sync 18 Nov; scheduler flag off |
| Worker provenance | FAIL (drift) | two workers run from a stale source repo; finalize worker is an older release; build-enquiry worker carries inert legacy GMA flags |
| Monitoring | FAIL (coverage) | live monitor checks processes/health/log patterns only; no booking-to-job coverage |

## PR #93 verification

`Use Sofia stay dates in booking emails and calendar exports` (draft).

- Calendar utility uses Europe/Sofia date-only values and 15:00/11:00 property
  times.
- Server whole-Valley confirmation formatter pins `Europe/Sofia`.
- Added tests for winter, summer, spring DST start, autumn DST end and invalid
  stays.
- Ran the utility + `BookingSuccess` tests under `TZ=UTC`,
  `TZ=America/Los_Angeles` and `TZ=Europe/Sofia`: 9/9 pass each.
- Ran the server email-date tests under the same three time zones: 4/4 pass
  each.
- PR remains draft; no merge or deployment.

## Outstanding risks

1. **Worker/API policy-evidence skew (highest).** PR #90 brought policy-evidence
   enforcement into the API (`1f62b132`), but the checkout finalization worker
   still runs `2778b8bb` (4 Oct) and does not persist
   `legalAcceptance.cancellationPolicy*` or
   `resourceFinalizationSnapshot.cancellationPolicy/winterEvidence`. The fresh
   read-only audit (see `WINTER_POLICY_EVIDENCE.md`) found 61 winter
   reservations in scope: 10 already carry the accepted identity, **13 are
   exactly recoverable** (`normal-stay-standard@2`, hash-verified finalize
   intent), and **38 have no authoritative identity**. No winter booking has a
   frozen policy snapshot. This is a release-skew regression, not caused by the
   arrival fix.
2. **Mixed worker provenance.** Hold-expiry and split-payment workers run from
   `/home/illoc/apps/driftdwells-booking-portal` at `d219d708` with local
   uncommitted edits. They are not on a versioned release.
3. **Legacy access policy decision.** Future access rows cannot be retired
   safely until the business decides whether a V2 access communication is
   required.
4. **Group handoff is manual by design** until a group arrival template is
   approved; monitoring flags open handoffs.
5. **iCal scheduler is off / stale.** Confirm whether external feeds are still
   expected; if yes, enable and alert on stale syncs.
6. **Monitoring is not yet deployed.** The new check script must be installed
   with a timer/OnFailure alert; deploying code alone does not alert anyone.

## Recommended deployment order

1. **PR #93** (dates) after review. Independent; low risk. No dependency on the
   arrival fix.
2. **Arrival scheduling + coverage PR.** Deploy the API release and the
   **checkout finalization worker release together**. The worker is the path
   that creates real paid bookings; shipping only the API would leave the
   webhook path unfixed.
   - Pre-deploy: run `checkArrivalCoverage.cjs` read-only and capture the
     baseline.
   - Cut the API over, then repin workers with
     `sync-worker-releases.cjs --sha <target>` (see `DEPLOYMENT_RUNBOOK.md`).
   - Run `verify-worker-provenance.cjs`; it must exit 0.
   - Run coverage again (exit 0 required). The expected pre-deploy group gap
     becomes one automated parent job.
   - Dry-run `reconcileArrivalSchedules.cjs`; only then
     `--apply --confirm-schedule-only` if any missing/stale rows remain.
   - Watch the finalize worker's `lastArrivalHandoffsCompleted`, the coverage
     monitor alerts, and `ScheduledMessageJob` due/overdue/failed.
3. **Legacy retirement PR.** Dry-run, review the 19 historical + 4 future
   classification, obtain the business decision for future access rows, then
   apply the cancellation-only retirement. Never send.
4. **Provenance/iCal PR.** Install the provenance check and channel-sync check
   as read-only timers with alerting. Repin hold-expiry/split workers to
   versioned releases in a separate deployment.
5. **Policy-evidence skew fix** (separate PR #97): deploy the synchronized
   release so no new booking loses evidence, then run the strict audit. Apply
   only the 13 exactly proven identities; leave the 38 unresolved rows for Ops
   identity review. Never default them to the current/v3 policy.

## Release-safety CI evidence

Both release-safety workflows are active and passed on each PR head:

| PR | Head | Release safety | Release safety arrival guard |
|---|---|---|---|
| #93 | `d16d6033` | success (48255920382) | success (48255920441) |
| #94 | `054defdb` | success (48275290307) | success (48275290192) |
| #95 | `62828826` | success (48256883026) | success (48256883105) |
| #96 | `f96a206a` | success (48273618546) | success (48273618743) |
| #97 | `6f3f45ee` | success (48273706404) | success (48273706687) |

`gh pr checks` reports no checks because these workflows are branch-scoped
release-safety jobs, not PR status checks; the Actions run history above is the
authoritative result. The table lists the last commit whose workflows were
directly observed; later documentation-only commits change no code and rerun
the same jobs.

## Historical policy evidence (read-only audit)

`recoverWinterCancellationPolicyEvidence.cjs --strict` exit code 2 (unresolved
rows) with: 61 scanned, 13 `recoverable`, 10 `already_accepted`, 38 `missing`,
0 conflict/integrity failure, 5 suppressed group children excluded. Details and
commands: `WINTER_POLICY_EVIDENCE.md`.

## Verification commands (read-only)

```bash
# arrival coverage (exit 2 on gaps)
node server/scripts/checkArrivalCoverage.cjs

# legacy retirement proposal (no writes)
node server/scripts/retireLegacyArrivalJobs.cjs

# worker provenance (exit 2 on drift)
node ops/driftdwells-production/verify-worker-provenance.cjs

# iCal/channel sync (exit 2 on stale/failed)
node server/scripts/checkChannelSyncHealth.cjs
```
