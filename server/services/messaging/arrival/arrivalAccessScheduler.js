'use strict';

/**
 * T-24h access communication scheduler.
 *
 * Separate stream from the T-3 arrival email. It reuses the same durable
 * ScheduledMessageJob queue and generation fence, but has its own rule keys,
 * revision state and dispatch identities so the two emails cannot suppress
 * each other.
 */

const mongoose = require('mongoose');
const moment = require('moment-timezone');
const Booking = require('../../../models/Booking');
const ScheduledMessageJob = require('../../../models/ScheduledMessageJob');
const MessageDispatch = require('../../../models/MessageDispatch');
const { PROPERTY_TIMEZONE } = require('../../../utils/dateTime');
const {
  isArrivalAccessEmailEnabled,
  isArrivalAccessRuleKey,
  accessRuleKeyForPropertyKind
} = require('./arrivalFeatureFlags');
const { resolveArrivalStayContext } = require('./arrivalStayResolver');
const {
  resolveAccessArrivalSchedule,
  applyCorrectionCoalesce
} = require('./arrivalSchedulePolicy');
const {
  buildAccessStateKey,
  readAccessComms,
  accessStateMatchesLastCommunicated
} = require('./arrivalAccessCommunicationRevision');
const { buildInitialAccessArrivalIdempotencyKey } = require('./arrivalDispatchIdentity');
const {
  upsertArrivalJob,
  isEligibleBooking
} = require('./arrivalAutomationScheduler');

const ACCESS_MRI_CATEGORY = 'comms_arrival_access_requires_review';
const CANCELABLE = Object.freeze(['scheduled', 'claimed']);

function logLine(level, phase, fields) {
  const payload = JSON.stringify({ source: 'arrival-access-v2', phase, ...fields });
  if (level === 'error') console.error(payload);
  else if (level === 'warn') console.warn(payload);
  else console.log(payload);
}

async function safeOpenMri(params) {
  try {
    const { openManualReviewItem } = require('../../ops/ingestion/manualReviewService');
    return await openManualReviewItem(params);
  } catch (err) {
    logLine('error', 'mri_open_failed', { error: err?.message || String(err) });
    return null;
  }
}

function accessRuleKeys() {
  return [
    'arrival_access_day_before_cabin',
    'arrival_access_day_before_valley'
  ];
}

async function cancelActiveAccessJobs({ bookingId, reason }) {
  const res = await ScheduledMessageJob.updateMany(
    {
      bookingId,
      ruleKey: { $in: accessRuleKeys() },
      status: { $in: [...CANCELABLE] }
    },
    {
      $set: {
        status: 'cancelled',
        cancelReason: reason,
        cancelActor: 'arrival-access-v2',
        claimedBy: null,
        claimedAt: null,
        visibilityTimeoutAt: null
      }
    }
  );
  return { cancelled: res.modifiedCount || 0 };
}

async function findAcceptedAccessInitial(bookingId) {
  const key = buildInitialAccessArrivalIdempotencyKey(bookingId);
  return MessageDispatch.findOne({ idempotencyKey: key, status: 'accepted' }).lean();
}

async function markAccessCommunicated({ bookingId, revision, stateKey }) {
  await Booking.updateOne(
    { _id: bookingId },
    {
      $set: {
        'arrivalCommsV2.lastAccessCommunicatedRevision': revision,
        'arrivalCommsV2.lastAccessCommunicatedStateKey': stateKey,
        'arrivalCommsV2.pendingAccessCorrectionRevision': null
      },
      $max: { 'arrivalCommsV2.accessCommunicationRevision': revision }
    }
  );
}

async function allocateAccessCorrectionRevision(bookingId) {
  const updated = await Booking.findOneAndUpdate(
    { _id: bookingId },
    { $inc: { 'arrivalCommsV2.accessCommunicationRevision': 1 } },
    { new: true }
  ).lean();
  const revision = Number(updated?.arrivalCommsV2?.accessCommunicationRevision) || 1;
  await Booking.updateOne(
    { _id: bookingId },
    { $set: { 'arrivalCommsV2.pendingAccessCorrectionRevision': revision } }
  );
  return revision;
}

async function clearPendingAccessCorrection(bookingId) {
  await Booking.updateOne(
    { _id: bookingId },
    {
      $set: {
        'arrivalCommsV2.pendingAccessCorrectionRevision': null,
        'arrivalCommsV2.accessCoalesceUntil': null
      }
    }
  );
}

/**
 * @param {object} params
 * @param {number} params.scheduleGeneration generation already allocated by the T-3 sync
 */
