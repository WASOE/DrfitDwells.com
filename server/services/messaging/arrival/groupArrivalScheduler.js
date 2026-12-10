'use strict';

/**
 * Whole-location (group) arrival automation V2.
 *
 * One parent-level communication per LocationBooking. It uses the same durable
 * ScheduledMessageJob queue, generation fence, cutoff policy and dispatch
 * outbox as per-booking arrivals, but is location-scoped so suppressed child
 * booking rows never receive individual arrival emails.
 */

const mongoose = require('mongoose');
const moment = require('moment-timezone');
const LocationBooking = require('../../../models/LocationBooking');
const ScheduledMessageJob = require('../../../models/ScheduledMessageJob');
const { PROPERTY_TIMEZONE } = require('../../../utils/dateTime');
const { isArrivalAutomationAuthorized } = require('./arrivalFeatureFlags');
const {
  resolveAutomaticArrivalSchedule,
  applyCorrectionCoalesce
} = require('./arrivalSchedulePolicy');

const GROUP_RULE_KEY = 'arrival_group_pre_arrival_valley';
const GROUP_PROPERTY_KIND = 'valley';
const MRI_CATEGORY = 'comms_arrival_group_automation_requires_review';

function logLine(level, phase, fields) {
  const payload = JSON.stringify({ source: 'group-arrival-scheduler', phase, ...fields });
  if (level === 'error') console.error(payload);
  else if (level === 'warn') console.warn(payload);
  else console.log(payload);
}

function sofiaDayKey(value) {
  if (value == null) return '';
  const m = moment.tz(value, PROPERTY_TIMEZONE);
  return m.isValid() ? m.format('YYYY-MM-DD') : '';
}

function buildGroupStateKey(locationBooking) {
  return [
    sofiaDayKey(locationBooking?.checkIn),
    sofiaDayKey(locationBooking?.checkOut),
    String(locationBooking?.locationKey || ''),
    String(locationBooking?.adults || ''),
    String(locationBooking?.children || '')
  ].join('|');
}

function readGroupComms(locationBooking) {
  const raw = locationBooking?.arrivalCommsV2;
  return {
    scheduleGeneration: Number(raw?.scheduleGeneration) || 0,
    communicationRevision: Number(raw?.communicationRevision) || 0,
    lastCommunicatedRevision:
      raw?.lastCommunicatedRevision == null ? null : Number(raw.lastCommunicatedRevision),
    lastCommunicatedStateKey: raw?.lastCommunicatedStateKey || null
  };
}

async function safeOpenReview({ locationBookingId, title, details, evidence }) {
  try {
    const { openManualReviewItem } = require('../../ops/ingestion/manualReviewService');
    return await openManualReviewItem({
      category: MRI_CATEGORY,
      severity: 'high',
      entityType: 'LocationBooking',
      entityId: String(locationBookingId),
      title: title || 'Group arrival automation requires review',
      details: details || '',
      provenance: {
        source: 'group-arrival-scheduler',
        sourceReference: MRI_CATEGORY
      },
      evidence: evidence || {}
    });
  } catch (err) {
    logLine('error', 'mri_failed', { error: err?.message || String(err) });
    return null;
  }
}

async function bumpGroupScheduleGeneration(locationBookingId) {
  return LocationBooking.findOneAndUpdate(
    { _id: locationBookingId },
    { $inc: { 'arrivalCommsV2.scheduleGeneration': 1 } },
    { new: true }
  ).lean();
}

async function cancelActiveGroupJobs({ locationBookingId, reason, exceptJobId = null }) {
  const filter = {
    locationBookingId: locationBookingId,
    status: { $in: ['scheduled', 'claimed'] }
  };
  if (exceptJobId) filter._id = { $ne: exceptJobId };
  const res = await ScheduledMessageJob.updateMany(filter, {
    $set: {
      status: 'cancelled',
      cancelReason: reason,
      cancelActor: 'group-arrival-scheduler',
      claimedBy: null,
      claimedAt: null,
      visibilityTimeoutAt: null
    }
  });
  return Number(res.modifiedCount || 0);
}

/**
 * Materialize the single group arrival job for a parent booking.
 *
 * @returns {Promise<{ran:boolean, skipped?:string, jobId?:string, scheduledFor?:Date}>}
 */
