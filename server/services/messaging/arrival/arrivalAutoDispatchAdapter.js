'use strict';

/**
 * Dispatch adapter: claimed allowlisted ScheduledMessageJob → sendArrivalEmailV2.
 *
 * Revalidates booking eligibility, schedule generation, and itinerary state
 * immediately before SMTP. Never sends WhatsApp. Never uses shadow success.
 */

const mongoose = require('mongoose');
const Booking = require('../../../models/Booking');
const ScheduledMessageJob = require('../../../models/ScheduledMessageJob');
const {
  isArrivalAutomationAuthorized,
  isArrivalAutomationRuleKey,
  isArrivalAccessRuleKey,
  isArrivalAccessEmailEnabled
} = require('./arrivalFeatureFlags');
const { resolveArrivalStayContext } = require('./arrivalStayResolver');
const { resolveAccessArrivalSchedule } = require('./arrivalSchedulePolicy');
const {
  buildArrivalStateKey,
  readArrivalComms,
  stateMatchesLastCommunicated
} = require('./arrivalCommunicationRevision');
const {
  sendArrivalEmailV2,
  sendGroupArrivalEmailV2
} = require('./arrivalEmailSendService');
const {
  markCommunicated,
  markInitialBaseline,
  syncArrivalAutomationForBooking
} = require('./arrivalAutomationScheduler');
const { resolveAutomaticArrivalSchedule } = require('./arrivalSchedulePolicy');

