'use strict';

/**
 * Independent arrival-coverage monitoring and durable repair.
 *
 * The scheduling authority is `arrivalAutomationScheduler` (per booking) and
 * `groupArrivalScheduler` (per LocationBooking parent). This module does not
 * create a parallel queue. It reads authoritative confirmed reservations and
 * compares them with:
 *   - scheduled/claimed V2 arrival jobs (booking and group parent),
 *   - every V2 dispatch attempt (accepted, pending, failed/uncertain),
 *   - the last-communicated itinerary revision/state key.
 *
 * It detects missing, stale itinerary revisions, overdue, failed, ambiguous
 * dispatches, duplicate jobs, duplicate dispatches, incorrect schedule times,
 * cutoff/excluded/property-review cases and group parent coverage.
 *
 * There is no silent horizon or row cap:
 *   - the default window is all upcoming confirmed stays;
 *   - an explicit `--limit` is reported, and truncation itself is a gap.
 *
 * Repair is deliberately narrow: only missing / stale-revision / wrong-time
 * rows are handed back to the scheduler. Overdue, failed and ambiguous rows are
 * never auto-sent; they are returned for operator review so no late customer
 * communication is emitted.
 */

const mongoose = require('mongoose');
const Booking = require('../../../models/Booking');
const LocationBooking = require('../../../models/LocationBooking');
const ScheduledMessageJob = require('../../../models/ScheduledMessageJob');
const MessageDispatch = require('../../../models/MessageDispatch');
const {
  ARRIVAL_AUTOMATION_RULE_KEYS,
  isArrivalAutomationRuleKey,
  isArrivalAccessRuleKey,
  isArrivalAccessEmailEnabled
} = require('./arrivalFeatureFlags');
const {
  buildArrivalStateKey,
  readArrivalComms,
  stateMatchesLastCommunicated
} = require('./arrivalCommunicationRevision');
const {
  buildInitialArrivalIdempotencyKey,
  buildInitialAccessArrivalIdempotencyKey
} = require('./arrivalDispatchIdentity');
const {
  buildInitialGroupArrivalIdempotencyKey
} = require('./arrivalDispatchIdentity');
const { resolveArrivalStayContext } = require('./arrivalStayResolver');
const {
  resolveAutomaticArrivalSchedule,
  resolveAccessArrivalSchedule
} = require('./arrivalSchedulePolicy');
const {
  buildAccessStateKey,
  readAccessComms,
  accessStateMatchesLastCommunicated
} = require('./arrivalAccessCommunicationRevision');
const { ruleKeyForPropertyKind } = require('./arrivalAutomationScheduler');
const {
  scheduleArrivalForConfirmedBooking,
  sweepPendingArrivalHandoffs
} = require('./arrivalScheduleHandoffService');
const {
  GROUP_RULE_KEY,
  buildGroupStateKey,
  syncGroupArrivalAutomationForLocationBooking
} = require('./groupArrivalScheduler');

const DEFAULT_LOOKBACK_HOURS = 24;
const DEFAULT_GRACE_MS = 5 * 60 * 1000;
const REPAIRABLE_CLASSIFICATIONS = Object.freeze(
  new Set(['missing', 'stale_itinerary_revision', 'wrong_schedule_time'])
);

function dayMs(n) {
  return n * 24 * 60 * 60 * 1000;
}

function hourMs(n) {
  return n * 60 * 60 * 1000;
}

function maskEmail(value) {
  const email = value == null ? '' : String(value).trim();
  if (!email.includes('@')) return null;
  const [local, domain] = email.split('@');
  return `${local.slice(0, 1)}***@${domain}`;
}

function normalizeWindow({ now = new Date(), horizonDays = null, lookbackHours = DEFAULT_LOOKBACK_HOURS } = {}) {
  const at = now instanceof Date ? now : new Date(now);
  return {
    now: at,
    from: new Date(at.getTime() - hourMs(lookbackHours)),
    // null horizon means: every upcoming stay (bounded query by checkOut >= now)
    until: horizonDays == null ? null : new Date(at.getTime() + dayMs(horizonDays))
  };
}

