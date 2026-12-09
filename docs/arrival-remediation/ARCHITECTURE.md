# Arrival remediation architecture and regression guarantees

Date: 9 December 2026
Status: proposed implementation, not deployed

## Incident

Eleven confirmed Valley reservations created by successful webhook/worker
checkout finalization had no arrival schedule or arrival send. The finalize
worker's post-finalize path enqueued confirmation and Ops push but omitted the
arrival-scheduling handoff. The HTTP booking route did call the handoff, which
is why the gap was path-specific. Separately, 19 historical legacy day-before
access jobs remained scheduled because the legacy GMA worker was decommissioned
and the V2 worker deliberately claims only V2 T-3 jobs.

## Decisions

### D1 — One scheduling authority

`server/services/messaging/arrival/arrivalAutomationScheduler.js` remains the
only writer of arrival `ScheduledMessageJob` rows. No new queue, worker or
template authority is introduced.

### D2 — One post-finalize handoff seam

`server/services/checkout/checkoutFinalizeSideEffects.js` is the single
post-finalization side-effect seam. It is already used by:

- `finalizePaidCheckout` (voucher, installment, recovery, package and standard
  checkout paths),
- the checkout finalization worker (webhook/worker),
- the paid-checkout reconciler,
- the HTTP booking route.

Adding the arrival handoff there covers every checkout confirmation path
without duplicating business logic.

### D3 — The handoff is non-fatal and audited

`arrivalScheduleHandoffService` validates the booking and calls the scheduler.
Failures are logged and recorded as an idempotent high-severity
`ManualReviewItem` (`comms_arrival_schedule_handoff_failed`). A scheduling
failure can never roll back, fail or hide a successful payment or a confirmed
reservation.

The handoff runs even when optional quote/alert side effects and worker SMTP
are off. Arrival scheduling is not an optional side effect.

### D4 — Durable handoff intent plus sweep plus reconciliation

The direct handoff alone is not durable. Before the scheduler call, the handoff
persists `arrivalCommsV2.handoffPendingAt` on the booking (the existing arrival
automation state) and clears it only after a terminal scheduler result. If the
process dies between confirmation and scheduling, the marker survives.

A resident sweep (`sweepPendingArrivalHandoffs`) runs from the checkout
finalization worker every sweeper tick and completes pending markers. It is
reused by the coverage monitor. `arrivalCoverageService` independently compares
authoritative reservations with scheduler/dispatch state and hands only
`missing`, `stale_itinerary_revision` and `wrong_schedule_time` rows back to the
scheduler.

Together these cover: a crash before/after the direct call, duplicate or
reordered webhooks, worker restart, a source path that forgets the direct call,
and a manual/offline confirmation. Reconciliation never sends SMTP; it only
creates/updates scheduled jobs.

### D5 — Monitoring is independent and reads booking truth

`server/scripts/checkArrivalCoverage.cjs` scans confirmed, non-test,
non-suppressed upcoming stays and classifies:

- `covered_scheduled` — current-generation V2 job before its grace period,
- `covered_sent` — accepted initial dispatch or a matching last-communicated
  state,
- `missing` — no job and no accepted send,
- `stale_itinerary_revision` — itinerary changed without a current correction,
- `wrong_schedule_time` — job at/after the check-in cutoff or implausibly
  before/after the nominal T-3 slot (catch-up jobs excluded),
- `duplicate_jobs` — more than one active V2 job for the same booking/parent,
- `duplicate_dispatch` — more than one accepted initial dispatch,
- `ambiguous_dispatch` — in-flight or uncertain provider outcome; never assumed
  delivered,
- `overdue` — current job past the grace period,
- `failed` — terminal failed job,
- `cutoff_passed` / `needs_review_property` — operator review,
- `scan_truncated` — an explicit `--limit` truncated the scan.

There is **no silent horizon or row cap**: the default is all upcoming stays.
An explicit limit is reported and truncation is itself a gap.

`checkArrivalCoverage.cjs` is read-only by default and exits 2 on any gap.
`--alert` synchronizes idempotent Ops review items
(`comms_arrival_coverage_gap`) and Ops push, and resolves them when coverage
returns. `runArrivalCoverageMonitor.cjs` runs that cycle continuously as the
PM2 role `driftdwells-arrival-coverage-monitor`; schedule-only repair is
opt-in (`ARRIVAL_COVERAGE_REPAIR_ENABLED=1`).
`reconcileArrivalSchedules.cjs --apply --confirm-schedule-only` remains the
gated manual repair path.

### D6 — Legacy day-before access is a retirement decision

The legacy `check_in_access_day_before_cabin|valley` rules are still enabled in
the database but have no V2 owner. The retirement proposal now scans them,
classifies past/cancelled/future rows and proposes retirement. It never sends
and never creates replacement jobs. Future rows require an explicit business
decision: either retire them with the legacy workflow, or build a V2 access
scheduler.

### D7 — Group buyouts get one automated parent email

Whole-Valley buyouts create a `LocationBooking` parent plus suppressed child
`Booking` rows. Sending four child arrival emails would violate the one-group
communication rule.

`groupArrivalScheduler` materializes exactly one parent
`ScheduledMessageJob` (`arrival_group_pre_arrival_valley`,
`locationBookingId` set, `bookingId` null). It reuses the same generation
fence, T-3/cutoff policy, dispatch outbox and V2 composer. The arrival worker
dispatches it through `sendGroupArrivalEmailV2`, which writes a
location-scoped `MessageDispatch` identity
(`arrival_v2:group:email:<id>:initial`). Child bookings never receive a job.