function logLine(level, phase, fields) {
  const payload = JSON.stringify({ source: 'arrival-auto-dispatch', phase, ...fields });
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

async function transitionJob(jobId, $set) {
  return ScheduledMessageJob.findOneAndUpdate(
    { _id: jobId, status: 'claimed' },
    { $set },
    { new: true }
  );
}

/**
 * T-24h access dispatch. Credentials are resolved at send time; a missing or
 * mismatched credential fails closed and opens operator review.
 */
async function processAccessArrivalJob(job, { now = new Date() } = {}) {
  const { buildAccessStateKey, readAccessComms } = require('./arrivalAccessCommunicationRevision');
  const { markAccessCommunicated } = require('./arrivalAccessScheduler');

  if (!isArrivalAccessEmailEnabled()) {
    await transitionJob(job._id, {
      status: 'cancelled',
      cancelReason: 'access_email_disabled',
      cancelActor: 'arrival-auto-dispatch'
    });
    return { ran: true, terminal: 'cancelled', reason: 'access_email_disabled' };
  }

  const booking = await Booking.findById(job.bookingId);
  if (!booking) {
    await transitionJob(job._id, { status: 'failed', lastError: 'booking_missing' });
    return { ran: true, terminal: 'failed', reason: 'booking_missing' };
  }
  if (booking.status === 'cancelled') {
    await transitionJob(job._id, {
      status: 'cancelled',
      cancelReason: 'booking_cancelled_at_dispatch',
      cancelActor: 'arrival-auto-dispatch'
    });
    return { ran: true, terminal: 'cancelled', reason: 'booking_cancelled' };
  }
  if (booking.status !== 'confirmed' && booking.status !== 'checked_in') {
    await transitionJob(job._id, {
      status: 'skipped_status_guard',
      lastError: `status:${booking.status}`
    });
    return { ran: true, terminal: 'skipped_status_guard' };
  }

  const currentGeneration = Number(booking.arrivalCommsV2?.scheduleGeneration) || 0;
  if (Number(job.payloadSnapshot?.scheduleGeneration) !== currentGeneration) {
    await transitionJob(job._id, {
      status: 'cancelled',
      cancelReason: 'superseded_generation',
      cancelActor: 'arrival-auto-dispatch'
    });
    return { ran: true, terminal: 'cancelled', reason: 'superseded_generation' };
  }

  const stay = await resolveArrivalStayContext(booking);
  if (!stay.ok) {
    await transitionJob(job._id, { status: 'failed', lastError: 'property_unresolved' });
    await safeOpenMri({
      category: 'comms_arrival_access_requires_review',
      severity: 'high',
      entityType: 'Booking',
      entityId: String(booking._id),
      title: 'Access email: property unresolved',
      details: stay.message || 'Unable to resolve access stay context',
      provenance: { source: 'arrival-access-v2', sourceReference: `job:${String(job._id)}` },
      evidence: { code: stay.code || null }
    });
    return { ran: true, terminal: 'failed', reason: 'property_unresolved' };
  }

  const currentStateKey = buildAccessStateKey(booking, stay.propertyKind);
  if (String(job.payloadSnapshot?.stateKey || '') !== currentStateKey) {
    await transitionJob(job._id, {
      status: 'cancelled',
      cancelReason: 'stale_access_state',
      cancelActor: 'arrival-auto-dispatch'
    });
    return { ran: true, terminal: 'cancelled', reason: 'stale_access_state' };
  }

  // Re-check the cutoff at dispatch time, not only at scheduling time. A job
  // claimed after check-in day 12:00 Sofia must not send a late access email.
  const accessSchedule = resolveAccessArrivalSchedule({
    checkIn: booking.checkIn,
    now
  });
  if (!accessSchedule.ok) {
    await transitionJob(job._id, {
      status: 'cancelled',
      cancelReason: `access_cutoff:${accessSchedule.code}`,
      cancelActor: 'arrival-auto-dispatch'
    });
    await safeOpenMri({
      category: 'comms_arrival_access_requires_review',
      severity: 'medium',
      entityType: 'Booking',
      entityId: String(booking._id),
      title: 'Access email past cutoff',
      details:
        'The access job was claimed after the check-in day cutoff; no late email was sent.',
      provenance: { source: 'arrival-access-v2', sourceReference: `job:${String(job._id)}` },
      evidence: {
        code: accessSchedule.code,
        cutoffUtc: accessSchedule.cutoffUtc || null,
        scheduledFor: job.scheduledFor || null
      }
    });
    return { ran: true, terminal: 'cancelled', reason: accessSchedule.code };
  }

  const payloadUnitId = job.payloadSnapshot?.unitId ? String(job.payloadSnapshot.unitId) : null;
  const bookingUnitId = booking.unitId ? String(booking.unitId) : null;
  if (payloadUnitId !== bookingUnitId) {
    await transitionJob(job._id, {
      status: 'cancelled',
      cancelReason: 'unit_changed_before_access_send',
      cancelActor: 'arrival-auto-dispatch'
    });
    return { ran: true, terminal: 'cancelled', reason: 'unit_changed' };
  }

  const kind = job.payloadSnapshot?.purpose === 'correction' ? 'correction' : 'send';
  const revision =
    job.payloadSnapshot?.revision != null ? Number(job.payloadSnapshot.revision) : null;
  let sendResult;
  try {
    sendResult = await sendArrivalEmailV2({
      booking,
      kind,
      revision,
      purpose: 'access',
      ruleKey: job.ruleKey,
      scheduledMessageJobId: job._id,
      lifecycleSource: 'automatic',
      actor: { id: 'arrival-auto-dispatch', role: 'system' }
    });
  } catch (err) {
    const code = err?.code || 'access_send_failed';
    await transitionJob(job._id, {
      status: 'failed',
      lastError: `${code}:${err?.message || 'unknown'}`.slice(0, 200)
    });
    await safeOpenMri({
      category: 'comms_arrival_access_requires_review',
      severity: 'high',
      entityType: 'Booking',
      entityId: String(booking._id),
      title: 'Access email requires review',
      details: err?.message || String(err),
      provenance: { source: 'arrival-access-v2', sourceReference: `job:${String(job._id)}` },
      evidence: {
        code,
        missing: err?.details?.missing || err?.missing || null,
        unitId: bookingUnitId
      }
    });
    return { ran: true, terminal: 'failed', reason: code };
  }

  if (sendResult?.ok === true) {
    await transitionJob(job._id, { status: 'sent', lastError: null });
    const revisionValue = kind === 'correction' ? revision : 0;
    await markAccessCommunicated({
      bookingId: booking._id,
      revision: revisionValue,
      stateKey: currentStateKey
    });
    const comms = readAccessComms(booking);
    if (comms.coalesceUntil) {
      await Booking.updateOne(
        { _id: booking._id },
        { $set: { 'arrivalCommsV2.accessCoalesceUntil': null } }
      );
    }
    return { ran: true, terminal: 'sent', dispatchId: sendResult.dispatchId || null };
  }

  if (sendResult?.uncertain || sendResult?.duplicate) {
    await transitionJob(job._id, {
      status: 'claimed',
      lastError: `access_dispatch_uncertain:${sendResult?.code || 'unknown'}`.slice(0, 200)
    });
    return { ran: true, terminal: 'operator_review', reason: sendResult?.code || 'uncertain' };
  }

  if (sendResult?.retriable) {
    return { ran: true, retry: true, sendResult };
  }

  await transitionJob(job._id, {
    status: 'failed',
    lastError: sendResult?.code || 'access_send_failed'
  });
  return { ran: true, terminal: 'failed', reason: sendResult?.code || 'access_send_failed' };
}

/**
 * Whole-location parent dispatch. Exactly one email per LocationBooking.
 */
async function processGroupArrivalAutomationJob(job, { now = new Date() } = {}) {
  const { buildGroupStateKey, readGroupComms } = require('./groupArrivalScheduler');
  const LocationBooking = require('../../../models/LocationBooking');

  const locationBooking = await LocationBooking.findById(job.locationBookingId);
  if (!locationBooking) {
    await transitionJob(job._id, { status: 'failed', lastError: 'location_booking_missing' });
    return { ran: true, terminal: 'failed', reason: 'location_booking_missing' };
  }
  if (locationBooking.status === 'cancelled') {
    await transitionJob(job._id, {
      status: 'cancelled',
      cancelReason: 'group_cancelled_at_dispatch',
      cancelActor: 'arrival-auto-dispatch'
    });
    return { ran: true, terminal: 'cancelled', reason: 'group_cancelled' };
  }
  if (locationBooking.status !== 'confirmed' && locationBooking.status !== 'in_house') {
    await transitionJob(job._id, {
      status: 'skipped_status_guard',
      lastError: `status:${locationBooking.status}`
    });
    return { ran: true, terminal: 'skipped_status_guard' };
  }

  try {
    const {
      isArrivalAutomationWorkerMode,
      evaluateArrivalWorkerClaim
    } = require('./arrivalWorkerClaimPolicy');
    if (isArrivalAutomationWorkerMode()) {
      const gate = evaluateArrivalWorkerClaim({ job, locationBooking });
      if (!gate.ok) {
        await transitionJob(job._id, {
          status: 'cancelled',
          cancelReason: `worker_scope:${gate.reason || 'denied'}`,
          cancelActor: 'arrival-auto-dispatch'
        });
        return { ran: true, terminal: 'cancelled', reason: gate.reason || 'worker_scope_denied' };
      }
    }
  } catch (err) {
    await transitionJob(job._id, {
      status: 'cancelled',
      cancelReason: 'worker_scope_check_failed',
      cancelActor: 'arrival-auto-dispatch'
    });
    return { ran: true, terminal: 'cancelled', reason: 'worker_scope_check_failed' };
  }

  const currentGeneration = Number(locationBooking.arrivalCommsV2?.scheduleGeneration) || 0;
  if (Number(job.payloadSnapshot?.scheduleGeneration) !== currentGeneration) {
    await transitionJob(job._id, {
      status: 'cancelled',
      cancelReason: 'superseded_generation',
      cancelActor: 'arrival-auto-dispatch'
    });
    return { ran: true, terminal: 'cancelled', reason: 'superseded_generation' };
  }

  const currentStateKey = buildGroupStateKey(locationBooking);
  if (String(job.payloadSnapshot?.stateKey || '') !== currentStateKey) {
    await transitionJob(job._id, {
      status: 'cancelled',
      cancelReason: 'stale_group_state',
      cancelActor: 'arrival-auto-dispatch'
    });
    return { ran: true, terminal: 'cancelled', reason: 'stale_group_state' };
  }

  const comms = readGroupComms(locationBooking);
  const kind = job.payloadSnapshot?.kind === 'correction' ? 'correction' : 'send';
  const revision = job.payloadSnapshot?.revision != null ? Number(job.payloadSnapshot.revision) : null;

  let sendResult;
  try {
    sendResult = await sendGroupArrivalEmailV2({
      locationBooking,
      kind,
      revision,
      scheduledMessageJobId: job._id,
      actor: { id: 'arrival-auto-dispatch', role: 'system' }
    });
  } catch (err) {
    await transitionJob(job._id, {
      status: 'failed',
      lastError: `group_send_failed:${err?.code || err?.message || 'unknown'}`.slice(0, 200)
    });
    await safeOpenMri({
      category: 'comms_arrival_group_dispatch_requires_review',
      severity: 'high',
      entityType: 'LocationBooking',
      entityId: String(locationBooking._id),
      title: 'Group arrival email send failed',
      details: err?.message || String(err),
      provenance: {
        source: 'arrival_group_email_v2',
        sourceReference: `job:${String(job._id)}`
      },
      evidence: { jobId: String(job._id), code: err?.code || null }
    });
    return { ran: true, terminal: 'failed', reason: 'group_send_failed' };
  }

  if (sendResult?.ok === true) {
    await transitionJob(job._id, { status: 'sent', lastError: null });
    const revisionValue = kind === 'correction' ? revision : 0;
    await LocationBooking.updateOne(
      { _id: locationBooking._id },
      {
        $set: {
          'arrivalCommsV2.lastCommunicatedRevision': revisionValue,
          'arrivalCommsV2.lastCommunicatedStateKey': currentStateKey,
          'arrivalCommsV2.pendingCorrectionRevision': null
        },
        $max: { 'arrivalCommsV2.communicationRevision': revisionValue }
      }
    );
    return { ran: true, terminal: 'sent', dispatchId: sendResult.dispatchId || null };
  }

  if (sendResult?.uncertain || sendResult?.duplicate) {
    // Leave claimed; the dispatcher sweeper requires operator reconciliation.
    await transitionJob(job._id, {
      status: 'claimed',
      lastError: `group_dispatch_uncertain:${sendResult?.code || 'unknown'}`.slice(0, 200)
    });
    return { ran: true, terminal: 'operator_review', reason: sendResult?.code || 'uncertain' };
  }

  await transitionJob(job._id, {
    status: 'failed',
    lastError: `group_dispatch_failed:${sendResult?.code || 'unknown'}`.slice(0, 200)
  });
  return { ran: true, terminal: 'failed', reason: sendResult?.code || 'group_dispatch_failed' };
}

/**
 * Process a claimed arrival automation job.
 * @param {string|object} jobOrId
 */
async function processArrivalAutomationJob(jobOrId, options = {}) {
  if (!isArrivalAutomationAuthorized()) {
    return { ran: false, disabled: true };
  }

  const now = options.now || new Date();
  // Mongoose/BSON ObjectId is typeof 'object' and has a truthy `_id` (itself).
  // Never treat a bare ObjectId/string as a job document.
  const looksLikeJobDoc =
    jobOrId &&
    typeof jobOrId === 'object' &&
    jobOrId._id != null &&
    jobOrId.ruleKey != null &&
    !(jobOrId instanceof mongoose.Types.ObjectId);
  let job = looksLikeJobDoc
    ? jobOrId
    : await ScheduledMessageJob.findById(jobOrId).lean();

  if (!job) return { ran: true, missing: true };
  if (!isArrivalAutomationRuleKey(job.ruleKey)) {
    return { ran: false, skippedReason: 'not_arrival_allowlist' };
  }
  if (job.status !== 'claimed') {
    return { ran: true, skippedReason: 'not_claimed', status: job.status };
  }
  // Refuse legacy/GMA-scheduled rows that lack V2 payload markers.
  if (job.payloadSnapshot?.arrivalAutomationV2 !== true) {
    await transitionJob(job._id, {
      status: 'cancelled',
      cancelReason: 'missing_arrival_automation_v2_payload',
      cancelActor: 'arrival-auto-dispatch'
    });
    return { ran: true, terminal: 'cancelled', reason: 'missing_v2_payload' };
  }
  if (job.payloadSnapshot?.scheduleGeneration == null) {
    await transitionJob(job._id, {
      status: 'cancelled',
      cancelReason: 'missing_schedule_generation',
      cancelActor: 'arrival-auto-dispatch'
    });
    return { ran: true, terminal: 'cancelled', reason: 'missing_generation' };
  }

  if (isArrivalAccessRuleKey(job.ruleKey)) {
    return processAccessArrivalJob(job, { now });
  }

  if (job.locationBookingId) {
    return processGroupArrivalAutomationJob(job, { now });
  }

  const booking = job.bookingId ? await Booking.findById(job.bookingId) : null;
  if (!booking) {
    await transitionJob(job._id, { status: 'failed', lastError: 'booking_missing' });
    return { ran: true, terminal: 'failed', reason: 'booking_missing' };
  }

  // Dedicated worker: re-validate email allowlist at SMTP time so a booking
  // email change after schedule cannot deliver to a non-staff guest address.
  try {
    const {
      isArrivalAutomationWorkerMode,
      evaluateArrivalWorkerClaim
    } = require('./arrivalWorkerClaimPolicy');
    if (isArrivalAutomationWorkerMode()) {
      const gate = evaluateArrivalWorkerClaim({ job, booking });
      if (!gate.ok) {
        await transitionJob(job._id, {
          status: 'cancelled',
          cancelReason: `worker_scope:${gate.reason || 'denied'}`,
          cancelActor: 'arrival-auto-dispatch'
        });
        return { ran: true, terminal: 'cancelled', reason: gate.reason || 'worker_scope_denied' };
      }
    }
  } catch (err) {
    logLine('error', 'worker_scope_check_failed', {
      jobId: String(job._id),
      error: err?.message || String(err)
    });
    await transitionJob(job._id, {
      status: 'cancelled',
      cancelReason: 'worker_scope_check_failed',
      cancelActor: 'arrival-auto-dispatch'
    });
    return { ran: true, terminal: 'cancelled', reason: 'worker_scope_check_failed' };
  }

  if (booking.status === 'cancelled') {
    await transitionJob(job._id, {
      status: 'cancelled',
      cancelReason: 'booking_cancelled_at_dispatch',
      cancelActor: 'arrival-auto-dispatch'
    });
    return { ran: true, terminal: 'cancelled', reason: 'booking_cancelled' };
  }

  if (booking.status !== 'confirmed' && booking.status !== 'checked_in') {
    await transitionJob(job._id, {
      status: 'skipped_status_guard',
      lastError: `status:${booking.status}`
    });
    return { ran: true, terminal: 'skipped_status_guard' };
  }

  const stay = await resolveArrivalStayContext(booking);
  if (!stay.ok) {
    await transitionJob(job._id, { status: 'failed', lastError: 'property_unresolved' });
    await safeOpenMri({
      category: 'comms_arrival_automation_requires_review',
      severity: 'high',
      entityType: 'Booking',
      entityId: String(booking._id),
      title: 'Arrival auto-dispatch: property unresolved',
      details: stay.message || 'unresolved',
      provenance: { source: 'arrival-auto-dispatch', sourceReference: String(job._id) }
    });
    return { ran: true, terminal: 'failed', reason: 'property_unresolved' };
  }

  const expectedRule =
    stay.propertyKind === 'cabin'
      ? 'arrival_instructions_pre_arrival_cabin'
      : stay.propertyKind === 'valley'
        ? 'arrival_instructions_pre_arrival_valley'
        : null;
  if (expectedRule !== job.ruleKey) {
    await transitionJob(job._id, {
      status: 'cancelled',
      cancelReason: 'property_reassigned_at_dispatch',
      cancelActor: 'arrival-auto-dispatch'
    });
    // Resync to current property
    await syncArrivalAutomationForBooking({
      bookingId: booking._id,
      reason: 'dispatch_property_mismatch',
      now
    });
    return { ran: true, terminal: 'cancelled', reason: 'property_mismatch_resynced' };
  }

  const stateKey = buildArrivalStateKey(booking, stay.propertyKind);
  const snap = job.payloadSnapshot || {};
  const bookingComms = readArrivalComms(booking);
  const liveGeneration = bookingComms.scheduleGeneration;
  const jobGeneration = snap.scheduleGeneration;

  if (
    jobGeneration != null &&
    liveGeneration != null &&
    Number(jobGeneration) !== Number(liveGeneration)
  ) {
    await transitionJob(job._id, {
      status: 'cancelled',
      cancelReason: 'stale_schedule_generation',
      cancelActor: 'arrival-auto-dispatch'
    });
    return { ran: true, terminal: 'cancelled', reason: 'stale_generation' };
  }

  if (snap.stateKey && snap.stateKey !== stateKey) {
    await transitionJob(job._id, {
      status: 'cancelled',
      cancelReason: 'itinerary_changed_at_dispatch',
      cancelActor: 'arrival-auto-dispatch'
    });
    await syncArrivalAutomationForBooking({
      bookingId: booking._id,
      reason: 'dispatch_itinerary_mismatch',
      now
    });
    return { ran: true, terminal: 'cancelled', reason: 'itinerary_mismatch_resynced' };
  }

  const cutoffCheck = resolveAutomaticArrivalSchedule({ checkIn: booking.checkIn, now });
  if (!cutoffCheck.ok && cutoffCheck.code === 'past_cutoff') {
    await transitionJob(job._id, {
      status: 'cancelled',
      cancelReason: 'past_cutoff_at_dispatch',
      cancelActor: 'arrival-auto-dispatch'
    });
    await safeOpenMri({
      category: 'comms_arrival_automation_requires_review',
      severity: 'medium',
      entityType: 'Booking',
      entityId: String(booking._id),
      title: 'Arrival auto-dispatch past cutoff',
      details: cutoffCheck.message,
      provenance: { source: 'arrival-auto-dispatch', sourceReference: String(job._id) }
    });
    return { ran: true, terminal: 'cancelled', reason: 'past_cutoff' };
  }

  const purpose = snap.purpose === 'correction' ? 'correction' : 'initial';

  if (purpose === 'correction') {
    if (stateMatchesLastCommunicated(bookingComms, stateKey)) {
      await transitionJob(job._id, {
        status: 'skipped_status_guard',
        lastError: 'state_matches_last_communicated'
      });
      return { ran: true, terminal: 'skipped', reason: 'noop_correction' };
    }
    const revision = Number(snap.revision);
    if (!Number.isInteger(revision) || revision < 1) {
      await transitionJob(job._id, { status: 'failed', lastError: 'invalid_correction_revision' });
      return { ran: true, terminal: 'failed', reason: 'invalid_revision' };
    }

    const sendResult = await sendArrivalEmailV2({
      booking,
      kind: 'correction',
      revision,
      actor: { id: 'arrival-automation-v2', role: 'system' },
      scheduledMessageJobId: job._id,
      lifecycleSource: 'automatic'
    });

    if (sendResult.ok && sendResult.status === 'accepted') {
      await markCommunicated({ bookingId: booking._id, revision, stateKey });
      await transitionJob(job._id, { status: 'sent', lastError: null });
      return {
        ran: true,
        terminal: 'sent',
        purpose: 'correction',
        revision,
        dispatchId: sendResult.dispatchId,
        duplicate: Boolean(sendResult.duplicate)
      };
    }

    if (sendResult.uncertain) {
      await transitionJob(job._id, {
        status: 'failed',
        lastError: sendResult.code || 'uncertain'
      });
      return { ran: true, terminal: 'failed', uncertain: true, sendResult };
    }

    if (sendResult.retriable) {
      // Leave claimed → sweeper reclaims; do not mark sent.
      return { ran: true, retry: true, sendResult };
    }

    await transitionJob(job._id, {
      status: 'failed',
      lastError: sendResult.code || 'send_failed'
    });
    return { ran: true, terminal: 'failed', sendResult };
  }

  // Initial
  const sendResult = await sendArrivalEmailV2({
    booking,
    kind: 'send',
    actor: { id: 'arrival-automation-v2', role: 'system' },
    scheduledMessageJobId: job._id,
    lifecycleSource: 'automatic'
  });

  if (sendResult.ok && sendResult.status === 'accepted') {
    // Duplicate initial (e.g. manual send raced) must not reset an advanced
    // correction revision — only baseline when no state has been recorded yet.
    if (sendResult.duplicate) {
      await markInitialBaseline({ bookingId: booking._id, stateKey });
    } else {
      await markCommunicated({ bookingId: booking._id, revision: 0, stateKey });
    }
    await transitionJob(job._id, { status: 'sent', lastError: null });
    return {
      ran: true,
      terminal: 'sent',
      purpose: 'initial',
      dispatchId: sendResult.dispatchId,
      duplicate: Boolean(sendResult.duplicate)
    };
  }

  if (sendResult.uncertain) {
    await transitionJob(job._id, {
      status: 'failed',
      lastError: sendResult.code || 'uncertain'
    });
    return { ran: true, terminal: 'failed', uncertain: true, sendResult };
  }

  if (sendResult.retriable) {
    return { ran: true, retry: true, sendResult };
  }

  await transitionJob(job._id, {
    status: 'failed',
    lastError: sendResult.code || 'send_failed'
  });
  return { ran: true, terminal: 'failed', sendResult };
}

module.exports = {
  processArrivalAutomationJob,
  processGroupArrivalAutomationJob,
  processAccessArrivalJob
};
