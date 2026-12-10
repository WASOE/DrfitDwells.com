'use strict';

/**
 * Durable, idempotent arrival-scheduling handoff for confirmed bookings.
 *
 * This is the single entry point every booking-confirmation path may call:
 * checkout finalization (webhook/worker/reconciler/frontend), manual Ops
 * creation, voucher/installment/recovery/package flows and any future path.
 *
 * It delegates the actual scheduling authority to
 * `arrivalAutomationScheduler.syncArrivalAutomationForBooking`, which owns:
 *   - eligibility checks and job cancellation,
 *   - generation fencing,
 *   - unique (bookingId, ruleKey, scheduledFor) upserts,
 *   - correction/revision semantics.
 *
 * The handoff itself is intentionally small. It only:
 *   - validates the booking is a real, non-test, non-suppressed, confirmed
 *     accommodation stay with a guest email,
 *   - invokes the existing scheduler exactly once per call,
 *   - converts scheduling failures into durable Ops review evidence without
 *     throwing. A communication failure must never fail a successful payment
 *     or a confirmed reservation.
 *
 * Idempotency is provided by the scheduler's existing unique key and
 * generation fence. Calling this repeatedly converges to one scheduled job.
 */

const mongoose = require('mongoose');
const Booking = require('../../../models/Booking');
const {
  syncArrivalAutomationForBooking
} = require('./arrivalAutomationScheduler');
const {
  syncAccessArrivalAutomationForBooking
} = require('./arrivalAccessScheduler');
const { isArrivalAutomationAuthorized } = require('./arrivalFeatureFlags');

const MRI_CATEGORY = 'comms_arrival_schedule_handoff_failed';

function logLine(level, phase, fields) {
  const payload = JSON.stringify({
    source: 'arrival-schedule-handoff',
    phase,
    ...fields
  });
  if (level === 'error') console.error(payload);
  else if (level === 'warn') console.warn(payload);
  else console.log(payload);
}

async function openHandoffFailureReview({ bookingId, source, error }) {
  try {
    const { openManualReviewItem } = require('../../ops/ingestion/manualReviewService');
    return await openManualReviewItem({
      category: MRI_CATEGORY,
      severity: 'high',
      entityType: 'Booking',
      entityId: String(bookingId),
      title: 'Arrival scheduling handoff failed',
      details:
        'A confirmed booking could not be handed to the arrival scheduler. ' +
        'The payment and reservation are unaffected; schedule the arrival communication manually or retry the coverage reconciler.',
      provenance: {
        source: 'arrival-schedule-handoff',
        sourceReference: MRI_CATEGORY
      },
      evidence: {
        bookingId: String(bookingId),
        source: source || null,
        errorCode: error?.code || null,
        errorSummary: String(error?.message || error || 'unknown').slice(0, 500)
      }
    });
  } catch (mriError) {
    logLine('error', 'mri_failed', {
      bookingId: bookingId ? String(bookingId) : null,
      error: mriError?.message || String(mriError)
    });
    return null;
  }
}

/**
 * Schedule arrival communications for one confirmed booking.
 *
 * Never throws for normal "not eligible" states. Returns a small result object
 * for tests and callers that want to log the handoff outcome.
 */
