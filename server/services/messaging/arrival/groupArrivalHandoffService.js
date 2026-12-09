'use strict';

/**
 * Whole-location (group) arrival handoff.
 *
 * The arrival scheduler authority is Booking-scoped: one job per
 * confirmed accommodation booking. Whole-Valley buyouts create a
 * LocationBooking parent plus suppressed child Booking rows (by design, so
 * one group communication is sent instead of four child emails). There is no
 * automated group arrival template in the current V2 contract.
 *
 * This service records an idempotent, audited Ops handoff instead of inventing
 * a parallel scheduler. The handoff is a ManualReviewItem keyed by the parent
 * LocationBooking, so it survives crashes and cannot duplicate. Ops resolves it
 * after sending one group arrival communication. Coverage monitoring treats an
 * open handoff as an actionable gap and a resolved handoff as covered.
 */

const mongoose = require('mongoose');
const LocationBooking = require('../../../models/LocationBooking');
const { formatSofiaDateOnly } = require('../../../utils/dateTime');

const GROUP_HANDOFF_CATEGORY = 'comms_arrival_group_handoff';

function logLine(level, phase, fields) {
  const payload = JSON.stringify({
    source: 'group-arrival-handoff',
    phase,
    ...fields
  });
  if (level === 'error') console.error(payload);
  else if (level === 'warn') console.warn(payload);
  else console.log(payload);
}

function maskEmail(value) {
  const email = value == null ? '' : String(value).trim();
  if (!email.includes('@')) return null;
  const [local, domain] = email.split('@');
  return `${local.slice(0, 1)}***@${domain}`;
}

/**
 * Create (or refresh) the idempotent group arrival handoff.
 * Never sends email. Never throws for normal ineligible states.
 */
async function ensureGroupArrivalHandoff({
  locationBooking,
  childBookingIds = null,
  source = 'location_checkout',
  now = new Date()
} = {}) {
  const id = locationBooking?._id || locationBooking || null;
  if (id == null || !mongoose.isValidObjectId(id)) {
    return { ok: false, skipped: 'invalid_location_booking' };
  }

  const booking =
    locationBooking && typeof locationBooking === 'object' && locationBooking.guestInfo
      ? locationBooking
      : await LocationBooking.findById(id).lean();
  if (!booking) return { ok: false, skipped: 'location_booking_missing' };
  if (booking.status && booking.status !== 'confirmed') {
    return { ok: false, skipped: `status_${booking.status}` };
  }
  const email = booking.guestInfo?.email;
  if (!email || !String(email).includes('@')) {
    return { ok: false, skipped: 'missing_guest_email' };
  }

  const checkIn = booking.checkIn ? formatSofiaDateOnly(booking.checkIn) : null;
  const checkOut = booking.checkOut ? formatSofiaDateOnly(booking.checkOut) : null;
  const children = Array.isArray(childBookingIds)
    ? childBookingIds
    : booking.childBookingIds || [];

  const { openManualReviewItem } = require('../../ops/ingestion/manualReviewService');
  const ManualReviewItem = require('../../../models/ManualReviewItem');

  // Never reopen a handoff that Ops has already completed.
  const resolved = await ManualReviewItem.findOne({
    category: GROUP_HANDOFF_CATEGORY,
    entityType: 'LocationBooking',
    entityId: String(booking._id),
    status: 'resolved'
  })
    .select('_id resolution.resolvedAt')
    .lean();
  if (resolved) {
    return {
      ok: true,
      reviewId: String(resolved._id),
      idempotent: true,
      skipped: 'already_resolved'
    };
  }

  const review = await openManualReviewItem({
    category: GROUP_HANDOFF_CATEGORY,
    severity: 'high',
    entityType: 'LocationBooking',
    entityId: String(booking._id),
    title: 'Whole-Valley arrival communication required',
    details:
      'Send one group arrival communication for this whole-Valley booking. ' +
      'Child reservations are intentionally suppressed; do not send four separate child arrival emails. ' +
      'Resolve this item after the group communication is confirmed.',
    provenance: {
      source: 'location-checkout',
      sourceReference: GROUP_HANDOFF_CATEGORY
    },
    evidence: {
      locationBookingId: String(booking._id),
      checkIn,
      checkOut,
      childBookingIds: children.map(String),
      childCount: children.length,
      guestEmailMasked: maskEmail(email),
      requestedBy: source || 'location_checkout'
    }
  });

  logLine('log', 'handoff_recorded', {
    locationBookingId: String(booking._id),
    reviewId: review?._id ? String(review._id) : null,
    source
  });

  return {
    ok: true,
    reviewId: review?._id ? String(review._id) : null,
    idempotent: Boolean(review)
  };
}

async function ensureGroupArrivalHandoffSafely(params = {}) {
  try {
    return await ensureGroupArrivalHandoff(params);
  } catch (err) {
    logLine('error', 'handoff_failed', {
      locationBookingId: params?.locationBooking?._id
        ? String(params.locationBooking._id)
        : null,
      error: err?.message || String(err)
    });
    return {
      ok: false,
      skipped: 'handoff_error',
      error: err?.message || String(err)
    };
  }
}

module.exports = {
  GROUP_HANDOFF_CATEGORY,
  ensureGroupArrivalHandoff,
  ensureGroupArrivalHandoffSafely
};
