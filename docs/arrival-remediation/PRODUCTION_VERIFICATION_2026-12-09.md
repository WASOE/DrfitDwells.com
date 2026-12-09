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

| Booking | Check-in | Scheduled send (UTC) | Status |
|---|---|---|---|
| `6b1698fada3c11a4447df469` | 11 Dec 2026 | 2026-12-09 15:00 | scheduled V2 |
| `6ae9a108da3c11a4447a3149` | 17 Dec 2026 | 2026-12-15 15:00 | scheduled V2 |
| `6b0b03a0da3c11a4447cfc4a` | 17 Dec 2026 | 2026-12-15 15:00 | scheduled V2 |
| `6b0540dcda3c11a4447c80ce` | 28 Dec 2026 | 2026-12-26 15:00 | scheduled V2 |
| `6b0be5aeda3c11a4447d0f55` | 1 Jan 2027 | 2026-12-30 15:00 | scheduled V2 |
| `6b029c9fda3c11a4447c4707` | 6 Jan 2027 | 2027-01-04 15:00 | scheduled V2 |
| `6b11bb8dda3c11a4447d8c51` | 28 Jan 2027 | 2027-01-26 15:00 | scheduled V2 |
| `6b016a95da3c11a4447c2d45` | 4 Feb 2027 | 2027-02-02 15:00 | scheduled V2 |
| `6b034460da3c11a4447c554e` | 11 Feb 2027 | 2027-02-09 15:00 | scheduled V2 |
| `6b03464fda3c11a4447c55b5` | 11 Feb 2027 | 2027-02-09 15:00 | scheduled V2 |
| `6b114224da3c11a4447d81e7` | 21 Apr 2027 | 2027-04-19 14:00 | scheduled V2 |

`47df469` is scheduled for **9 December 2026 at 17:00 Europe/Sofia**
(15:00 UTC), which matches the requested incident recovery. These rows were
already produced before this implementation; this work does not recreate them.

Four suppressed children of the February whole-Valley buyout remain
intentionally excluded; the parent requires one group handoff.

## Live coverage scan (read-only, 9 December 2026)

`checkArrivalCoverage.cjs` was executed against production from a `/tmp`
symlink farm of the live release; the production release and database were not
modified.

- Horizon 120 days, 17 upcoming individual stays scanned.
- 16 `covered_scheduled`, 1 `covered_sent`.
- 0 `missing`, 0 `stale`, 0 `overdue`, 0 `failed` individual reservations.
- 1 gap: whole-Valley `LocationBooking 6b17bea7…` (18–20 Feb 2027) has
  `missing_handoff` and is a repair candidate. Its four child bookings are
  suppressed by design. This is the expected pre-deploy state for group
  bookings; after deploy, the group handoff/repair records the single Ops
  handoff.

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
   `resourceFinalizationSnapshot.cancellationPolicy/winterEvidence`. 23 of 28
   winter bookings lack policy identity and none persists v3. Normal
   policy-driven cancellation will fail closed or require Ops manual identity.
   This is a release-skew regression, not caused by this arrival fix.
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
   - Deploy; run the check again (exit 0 required).
   - Run `reconcileArrivalSchedules.cjs` dry-run; review; only then run
     `--apply --confirm-schedule-only` if any missing/stale rows remain.
   - Watch arrival worker ticks and `ScheduledMessageJob` due/overdue/failed.
3. **Legacy retirement PR.** Dry-run, review the 19 historical + 4 future
   classification, obtain the business decision for future access rows, then
   apply the cancellation-only retirement. Never send.
4. **Provenance/iCal PR.** Install the provenance check and channel-sync check
   as read-only timers with alerting. Repin hold-expiry/split workers to
   versioned releases in a separate deployment.
5. **Policy-evidence skew fix** (separate, urgent): update the finalize worker
   to a release compatible with `1f62b132`, then backfill/reconcile the 23
   affected winter bookings. Do not default them to v2.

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
