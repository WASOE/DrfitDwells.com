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

### D4 — Direct handoff plus durable reconciliation

The direct handoff gives low latency. Durability comes from
`arrivalCoverageService`, which reads the authoritative confirmed bookings and
hands only `missing` or `stale` rows back to the scheduler. This covers a crash
between booking commit and handoff, duplicate/reordered webhooks, a worker
restart, and any future confirmation path that forgets the direct call.

Reconciliation never sends SMTP. It only creates/updates scheduled jobs through
the existing scheduler.

### D5 — Monitoring is independent and reads booking truth

`server/scripts/checkArrivalCoverage.cjs` scans confirmed, non-test,
non-suppressed upcoming stays and classifies:

- `covered_scheduled` — current-generation V2 job before its grace period,
- `covered_sent` — accepted initial dispatch or a matching last-communicated
  state,
- `missing` — no job and no accepted send,
- `stale` — itinerary changed without a current correction job,
- `overdue` — current job past the grace period,
- `failed` — terminal failed job,
- `cutoff_passed` / `needs_review_property` — operator review,
- `manual_handoff_open` / `manual_handoff_resolved` — whole-location groups.

The monitor exits 2 on any gap. It never schedules, sends, cancels or mutates.
`server/scripts/reconcileArrivalSchedules.cjs` is the explicitly gated repair
path (`--apply --confirm-schedule-only`).

### D6 — Legacy day-before access is a retirement decision

The legacy `check_in_access_day_before_cabin|valley` rules are still enabled in
the database but have no V2 owner. The retirement proposal now scans them,
classifies past/cancelled/future rows and proposes retirement. It never sends
and never creates replacement jobs. Future rows require an explicit business
decision: either retire them with the legacy workflow, or build a V2 access
scheduler.

### D7 — Group buyouts use one accountable handoff

Whole-Valley buyouts create a `LocationBooking` parent plus suppressed child
`Booking` rows. Sending four child arrival emails would violate the one-group
communication rule. The scheduler is Booking-scoped, so the group flow records
one idempotent Ops handoff
(`comms_arrival_group_handoff`, entity `LocationBooking`) instead of inventing a
parallel group queue. Ops resolves it after sending one group arrival
communication. Coverage monitoring treats an open handoff as actionable and a
resolved handoff as covered.

### D8 — Provenance and drift are checked independently

`ops/driftdwells-production/verify-worker-provenance.cjs` checks required PM2
roles, versioned release roots, release SHA markers and effective flags. It
rejects legacy GMA flags on non-arrival workers and flags source-repo pins.
`server/scripts/checkChannelSyncHealth.cjs` reports iCal/channel sync freshness
and failures. Both are read-only.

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
| Group/whole-Valley | `groupArrivalHandoffService` | one manual handoff |
| Rebook replacement | `suppressGuestEmail` by design | excluded |
| Cancelled/rescheduled/late | scheduler cancellation + correction policy | preserved |

## Regression guarantees

1. **No duplicate initial job.** The scheduler's unique
   `(bookingId, ruleKey, scheduledFor)` key and generation fence converge
   repeated handoffs to one job.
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
   repair is a separate explicitly confirmed command.

## Tests

- `server/scripts/arrivalDurableScheduling.test.cjs` — handoff idempotency,
  exclusions, failure MRI, side-effect handoff (including a thrown handoff),
  concurrent handoffs, reschedule, cancellation, late cutoff/operator review,
  coverage classification, repair safety, group handoff idempotency.
- `server/scripts/legacyArrivalRetirement.test.cjs` — access-row classification,
  V2 preservation, apply safety, confirmation-gate refusal.
- `ops/driftdwells-production/verify-worker-provenance.test.cjs` — clean
  topology, source-repo pin, legacy GMA flags, parked arrival flags.
- `server/scripts/channelSyncHealth.test.cjs` — fresh/stale/failed/never-synced.
- Existing arrival and checkout suites remain green
  (`arrivalCommunicationsV2.pr2`, `arrivalCommunicationsV2.workerReadiness`,
  `checkoutFinalizeSideEffects.batch6`, `checkoutFinalizationWorker.batch5`,
  `finalizePaidCheckout.batch4`).