async function scheduleArrivalForConfirmedBooking({
  bookingId,
  source = 'handoff',
  now = new Date(),
  force = false
} = {}) {
  if (bookingId == null || !mongoose.isValidObjectId(bookingId)) {
    return { ran: false, skipped: 'invalid_booking_id' };
  }
  if (!isArrivalAutomationAuthorized() && force !== true) {
    return { ran: false, skipped: 'automation_disabled' };
  }

  const booking = await Booking.findById(bookingId)
    .select('_id status isTest suppressGuestEmail archivedAt guestInfo.email checkIn checkOut')
    .lean();
  if (!booking) return { ran: false, skipped: 'booking_missing' };
  if (booking.archivedAt) return { ran: false, skipped: 'booking_archived' };
  if (booking.isTest === true) return { ran: false, skipped: 'test_booking' };

  // Cancelled and suppressed bookings still need the scheduler so any active
  // job is cancelled. The scheduler owns cancellation semantics.
  if (booking.status === 'cancelled' || booking.suppressGuestEmail === true) {
    const result = await syncArrivalAutomationForBooking({
      bookingId,
      reason: source,
      now,
      force: force === true
    });
    return {
      ran: true,
      skipped: booking.status === 'cancelled' ? 'status_cancelled' : 'suppress_guest_email',
      result
    };
  }

  if (booking.status !== 'confirmed' && booking.status !== 'checked_in') {
    return { ran: false, skipped: `status_${booking.status || 'unknown'}` };
  }
  const email = booking.guestInfo?.email;
  if (!email || !String(email).includes('@')) {
    return { ran: false, skipped: 'missing_email' };
  }

  const result = await syncArrivalAutomationForBooking({
    bookingId,
    reason: source,
    now,
    force: force === true
  });
  const access = await syncAccessArrivalAutomationForBooking({
    bookingId,
    scheduleGeneration: result?.scheduleGeneration,
    reason: source,
    now,
    force: force === true
  });
  return { ran: true, result, access };
}

/**
 * Durable handoff intent. Persisted on the booking's existing arrival state
 * before any scheduler call. If the process dies after confirmation but before
 * (or during) scheduling, the pending marker survives and a resident worker
 * completes the handoff. This is the crash-recovery guarantee; the direct call
 * is only the low-latency path.
 */
async function markArrivalHandoffPending({ bookingId, source = 'handoff', now = new Date() } = {}) {
  if (bookingId == null || !mongoose.isValidObjectId(bookingId)) return false;
  try {
    const res = await Booking.updateOne(
      {
        _id: bookingId,
        $or: [
          { 'arrivalCommsV2.handoffPendingAt': null },
          { 'arrivalCommsV2.handoffPendingAt': { $exists: false } }
        ]
      },
      {
        $set: {
          'arrivalCommsV2.handoffPendingAt': now,
          'arrivalCommsV2.handoffSource': String(source || '').slice(0, 120) || null
        }
      }
    );
    return Number(res.modifiedCount || 0) > 0;
  } catch (err) {
    logLine('error', 'mark_pending_failed', {
      bookingId: String(bookingId),
      error: err?.message || String(err)
    });
    return false;
  }
}

async function clearArrivalHandoffPending({ bookingId, now = new Date() } = {}) {
  if (bookingId == null || !mongoose.isValidObjectId(bookingId)) return false;
  try {
    const res = await Booking.updateOne(
      { _id: bookingId },
      {
        $set: {
          'arrivalCommsV2.handoffPendingAt': null,
          'arrivalCommsV2.handoffLastAttemptAt': now,
          'arrivalCommsV2.handoffLastError': null
        }
      }
    );
    return Number(res.modifiedCount || 0) > 0;
  } catch (err) {
    logLine('error', 'clear_pending_failed', {
      bookingId: String(bookingId),
      error: err?.message || String(err)
    });
    return false;
  }
}

const TERMINAL_SKIP_REASONS = Object.freeze(
  new Set([
    'invalid_booking_id',
    'booking_missing',
    'booking_archived',
    'test_booking',
    'status_cancelled',
    'suppress_guest_email',
    'missing_email'
  ])
);

function isTerminalHandoffResult(result) {
  if (!result) return false;
  if (result.ran === true) return true;
  const skipped = String(result.skipped || '');
  if (TERMINAL_SKIP_REASONS.has(skipped)) return true;
  return skipped.startsWith('status_');
}

async function recordHandoffFailure({ bookingId, source, error, now }) {
  await Booking.updateOne(
    { _id: bookingId },
    {
      $inc: { 'arrivalCommsV2.handoffAttemptCount': 1 },
      $set: {
        'arrivalCommsV2.handoffLastAttemptAt': now,
        'arrivalCommsV2.handoffLastError': String(error?.message || error || 'unknown').slice(
          0,
          500
        )
      }
    }
  ).catch(() => {});
}

/**
 * Safe wrapper for post-commit side effects. Never throws.
 *
 * Persists a pending handoff first, then calls the scheduler, then clears the
 * marker only for terminal outcomes. Non-terminal outcomes (automation off,
 * provider/DB error) keep the marker so the sweeper retries.
 */