function isActiveJob(job) {
  return job.status === 'scheduled' || job.status === 'claimed';
}

function isAmbiguousDispatch(dispatch) {
  if (!dispatch) return false;
  if (dispatch.status === 'pending') return true;
  if (dispatch.status !== 'failed') return false;
  const details = dispatch.details || {};
  return details.reconciliation === 'needed' || details.phase === 'uncertain';
}

function describeDispatchAmbiguity(dispatches) {
  const ambiguous = (dispatches || []).filter(isAmbiguousDispatch);
  if (!ambiguous.length) return null;
  const row = ambiguous[0];
  return {
    classification: 'ambiguous_dispatch',
    action: 'operator_review',
    reason:
      row.status === 'pending'
        ? 'dispatch_pending_in_flight'
        : 'dispatch_outcome_uncertain',
    dispatchId: String(row._id),
    dispatchStatus: row.status,
    dispatchKey: row.idempotencyKey || null
  };
}

/**
 * Incorrect schedule times: clearly before the nominal T-3 window, on/after
 * the check-in cutoff, or implausibly far after it. Catch-up sends are
 * legitimate and fall between nominal and cutoff, so they are not flagged.
 */
function evaluateWrongScheduleTime({ job, schedule }) {
  if (!schedule?.ok || !job?.scheduledFor) return null;
  const scheduledFor = new Date(job.scheduledFor).getTime();
  const nominal = schedule.nominalUtc.getTime();
  const cutoff = schedule.cutoffUtc.getTime();
  if (scheduledFor >= cutoff) {
    return {
      classification: 'wrong_schedule_time',
      action: 'repair',
      reason: 'scheduled_at_or_after_check_in_cutoff',
      scheduledFor: job.scheduledFor
    };
  }
  if (scheduledFor < nominal - hourMs(12)) {
    return {
      classification: 'wrong_schedule_time',
      action: 'repair',
      reason: 'scheduled_more_than_12h_before_nominal',
      scheduledFor: job.scheduledFor
    };
  }
  // A late booking legitimately schedules "now + 5 minutes", which can be far
  // after the nominal T-3 slot. Only flag late-bound errors for jobs that were
  // not created close to their scheduled time.
  const createdAt = job.createdAt ? new Date(job.createdAt).getTime() : null;
  const isCatchUp = createdAt != null && scheduledFor - createdAt <= hourMs(1);
  if (!isCatchUp && scheduledFor > nominal + hourMs(26)) {
    return {
      classification: 'wrong_schedule_time',
      action: 'repair',
      reason: 'scheduled_more_than_26h_after_nominal',
      scheduledFor: job.scheduledFor
    };
  }
  return null;
}