async function syncGroupArrivalAutomationForLocationBooking({
  locationBookingId,
  reason = 'sync',
  now = new Date(),
  force = false
} = {}) {
  if (locationBookingId == null || !mongoose.isValidObjectId(locationBookingId)) {
    return { ran: false, skipped: 'invalid_location_booking_id' };
  }
  if (!isArrivalAutomationAuthorized() && force !== true) {
    return { ran: false, skipped: 'automation_disabled' };
  }

  const locationBooking = await LocationBooking.findById(locationBookingId).lean();
  if (!locationBooking) return { ran: false, skipped: 'location_booking_missing' };

  if (locationBooking.status === 'cancelled' || locationBooking.status === 'completed') {
    const cancelled = await cancelActiveGroupJobs({
      locationBookingId,
      reason: `ineligible:${locationBooking.status}`
    });
    return { ran: true, skipped: locationBooking.status, cancelled };
  }

  if (
    locationBooking.status !== 'confirmed' &&
    locationBooking.status !== 'in_house'
  ) {
    return { ran: true, skipped: `status_${locationBooking.status || 'unknown'}` };
  }

  if (String(locationBooking.locationKey || '') !== GROUP_PROPERTY_KIND) {
    return { ran: true, skipped: `unsupported_location_${locationBooking.locationKey || ''}` };
  }

  const email = locationBooking.guestInfo?.email;
  if (!email || !String(email).includes('@')) {
    await safeOpenReview({
      locationBookingId,
      details: 'Group booking has no usable guest email; no arrival communication can be sent.',
      evidence: { reason: 'missing_guest_email' }
    });
    return { ran: true, skipped: 'missing_email' };
  }

  const bumped = await bumpGroupScheduleGeneration(locationBookingId);
  const generation = Number(bumped?.arrivalCommsV2?.scheduleGeneration) || 0;
  const comms = readGroupComms(bumped);
  const stateKey = buildGroupStateKey(bumped);

  const schedule = resolveAutomaticArrivalSchedule({
    checkIn: locationBooking.checkIn,
    now
  });
  if (!schedule.ok) {
    const cancelled = await cancelActiveGroupJobs({
      locationBookingId,
      reason: `schedule:${schedule.code}`
    });
    await safeOpenReview({
      locationBookingId,
      details:
        'Automatic group arrival is past the check-in cutoff; no late email is sent. ' +
        'Handle this group arrival manually if still appropriate.',
      evidence: {
        reason: schedule.code,
        cutoffUtc: schedule.cutoffUtc || null,
        nominalUtc: schedule.nominalUtc || null
      }
    });
    return { ran: true, skipped: schedule.code, cancelled, scheduleGeneration: generation };
  }

  const initialAlreadyCommunicated = comms.lastCommunicatedRevision != null;
  const itineraryChanged =
    initialAlreadyCommunicated &&
    comms.lastCommunicatedStateKey != null &&
    comms.lastCommunicatedStateKey !== stateKey;

  let scheduledFor = schedule.scheduledForUtc;
  let kind = 'initial';
  let revision = null;
  if (itineraryChanged) {
    const coalesced = applyCorrectionCoalesce({
      desiredUtc: new Date(now.getTime()),
      now,
      cutoffUtc: schedule.cutoffUtc
    });
    if (!coalesced.ok) {
      const cancelled = await cancelActiveGroupJobs({
        locationBookingId,
        reason: 'correction:past_cutoff'
      });
      await safeOpenReview({
        locationBookingId,
        details: 'Group itinerary changed too close to arrival for an automatic correction.',
        evidence: { reason: coalesced.code, stateKey, previousStateKey: comms.lastCommunicatedStateKey }
      });
      return { ran: true, skipped: coalesced.code, cancelled, scheduleGeneration: generation };
    }
    scheduledFor = coalesced.scheduledForUtc;
    kind = 'correction';
    revision = comms.communicationRevision + 1;
    await LocationBooking.updateOne(
      { _id: locationBookingId },
      {
        $set: {
          'arrivalCommsV2.communicationRevision': revision,
          'arrivalCommsV2.pendingCorrectionRevision': revision
        }
      }
    );
  }

  const scheduledForSofia = moment.tz(scheduledFor, PROPERTY_TIMEZONE).format();

  let job;
  try {
    job = await ScheduledMessageJob.findOneAndUpdate(
      {
        locationBookingId,
        ruleKey: GROUP_RULE_KEY,
        scheduledFor
      },
      {
        $setOnInsert: {
          ruleKey: GROUP_RULE_KEY,
          ruleVersionAtSchedule: 1,
          bookingId: null,
          locationBookingId,
          audience: 'guest',
          propertyKind: GROUP_PROPERTY_KIND,
          scheduledFor,
          scheduledForSofia,
          status: 'scheduled',
          attemptCount: 0,
          maxAttempts: 3
        },
        $set: {
          'payloadSnapshot.arrivalAutomationV2': true,
          'payloadSnapshot.groupArrival': true,
          'payloadSnapshot.scheduleGeneration': generation,
          'payloadSnapshot.stateKey': stateKey,
          'payloadSnapshot.kind': kind,
          'payloadSnapshot.revision': revision,
          'payloadSnapshot.scheduledForSofia': scheduledForSofia
        }
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  } catch (err) {
    if (err?.code === 11000) {
      job = await ScheduledMessageJob.findOne({
        locationBookingId,
        ruleKey: GROUP_RULE_KEY,
        scheduledFor
      }).lean();
    } else {
      throw err;
    }
  }

  // Generation fence: anything older/other-state is superseded.
  await cancelActiveGroupJobs({
    locationBookingId,
    reason: `superseded:${reason}`,
    exceptJobId: job?._id || null
  });

  return {
    ran: true,
    jobId: job ? String(job._id) : null,
    scheduledFor,
    scheduledForSofia,
    kind,
    revision,
    scheduleGeneration: generation
  };
}

module.exports = {
  GROUP_RULE_KEY,
  GROUP_PROPERTY_KIND,
  MRI_CATEGORY,
  buildGroupStateKey,
  readGroupComms,
  syncGroupArrivalAutomationForLocationBooking,
  cancelActiveGroupJobs
};