async function syncAccessArrivalAutomationForBooking({
  bookingId,
  scheduleGeneration,
  reason = 'sync',
  now = new Date(),
  force = false
} = {}) {
  if (!isArrivalAccessEmailEnabled() && force !== true) {
    return { ran: false, skipped: 'access_email_disabled' };
  }
  if (bookingId == null || !mongoose.isValidObjectId(bookingId)) {
    return { ran: false, skipped: 'invalid_booking_id' };
  }

  const booking = await Booking.findById(bookingId);
  if (!booking) return { ran: true, skipped: 'booking_missing' };

  const eligibility = isEligibleBooking(booking);
  if (!eligibility.ok) {
    const cancelled = await cancelActiveAccessJobs({
      bookingId: booking._id,
      reason: `ineligible:${eligibility.reason}`
    });
    if (eligibility.reason === 'cancelled') {
      await clearPendingAccessCorrection(booking._id);
    }
    return { ran: true, skipped: eligibility.reason, cancelled: cancelled.cancelled };
  }

  const stay = await resolveArrivalStayContext(booking);
  if (!stay.ok) {
    await cancelActiveAccessJobs({ bookingId: booking._id, reason: 'property_unresolved' });
    await safeOpenMri({
      category: ACCESS_MRI_CATEGORY,
      severity: 'high',
      entityType: 'Booking',
      entityId: String(booking._id),
      title: 'Access automation: property unresolved',
      details: stay.message || 'Unable to resolve access stay context',
      provenance: { source: 'arrival-access-v2', sourceReference: reason },
      evidence: { code: stay.code || null }
    });
    return { ran: true, skipped: 'property_unresolved' };
  }

  const ruleKey = accessRuleKeyForPropertyKind(stay.propertyKind);
  if (!ruleKey || !isArrivalAccessRuleKey(ruleKey)) {
    return { ran: true, skipped: 'unsupported_property' };
  }

  const stateKey = buildAccessStateKey(booking, stay.propertyKind);
  const comms = readAccessComms(booking);
  const acceptedDispatch = await findAcceptedAccessInitial(booking._id);
  const acceptedInitial = Boolean(acceptedDispatch);
  const initialDone = acceptedInitial || comms.lastCommunicatedRevision != null;

  await cancelActiveAccessJobs({
    bookingId: booking._id,
    reason: `reschedule:${reason}`
  });

  const schedule = resolveAccessArrivalSchedule({ checkIn: booking.checkIn, now });
  if (!schedule.ok) {
    await clearPendingAccessCorrection(booking._id);
    await safeOpenMri({
      category: ACCESS_MRI_CATEGORY,
      severity: 'medium',
      entityType: 'Booking',
      entityId: String(booking._id),
      title: 'Access automation: operator review required',
      details: schedule.message,
      provenance: { source: 'arrival-access-v2', sourceReference: reason },
      evidence: { code: schedule.code, cutoffUtc: schedule.cutoffUtc || null }
    });
    return { ran: true, skipped: schedule.code, needsOperatorReview: true };
  }

  const genCheck = await Booking.findById(booking._id)
    .select('arrivalCommsV2.scheduleGeneration')
    .lean();
  if (
    scheduleGeneration != null &&
    Number(genCheck?.arrivalCommsV2?.scheduleGeneration) !== Number(scheduleGeneration)
  ) {
    return { ran: true, superseded: true };
  }

  if (!initialDone) {
    const job = await upsertArrivalJob({
      booking,
      ruleKey,
      propertyKind: stay.propertyKind,
      scheduledForUtc: schedule.scheduledForUtc,
      scheduledForSofiaIso: schedule.scheduledForSofiaIso,
      purpose: 'initial',
      revision: null,
      scheduleGeneration,
      stateKey,
      extraPayload: { arrivalEmailKind: 'access' }
    });
    logLine('log', 'access_scheduled_initial', {
      bookingId: String(booking._id),
      jobId: job.jobId,
      mode: schedule.mode,
      scheduledFor: schedule.scheduledForUtc.toISOString()
    });
    return {
      ran: true,
      purpose: 'initial',
      mode: schedule.mode,
      job,
      stateKey
    };
  }

  if (accessStateMatchesLastCommunicated(comms, stateKey)) {
    await clearPendingAccessCorrection(booking._id);
    return { ran: true, purpose: 'noop', reason: 'state_matches_last_access' };
  }

  if (acceptedInitial && comms.lastCommunicatedStateKey == null) {
    const acceptedStateKey = acceptedDispatch?.details?.stateKey || null;
    if (!acceptedStateKey || acceptedStateKey === stateKey) {
      await Booking.updateOne(
        { _id: booking._id },
        {
          $set: {
            'arrivalCommsV2.lastAccessCommunicatedRevision': 0,
            'arrivalCommsV2.lastAccessCommunicatedStateKey': stateKey,
            'arrivalCommsV2.pendingAccessCorrectionRevision': null
          }
        }
      );
      return { ran: true, purpose: 'noop', reason: 'baselined_manual_access_initial' };
    }
    // Accepted dispatch proves an older state was sent; fall through to a correction.
  }

  const revision = await allocateAccessCorrectionRevision(booking._id);
  const coalesced = applyCorrectionCoalesce({
    desiredUtc: schedule.scheduledForUtc,
    now,
    cutoffUtc: schedule.cutoffUtc
  });
  if (!coalesced.ok) {
    await safeOpenMri({
      category: ACCESS_MRI_CATEGORY,
      severity: 'medium',
      entityType: 'Booking',
      entityId: String(booking._id),
      title: 'Access correction past cutoff',
      details: coalesced.message,
      provenance: { source: 'arrival-access-v2', sourceReference: reason },
      evidence: { revision, code: coalesced.code }
    });
    return { ran: true, skipped: coalesced.code, revision };
  }

  await Booking.updateOne(
    { _id: booking._id },
    { $set: { 'arrivalCommsV2.accessCoalesceUntil': coalesced.coalesceUntil } }
  );

  const job = await upsertArrivalJob({
    booking,
    ruleKey,
    propertyKind: stay.propertyKind,
    scheduledForUtc: coalesced.scheduledForUtc,
    scheduledForSofiaIso: moment.tz(coalesced.scheduledForUtc, PROPERTY_TIMEZONE).format(),
    purpose: 'correction',
    revision,
    scheduleGeneration,
    stateKey,
    extraPayload: { arrivalEmailKind: 'access' }
  });

  logLine('log', 'access_scheduled_correction', {
    bookingId: String(booking._id),
    jobId: job.jobId,
    revision,
    scheduledFor: coalesced.scheduledForUtc.toISOString()
  });

  return { ran: true, purpose: 'correction', revision, job, stateKey };
}

module.exports = {
  ACCESS_MRI_CATEGORY,
  syncAccessArrivalAutomationForBooking,
  cancelActiveAccessJobs,
  markAccessCommunicated,
  clearPendingAccessCorrection
};