function classificationFor({
  booking,
  stay,
  schedule,
  jobs,
  dispatches,
  comms,
  now,
  graceMs
}) {
  const stateKey = buildArrivalStateKey(booking, stay.propertyKind);
  const ruleKey = ruleKeyForPropertyKind(stay.propertyKind);
  const active = (jobs || []).filter(isActiveJob);
  const current = active.filter(
    (job) =>
      job.payloadSnapshot?.arrivalAutomationV2 === true &&
      String(job.payloadSnapshot?.stateKey || '') === String(stateKey)
  );
  const activeV2 = active.filter((job) => job.payloadSnapshot?.arrivalAutomationV2 === true);

  const ambiguity = describeDispatchAmbiguity(dispatches);
  if (ambiguity) return { ...ambiguity, ruleKey, stateKey };

  const acceptedInitial = (dispatches || []).filter(
    (dispatch) =>
      dispatch.status === 'accepted' &&
      dispatch.idempotencyKey === buildInitialArrivalIdempotencyKey(booking._id)
  );
  if (acceptedInitial.length > 1) {
    return {
      classification: 'duplicate_dispatch',
      action: 'operator_review',
      reason: 'multiple_accepted_initial_dispatches',
      acceptedCount: acceptedInitial.length,
      ruleKey,
      stateKey
    };
  }

  if (current.length > 1 || activeV2.length > 1) {
    return {
      classification: 'duplicate_jobs',
      action: 'operator_review',
      reason: current.length > 1 ? 'multiple_current_jobs' : 'multiple_active_v2_jobs',
      activeJobCount: activeV2.length,
      currentJobCount: current.length,
      ruleKey,
      stateKey
    };
  }

  if (current.length === 1) {
    const job = current[0];
    const wrong = evaluateWrongScheduleTime({ job, schedule });
    if (wrong) {
      return {
        ...wrong,
        ruleKey,
        stateKey,
        jobId: String(job._id)
      };
    }
    if (new Date(job.scheduledFor).getTime() <= now.getTime() - graceMs) {
      return {
        classification: 'overdue',
        action: 'operator_review',
        reason: 'current_job_past_grace',
        ruleKey,
        stateKey,
        scheduledFor: job.scheduledFor,
        jobStatus: job.status,
        jobId: String(job._id)
      };
    }
    return {
      classification: 'covered_scheduled',
      action: 'none',
      reason: 'current_job_scheduled',
      ruleKey,
      stateKey,
      scheduledFor: job.scheduledFor,
      jobStatus: job.status,
      jobId: String(job._id)
    };
  }

  const lastMatches = stateMatchesLastCommunicated(comms, stateKey);
  const hasLastState = comms.lastCommunicatedStateKey != null;
  if (acceptedInitial.length === 1 || lastMatches) {
    if (lastMatches || !hasLastState) {
      return {
        classification: 'covered_sent',
        action: 'none',
        reason: lastMatches
          ? 'state_matches_last_communicated'
          : 'initial_accepted_without_prior_state_baseline',
        ruleKey,
        stateKey
      };
    }
    return {
      classification: 'stale_itinerary_revision',
      action: 'repair',
      reason: 'itinerary_changed_without_correction_job',
      ruleKey,
      stateKey,
      previousStateKey: comms.lastCommunicatedStateKey
    };
  }

  const failed = (jobs || []).filter((job) => job.status === 'failed');
  if (failed.length > 0) {
    const job = failed[failed.length - 1];
    return {
      classification: 'failed',
      action: 'operator_review',
      reason: job.lastError || 'job_failed',
      ruleKey,
      stateKey,
      scheduledFor: job.scheduledFor,
      jobStatus: job.status,
      jobId: String(job._id)
    };
  }

  if (active.length > 0) {
    return {
      classification: 'stale_itinerary_revision',
      action: 'repair',
      reason: 'scheduled_job_state_mismatch',
      ruleKey,
      stateKey,
      scheduledFor: active[0].scheduledFor,
      jobStatus: active[0].status,
      jobId: String(active[0]._id)
    };
  }

  if (!schedule || schedule.ok !== true) {
    return {
      classification: 'cutoff_passed',
      action: 'operator_review',
      reason: schedule?.code || 'schedule_not_available',
      ruleKey,
      stateKey
    };
  }

  return {
    classification: 'missing',
    action: 'repair',
    reason: 'no_job_or_accepted_send',
    ruleKey,
    stateKey,
    scheduledFor: schedule.scheduledForUtc
  };
}

