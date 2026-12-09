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
  return { ran: true, result };
}

/**
 * Safe wrapper for post-commit side effects. Never throws.
 */
async function scheduleArrivalForConfirmedBookingSafely({
  booking = null,
  bookingId = null,
  source = 'handoff',
  now = new Date(),
  force = false
} = {}) {
  const id = bookingId || booking?._id || null;
  try {
    const result = await scheduleArrivalForConfirmedBooking({
      bookingId: id,
      source,
      now,
      force
    });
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
      await openHandoffFailureReview({ bookingId: id, source, error: err });
    }
    return {
      ran: false,
      skipped: 'handoff_error',
      error: err?.message || String(err)
    };
  }
}

module.exports = {
  MRI_CATEGORY,
  scheduleArrivalForConfirmedBooking,
  scheduleArrivalForConfirmedBookingSafely,
  openHandoffFailureReview
};