Coverage treats a current parent job as `covered_scheduled`, an accepted parent
dispatch as `covered_sent`, and detects duplicate/ambiguous parent dispatches.
The old manual Ops handoff is retired.

### D8 — Provenance, drift and deployment synchronization

`ops/driftdwells-production/verify-worker-provenance.cjs` checks required PM2
roles, versioned release roots, release SHA markers and effective flags. It
rejects legacy GMA flags on non-arrival workers, source-repo pins, and a
finalize worker whose release differs from the live API.
`ops/driftdwells-production/sync-worker-releases.cjs` is the guarded
post-API-cutover step that repins every worker to the API's release.
`server/scripts/checkChannelSyncHealth.cjs` reports iCal/channel sync freshness
and failures. All are read-only until an explicitly confirmed `--apply`.

### D9 — Historical policy evidence is recovered, never invented

`recoverWinterCancellationPolicyEvidence.cjs` reconstructs the exact policy
identity the guest accepted from frozen snapshots, booking legal acceptance, a
hash-verified checkout finalize intent, the immutable quote snapshot, or exact
Stripe metadata. It refuses conflicts, hash mismatches and unknown policy
versions, and never substitutes the latest policy. Apply mode only fills an
absent identity and records provenance.

## Confirmation path coverage

| Path | Handoff location | Status |
|---|---|---|
| Webhook/worker finalization | `checkoutFinalizeSideEffects` | fixed here |
| Reconciler/adopted paid checkout | `checkoutFinalizeSideEffects` | fixed here |
| Frontend/API booking route | existing `notifyBookingCreated` + side effects | already called; idempotent |
| Manual Ops reservation | existing `notifyManualReservationCreated` | already called |
| Voucher reservation | `finalizePaidCheckout` → side effects | fixed here |
| Installment checkout | `finalizePaidCheckout` → side effects | fixed here |
| Recovery/legacy paid checkout | reconciler → side effects | fixed here |
| Package/fixed-package checkout | `finalizePaidCheckout` → side effects | fixed here |
| Group/whole-Valley | `groupArrivalScheduler` → one automated parent email | fixed here |
| Rebook replacement | `suppressGuestEmail` by design | excluded |
| Cancelled/rescheduled/late | scheduler cancellation + correction policy | preserved |

## Regression guarantees

1. **No duplicate initial job.** Unique
   `(bookingId, ruleKey, scheduledFor)` / `(locationBookingId, ruleKey,
   scheduledFor)` keys and the generation fence converge repeated handoffs to
   one job.
2. **No duplicate send.** Accepted initial dispatch and last-communicated state
   are respected; corrections use durable revisions.
3. **No late send.** Overdue and failed jobs are never auto-repaired. They are
   returned for operator review.
4. **No payment/booking loss.** Arrival handoff errors are audited and
   non-fatal. They cannot change `ok`, `booking.status`, payment status or
   checkout finalization.
5. **Cancellation and rescheduling respected.** The scheduler cancels active
   jobs on ineligibility and creates a correction only for a material change.
6. **Group children suppressed.** One group handoff per LocationBooking; child
   rows remain `suppressGuestEmail`.
7. **No test/staff leakage into customer coverage.** `isTest` and suppressed
   rows are excluded; staff stays are excluded from monitoring by default.
8. **No production mutation from monitoring.** The check script is read-only;
   alerts are review items; repair is separate and explicitly gated.
9. **Crash recovery is persisted.** A confirmation that dies before scheduling
   leaves `handoffPendingAt`; the resident sweep and coverage monitor complete
   it without operator action.
10. **No silent blind spots.** Ambiguous dispatches, duplicate jobs/dispatches,
    wrong schedule times, stale itinerary revisions and truncated scans are all
    explicit gaps. The default scan covers every upcoming stay.
11. **No invented policy terms.** Historical evidence recovery is exact-match
    only and refuses conflicts/hash mismatches.

## Tests

- `server/scripts/arrivalDurableScheduling.test.cjs` — handoff idempotency,
  exclusions, failure MRI, side-effect handoff (including a thrown handoff),
  concurrent handoffs, reschedule, cancellation, late cutoff/operator review,
  coverage classification, repair safety, automated group parent job.
- `server/scripts/arrivalCoverageMonitoring.test.cjs` — crash-recovery sweep,
  automation-disabled retry, ambiguous dispatch, duplicate jobs, wrong schedule
  time, truncation, alert open/resolve, group parent email dispatch.
- `server/scripts/winterPolicyEvidenceRecovery.test.cjs` — exact recovery,
  hash refusal, conflicts, unknown policy version, no rewrites.
- `ops/driftdwells-production/sync-worker-releases.test.cjs` — synchronized
  release, source-repo repoint order, API/SHA gates, parked arrival flags.
- `server/scripts/legacyArrivalRetirement.test.cjs` — access-row classification,
  V2 preservation, apply safety, confirmation-gate refusal.
- `ops/driftdwells-production/verify-worker-provenance.test.cjs` — clean
  topology, source-repo pin, legacy GMA flags, parked arrival flags.
- `server/scripts/channelSyncHealth.test.cjs` — fresh/stale/failed/never-synced.
- Existing arrival and checkout suites remain green
  (`arrivalCommunicationsV2.pr2`, `arrivalCommunicationsV2.workerReadiness`,
  `checkoutFinalizeSideEffects.batch6`, `checkoutFinalizationWorker.batch5`,
  `finalizePaidCheckout.batch4`).