function accessClassificationFor({
  booking,
  stay,
  schedule,
  jobs,
  dispatches,
  comms,
  now,
  graceMs
}) {
  const accessStateKey = buildAccessStateKey(booking, stay.propertyKind);
  const accessRuleKey =
    stay.propertyKind === 'cabin'
      ? 'arrival_access_day_before_cabin'
      : 'arrival_access_day_before_valley';
  const active = (jobs || []).filter(isActiveJob);
  const current = active.filter(
    (job) =>
      job.payloadSnapshot?.arrivalAutomationV2 === true &&
      String(job.payloadSnapshot?.stateKey || '') === String(accessStateKey)
  );

  const ambiguity = describeDispatchAmbiguity(dispatches);
  if (ambiguity) {
    return {
      accessClassification: 'access_ambiguous_dispatch',
      accessAction: 'operator_review',
      accessReason: ambiguity.reason,
      accessDispatchId: ambiguity.dispatchId,
      accessRuleKey,
      accessStateKey
    };
  }

  const accepted = (dispatches || []).filter(
    (dispatch) =>
      dispatch.status === 'accepted' &&
      dispatch.idempotencyKey === buildInitialAccessArrivalIdempotencyKey(booking._id)
  );
  if (accepted.length > 1) {
    return {
      accessClassification: 'access_duplicate_dispatch',
      accessAction: 'operator_review',
      accessReason: 'multiple_accepted_access_dispatches',
      accessRuleKey,
      accessStateKey
    };
  }

  if (current.length > 1 || active.length > 1) {
    return {
      accessClassification: 'access_duplicate_jobs',
      accessAction: 'operator_review',
      accessReason: 'multiple_active_access_jobs',
      accessRuleKey,
      accessStateKey
    };
  }

  if (current.length === 1) {
    const job = current[0];
    if (new Date(job.scheduledFor).getTime() <= now.getTime() - graceMs) {
      return {
        accessClassification: 'access_overdue',
        accessAction: 'operator_review',
        accessReason: 'access_job_past_grace',
        accessScheduledFor: job.scheduledFor,
        accessJobId: String(job._id),
        accessRuleKey,
        accessStateKey
      };
    }
    return {
      accessClassification: 'access_covered_scheduled',
      accessAction: 'none',
      accessReason: 'access_job_scheduled',
      accessScheduledFor: job.scheduledFor,
      accessJobId: String(job._id),
      accessRuleKey,
      accessStateKey
    };
  }

  if (accepted.length === 1) {
    if (accessStateMatchesLastCommunicated(comms, accessStateKey)) {
      return {
        accessClassification: 'access_covered_sent',
        accessAction: 'none',
        accessReason: 'access_state_matches_last',
        accessRuleKey,
        accessStateKey
      };
    }
    if (comms.lastCommunicatedStateKey != null) {
      return {
        accessClassification: 'access_stale_itinerary_revision',
        accessAction: 'repair',
        accessReason: 'access_itinerary_changed_without_correction',
        accessRuleKey,
        accessStateKey
      };
    }
    return {
      accessClassification: 'access_covered_sent',
      accessAction: 'none',
      accessReason: 'access_initial_accepted_without_baseline',
      accessRuleKey,
      accessStateKey
    };
  }

  const failed = (jobs || []).filter((job) => job.status === 'failed');
  if (failed.length > 0) {
    const job = failed[failed.length - 1];
    return {
      accessClassification: 'access_failed',
      accessAction: 'operator_review',
      accessReason: job.lastError || 'access_job_failed',
      accessScheduledFor: job.scheduledFor,
      accessJobId: String(job._id),
      accessRuleKey,
      accessStateKey
    };
  }

  if (active.length > 0) {
    return {
      accessClassification: 'access_stale_itinerary_revision',
      accessAction: 'repair',
      accessReason: 'access_scheduled_job_state_mismatch',
      accessScheduledFor: active[0].scheduledFor,
      accessJobId: String(active[0]._id),
      accessRuleKey,
      accessStateKey
    };
  }

  if (!schedule || schedule.ok !== true) {
    return {
      accessClassification: 'access_cutoff_passed',
      accessAction: 'operator_review',
      accessReason: schedule?.code || 'access_schedule_unavailable',
      accessRuleKey,
      accessStateKey
    };
  }

  return {
    accessClassification: 'access_missing',
    accessAction: 'repair',
    accessReason: 'no_access_job_or_accepted_send',
    accessScheduledFor: schedule.scheduledForUtc,
    accessRuleKey,
    accessStateKey
  };
}