async function scheduleArrivalForConfirmedBookingSafely({
  booking = null,
  bookingId = null,
  source = 'handoff',
  now = new Date(),
  force = false,
  markPending = true
} = {}) {
  const id = bookingId || booking?._id || null;
  if (markPending && id) {
    await markArrivalHandoffPending({ bookingId: id, source, now });
  }
  try {
    const result = await scheduleArrivalForConfirmedBooking({
      bookingId: id,
      source,
      now,
      force
    });
    if (isTerminalHandoffResult(result)) {
      await clearArrivalHandoffPending({ bookingId: id, now });
    } else if (result?.skipped !== 'automation_disabled') {
      await recordHandoffFailure({
        bookingId: id,
        source,
        error: result?.skipped || 'non_terminal',
        now
      });
    }
    if (result.ran) {
      logLine('log', 'scheduled', {
        bookingId: String(id),
        source,
        skipped: result.result?.skipped || null,
        purpose: result.result?.purpose || null
      });
    }
    return result;
  } catch (err) {
    logLine('error', 'handoff_failed', {
      bookingId: id ? String(id) : null,
      source,
      error: err?.message || String(err)
    });
    if (id) {
      await recordHandoffFailure({ bookingId: id, source, error: err, now });
      await openHandoffFailureReview({ bookingId: id, source, error: err });
    }
    return {
      ran: false,
      skipped: 'handoff_error',
      error: err?.message || String(err)
    };
  }
}

/**
 * Complete handoffs whose direct post-confirmation call was lost.
 * Read/write only Booking.arrivalCommsV2 pending markers + the scheduler.
 * Never sends SMTP and never schedules overdue/failed rows (the scheduler
 * applies its own cutoff policy).
 */
async function sweepPendingArrivalHandoffs({
  now = new Date(),
  olderThanMs = 60 * 1000,
  limit = 100,
  dryRun = true
} = {}) {
  const at = now instanceof Date ? now : new Date(now);
  const cutoff = new Date(at.getTime() - Math.max(0, Number(olderThanMs) || 0));
  const filter = {
    'arrivalCommsV2.handoffPendingAt': { $ne: null, $lte: cutoff }
  };
  const rows = await Booking.find(filter)
    .select('_id status isTest archivedAt guestInfo.email arrivalCommsV2.handoffPendingAt')
    .sort({ 'arrivalCommsV2.handoffPendingAt': 1 })
    .limit(Math.max(1, Number(limit) || 100))
    .lean();

  if (dryRun) {
    return {
      dryRun: true,
      candidates: rows.length,
      rows: rows.map((row) => ({
        bookingId: String(row._id),
        status: row.status,
        pendingSince: row.arrivalCommsV2?.handoffPendingAt || null
      }))
    };
  }

  const results = [];
  for (const row of rows) {
    const bookingId = row._id;
    // eslint-disable-next-line no-await-in-loop
    const result = await scheduleArrivalForConfirmedBooking({
      bookingId,
      source: 'handoff_sweep',
      now: at
    });
    if (isTerminalHandoffResult(result)) {
      // eslint-disable-next-line no-await-in-loop
      await clearArrivalHandoffPending({ bookingId, now: at });
      results.push({ bookingId: String(bookingId), outcome: 'completed', result });
    } else {
      if (result?.skipped !== 'automation_disabled') {
        // eslint-disable-next-line no-await-in-loop
        await recordHandoffFailure({
          bookingId,
          source: 'handoff_sweep',
          error: result?.skipped || 'non_terminal',
          now: at
        });
      }
      results.push({ bookingId: String(bookingId), outcome: 'retry', result });
    }
  }
  return {
    dryRun: false,
    candidates: rows.length,
    completed: results.filter((row) => row.outcome === 'completed').length,
    retrying: results.filter((row) => row.outcome === 'retry').length,
    results
  };
}

module.exports = {
  MRI_CATEGORY,
  scheduleArrivalForConfirmedBooking,
  scheduleArrivalForConfirmedBookingSafely,
  markArrivalHandoffPending,
  clearArrivalHandoffPending,
  isTerminalHandoffResult,
  sweepPendingArrivalHandoffs,
  openHandoffFailureReview
};
