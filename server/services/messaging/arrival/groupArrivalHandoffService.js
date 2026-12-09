'use strict';

/**
 * Backwards-compatible whole-location arrival entry point.
 *
 * Group arrival is now automated over the same V2 ScheduledMessageJob queue
 * (`groupArrivalScheduler`). This module keeps the old call sites working and
 * returns a small result object; it no longer records a manual Ops handoff.
 */

const mongoose = require('mongoose');
const {
  syncGroupArrivalAutomationForLocationBooking
} = require('./groupArrivalScheduler');

const GROUP_HANDOFF_CATEGORY = 'comms_arrival_group_handoff';

async function ensureGroupArrivalHandoff({
  locationBooking,
  source = 'location_checkout',
  now = new Date()
} = {}) {
  const id = locationBooking?._id || locationBooking || null;
  if (id == null || !mongoose.isValidObjectId(id)) {
    return { ok: false, skipped: 'invalid_location_booking' };
  }
  const result = await syncGroupArrivalAutomationForLocationBooking({
    locationBookingId: id,
    reason: source,
    now
  });
  return {
    ok: result.ran === true,
    skipped: result.skipped || null,
    jobId: result.jobId || null,
    scheduledFor: result.scheduledFor || null
  };
}

async function ensureGroupArrivalHandoffSafely(params = {}) {
  try {
    return await ensureGroupArrivalHandoff(params);
  } catch (err) {
    console.error(
      JSON.stringify({
        source: 'group-arrival-handoff',
        phase: 'handoff_failed',
        locationBookingId: params?.locationBooking?._id
          ? String(params.locationBooking._id)
          : null,
        error: err?.message || String(err)
      })
    );
    return { ok: false, skipped: 'handoff_error', error: err?.message || String(err) };
  }
}

module.exports = {
  GROUP_HANDOFF_CATEGORY,
  ensureGroupArrivalHandoff,
  ensureGroupArrivalHandoffSafely
};