async function loadCoverageBookings({
  now,
  horizonDays,
  limit,
  includeStaffStay = false
}) {
  const { from, until } = normalizeWindow({ now, horizonDays });
  const filter = {
    status: { $in: ['confirmed', 'checked_in'] },
    checkIn: { $gte: from },
    checkOut: { $gte: now },
    archivedAt: null,
    isTest: { $ne: true },
    suppressGuestEmail: { $ne: true }
  };
  if (until) filter.checkIn.$lte = until;
  if (includeStaffStay !== true) {
    filter.manualReservationPurpose = { $ne: 'staff_stay' };
  }
  let query = Booking.find(filter)
    .select(
      '_id status checkIn checkOut guestInfo.email cabinId cabinTypeId unitId ' +
        'suppressGuestEmail isTest manualReservationPurpose archivedAt arrivalCommsV2'
    )
    .sort({ checkIn: 1 });
  if (limit != null) query = query.limit(Math.max(1, Number(limit)) + 1);
  const rows = await query.lean();
  if (limit != null && rows.length > Number(limit)) {
    return { rows: rows.slice(0, Number(limit)), truncated: true, totalFetched: rows.length };
  }
  return { rows, truncated: false, totalFetched: rows.length };
}

async function scanArrivalCoverage({
  now = new Date(),
  horizonDays = null,
  limit = null,
  includeStaffStay = false,
  graceMs = DEFAULT_GRACE_MS
} = {}) {
  const at = now instanceof Date ? now : new Date(now);
  const loaded = await loadCoverageBookings({
    now: at,
    horizonDays,
    limit,
    includeStaffStay
  });
  const bookings = loaded.rows;
  const ids = bookings.map((booking) => booking._id);

  const jobs = ids.length
    ? await ScheduledMessageJob.find({
        bookingId: { $in: ids },
        ruleKey: { $in: [...ARRIVAL_AUTOMATION_RULE_KEYS] }
      })
        .select('bookingId ruleKey status scheduledFor payloadSnapshot lastError createdAt')
        .sort({ scheduledFor: 1 })
        .lean()
    : [];
  const jobsByBooking = new Map();
  for (const job of jobs) {
    const key = String(job.bookingId);
    if (!jobsByBooking.has(key)) jobsByBooking.set(key, []);
    jobsByBooking.get(key).push(job);
  }

  const dispatches = ids.length
    ? await MessageDispatch.find({
        bookingId: { $in: ids },
        $or: [
          { 'details.arrivalEmailV2': true },
          { idempotencyKey: /^arrival_v2:email:/ }
        ]
      })
        .select('bookingId status idempotencyKey details scheduledMessageJobId')
        .lean()
    : [];
  const dispatchesByBooking = new Map();
  for (const dispatch of dispatches) {
    const key = String(dispatch.bookingId);
    if (!dispatchesByBooking.has(key)) dispatchesByBooking.set(key, []);
    dispatchesByBooking.get(key).push(dispatch);
  }

  const rows = [];
  for (const booking of bookings) {
    const stay = await resolveArrivalStayContext(booking);
    if (!stay.ok || !isArrivalAutomationRuleKey(ruleKeyForPropertyKind(stay.propertyKind))) {
      rows.push({
        bookingId: String(booking._id),
        checkIn: booking.checkIn,
        checkOut: booking.checkOut,
        propertyKind: stay.propertyKind || null,
        recipient: maskEmail(booking.guestInfo?.email),
        classification: 'needs_review_property',
        action: 'operator_review',
        reason: stay.code || 'property_unresolved'
      });
      continue;
    }

    const schedule = resolveAutomaticArrivalSchedule({
      checkIn: booking.checkIn,
      now: at
    });
    const comms = readArrivalComms(booking);
    const bookingJobs = jobsByBooking.get(String(booking._id)) || [];
    const bookingDispatches = dispatchesByBooking.get(String(booking._id)) || [];
    const arrivalJobs = bookingJobs.filter((job) => !isArrivalAccessRuleKey(job.ruleKey));
    const accessJobs = bookingJobs.filter((job) => isArrivalAccessRuleKey(job.ruleKey));
    const arrivalDispatches = bookingDispatches.filter(
      (dispatch) =>
        dispatch.idempotencyKey !== buildInitialAccessArrivalIdempotencyKey(booking._id) &&
        dispatch.details?.arrivalEmailKind !== 'access' &&
        !/^arrival_v2:email:.*:access:/.test(dispatch.idempotencyKey || '')
    );
    const accessDispatches = bookingDispatches.filter(
      (dispatch) =>
        dispatch.idempotencyKey === buildInitialAccessArrivalIdempotencyKey(booking._id) ||
        dispatch.details?.arrivalEmailKind === 'access' ||
        /^arrival_v2:email:.*:access:/.test(dispatch.idempotencyKey || '')
    );
    const result = classificationFor({
      booking,
      stay,
      schedule,
      jobs: arrivalJobs,
      dispatches: arrivalDispatches,
      comms,
      now: at,
      graceMs
    });
    const access = isArrivalAccessEmailEnabled()
      ? accessClassificationFor({
          booking,
          stay,
          schedule: resolveAccessArrivalSchedule({ checkIn: booking.checkIn, now: at }),
          jobs: accessJobs,
          dispatches: accessDispatches,
          comms: readAccessComms(booking),
          now: at,
          graceMs
        })
      : {};
    rows.push({
      bookingId: String(booking._id),
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
      propertyKind: stay.propertyKind,
      recipient: maskEmail(booking.guestInfo?.email),
      ...result,
      ...access
    });
  }

  if (loaded.truncated) {
    rows.push({
      bookingId: null,
      classification: 'scan_truncated',
      action: 'operator_review',
      reason: 'explicit_limit_truncated_scan',
      limit: Number(limit),
      fetched: loaded.totalFetched
    });
  }

  const byClassification = {};
  const byAction = {};
  for (const row of rows) {
    byClassification[row.classification] = (byClassification[row.classification] || 0) + 1;
    byAction[row.action] = (byAction[row.action] || 0) + 1;
    if (row.accessClassification) {
      byClassification[row.accessClassification] = (byClassification[row.accessClassification] || 0) + 1;
    }
  }
  const accessGapCount = rows.filter((row) => row.accessAction && row.accessAction !== 'none').length;
  const accessRepairCount = rows.filter((row) => row.accessAction === 'repair').length;
  const accessReviewCount = rows.filter((row) => row.accessAction === 'operator_review').length;
  return {
    now: at.toISOString(),
    horizonDays: horizonDays == null ? null : horizonDays,
    limit: limit == null ? null : Number(limit),
    truncated: loaded.truncated,
    window: normalizeWindow({ now: at, horizonDays }),
    scanned: bookings.length,
    byClassification,
    byAction,
    gapCount:
      rows.filter((row) => row.action !== 'none').length + accessGapCount,
    repairCount: rows.filter((row) => row.action === 'repair').length + accessRepairCount,
    reviewCount:
      rows.filter((row) => row.action === 'operator_review').length + accessReviewCount,
    accessGapCount,
    accessRepairCount,
    accessReviewCount,
    rows
  };
}

/**
 * Group parent coverage. A LocationBooking is covered when it has exactly one
 * current-generation group job (before grace) or an accepted group dispatch.
 */
async function scanGroupArrivalCoverage({
  now = new Date(),
  horizonDays = null,
  limit = null
} = {}) {
  const at = now instanceof Date ? now : new Date(now);
  const { from, until } = normalizeWindow({ now: at, horizonDays });
  const filter = {
    status: { $in: ['confirmed', 'in_house'] },
    checkIn: { $gte: from },
    checkOut: { $gte: at }
  };
  if (until) filter.checkIn.$lte = until;
  let query = LocationBooking.find(filter)
    .select('_id status checkIn checkOut guestInfo.email childBookingIds locationKey adults children arrivalCommsV2')
    .sort({ checkIn: 1 });
  if (limit != null) query = query.limit(Math.max(1, Number(limit)) + 1);
  const loaded = await query.lean();
  const truncated = limit != null && loaded.length > Number(limit);
  const rows = truncated ? loaded.slice(0, Number(limit)) : loaded;

  const ids = rows.map((row) => row._id);
  const jobs = ids.length
    ? await ScheduledMessageJob.find({
        locationBookingId: { $in: ids },
        ruleKey: GROUP_RULE_KEY
      })
        .select('locationBookingId ruleKey status scheduledFor payloadSnapshot lastError createdAt')
        .sort({ scheduledFor: 1 })
        .lean()
    : [];
  const jobsByGroup = new Map();
  for (const job of jobs) {
    const key = String(job.locationBookingId);
    if (!jobsByGroup.has(key)) jobsByGroup.set(key, []);
    jobsByGroup.get(key).push(job);
  }

  const dispatches = ids.length
    ? await MessageDispatch.find({
        'details.locationBookingId': { $in: ids.map(String) },
        'details.arrivalEmailV2': true
      })
        .select('status idempotencyKey details')
        .lean()
    : [];
  const dispatchesByGroup = new Map();
  for (const dispatch of dispatches) {
    const key = String(dispatch.details?.locationBookingId || '');
    if (!dispatchesByGroup.has(key)) dispatchesByGroup.set(key, []);
    dispatchesByGroup.get(key).push(dispatch);
  }

  const items = rows.map((row) => {
    const groupJobs = jobsByGroup.get(String(row._id)) || [];
    const active = groupJobs.filter(isActiveJob);
    const groupDispatches = dispatchesByGroup.get(String(row._id)) || [];
    const accepted = groupDispatches.some(
      (dispatch) =>
        dispatch.status === 'accepted' &&
        dispatch.idempotencyKey === buildInitialGroupArrivalIdempotencyKey(row._id)
    );
    const ambiguity = describeDispatchAmbiguity(groupDispatches);
    const stateKey = buildGroupStateKey(row);
    const schedule = resolveAutomaticArrivalSchedule({ checkIn: row.checkIn, now: at });
    let classification;
    let action;
    let reason;
    if (ambiguity) {
      classification = 'ambiguous_dispatch';
      action = 'operator_review';
      reason = ambiguity.reason;
    } else if (active.length > 1) {
      classification = 'duplicate_jobs';
      action = 'operator_review';
      reason = 'multiple_active_group_jobs';
    } else if (active.length === 1) {
      const job = active[0];
      const wrong = evaluateWrongScheduleTime({ job, schedule });
      if (wrong && String(job.payloadSnapshot?.kind) !== 'correction') {
        classification = 'wrong_schedule_time';
        action = 'repair';
        reason = wrong.reason;
      } else if (new Date(job.scheduledFor).getTime() <= at.getTime() - DEFAULT_GRACE_MS) {
        classification = 'overdue';
        action = 'operator_review';
        reason = 'group_job_past_grace';
      } else {
        classification = 'covered_scheduled';
        action = 'none';
        reason = 'group_job_scheduled';
      }
    } else if (accepted) {
      const lastState = row.arrivalCommsV2?.lastCommunicatedStateKey || null;
      if (lastState && lastState !== stateKey) {
        classification = 'stale_itinerary_revision';
        action = 'repair';
        reason = 'group_itinerary_changed_without_correction_job';
      } else {
        classification = 'covered_sent';
        action = 'none';
        reason = 'group_initial_accepted';
      }
    } else if (!schedule.ok) {
      classification = 'cutoff_passed';
      action = 'operator_review';
      reason = schedule.code;
    } else {
      classification = 'missing';
      action = 'repair';
      reason = 'no_group_job_or_accepted_send';
    }
    return {
      locationBookingId: String(row._id),
      checkIn: row.checkIn,
      checkOut: row.checkOut,
      guest: maskEmail(row.guestInfo?.email),
      childBookingIds: (row.childBookingIds || []).map(String),
      stateKey,
      classification,
      action,
      reason
    };
  });

  if (truncated) {
    items.push({
      locationBookingId: null,
      classification: 'scan_truncated',
      action: 'operator_review',
      reason: 'explicit_limit_truncated_scan',
      limit: Number(limit)
    });
  }

  const byClassification = {};
  const byAction = {};
  for (const item of items) {
    byClassification[item.classification] = (byClassification[item.classification] || 0) + 1;
    byAction[item.action] = (byAction[item.action] || 0) + 1;
  }
  return {
    scanned: rows.length,
    limit: limit == null ? null : Number(limit),
    truncated,
    byClassification,
    byAction,
    gapCount: items.filter((item) => item.action !== 'none').length,
    repairCount: items.filter((item) => item.action === 'repair').length,
    rows: items
  };
}

async function scanArrivalCoverageIncludingGroups(options = {}) {
  const [arrival, group, pendingHandoffs] = await Promise.all([
    scanArrivalCoverage(options),
    scanGroupArrivalCoverage(options),
    sweepPendingArrivalHandoffs({
      now: options.now || new Date(),
      olderThanMs: 60 * 1000,
      limit: 100,
      dryRun: true
    })
  ]);
  return {
    ...arrival,
    group,
    pendingHandoffs: { candidates: pendingHandoffs.candidates, rows: pendingHandoffs.rows },
    gapCount: arrival.gapCount + group.gapCount,
    repairCount: arrival.repairCount + group.repairCount,
    reviewCount: arrival.reviewCount + (group.byAction.operator_review || 0)
  };
}

async function repairMissingGroupArrivalHandoffs({
  now = new Date(),
  horizonDays = null,
  limit = null,
  dryRun = true
} = {}) {
  const at = now instanceof Date ? now : new Date(now);
  const scan = await scanGroupArrivalCoverage({ now: at, horizonDays, limit });
  const candidates = scan.rows.filter((row) => REPAIRABLE_CLASSIFICATIONS.has(row.classification));
  if (dryRun) {
    return {
      dryRun: true,
      scanned: scan.scanned,
      candidates: candidates.length,
      planned: candidates
    };
  }

  const results = [];
  for (const row of candidates) {
    // eslint-disable-next-line no-await-in-loop
    const result = await syncGroupArrivalAutomationForLocationBooking({
      locationBookingId: row.locationBookingId,
      reason: 'coverage_repair',
      now: at
    });
    results.push({ locationBookingId: row.locationBookingId, result });
  }
  return {
    dryRun: false,
    scanned: scan.scanned,
    candidates: candidates.length,
    repaired: results.filter((row) => row.result?.ran === true).length,
    skipped: results.filter((row) => row.result?.ran !== true).length,
    results
  };
}

async function repairPendingArrivalHandoffs({
  now = new Date(),
  olderThanMs = 60 * 1000,
  limit = 100,
  dryRun = true
} = {}) {
  return sweepPendingArrivalHandoffs({ now, olderThanMs, limit, dryRun });
}

async function repairMissingArrivalSchedules({
  now = new Date(),
  horizonDays = null,
  limit = null,
  includeStaffStay = false,
  dryRun = true
} = {}) {
  const at = now instanceof Date ? now : new Date(now);
  const scan = await scanArrivalCoverage({
    now: at,
    horizonDays,
    limit,
    includeStaffStay
  });
  const candidates = scan.rows.filter(
    (row) =>
      REPAIRABLE_CLASSIFICATIONS.has(row.classification) || row.accessAction === 'repair'
  );
  if (dryRun) {
    return {
      dryRun: true,
      scanned: scan.scanned,
      candidates: candidates.length,
      planned: candidates
    };
  }

  const results = [];
  for (const row of candidates) {
    // Scheduling authority only; this never sends SMTP.
    // eslint-disable-next-line no-await-in-loop
    const result = await scheduleArrivalForConfirmedBooking({
      bookingId: row.bookingId,
      source: 'coverage_repair',
      now: at
    });
    results.push({ bookingId: row.bookingId, result });
  }
  return {
    dryRun: false,
    scanned: scan.scanned,
    candidates: candidates.length,
    repaired: results.filter((row) => row.result?.ran === true).length,
    skipped: results.filter((row) => row.result?.ran !== true).length,
    results
  };
}

module.exports = {
  DEFAULT_GRACE_MS,
  REPAIRABLE_CLASSIFICATIONS,
  scanArrivalCoverage,
  scanGroupArrivalCoverage,
  scanArrivalCoverageIncludingGroups,
  repairMissingArrivalSchedules,
  repairMissingGroupArrivalHandoffs,
  repairPendingArrivalHandoffs,
  classificationFor,
  maskEmail,
  isAmbiguousDispatch,
  evaluateWrongScheduleTime
};
