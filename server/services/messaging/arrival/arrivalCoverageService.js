'use strict';

/**
 * Independent arrival-coverage monitoring and durable repair.
 *
 * The scheduling authority is `arrivalAutomationScheduler`. This module does
 * not create a parallel queue. It reads the authoritative confirmed-booking
 * rows and compares them with:
 *   - scheduled/claimed V2 arrival jobs,
 *   - accepted V2 initial dispatches,
 *   - the booking's last-communicated state key.
 *
 * It detects:
 *   missing, stale (itinerary changed without a current job), overdue,
 *   failed, cutoff/excluded/property-review cases, and group buyout handoffs.
 *
 * Repair is deliberately narrow: only `missing` and `stale` rows are handed
 * back to the scheduler. Overdue and failed rows are never auto-sent; they are
 * returned for operator review so no late customer communication is emitted.
 */

const mongoose = require('mongoose');
const Booking = require('../../../models/Booking');
const LocationBooking = require('../../../models/LocationBooking');
const ScheduledMessageJob = require('../../../models/ScheduledMessageJob');
const MessageDispatch = require('../../../models/MessageDispatch');
const ManualReviewItem = require('../../../models/ManualReviewItem');
const {
  ARRIVAL_AUTOMATION_RULE_KEYS,
  isArrivalAutomationRuleKey
} = require('./arrivalFeatureFlags');
const {
  buildArrivalStateKey,
  readArrivalComms,
  stateMatchesLastCommunicated
} = require('./arrivalCommunicationRevision');
const { buildInitialArrivalIdempotencyKey } = require('./arrivalDispatchIdentity');
const { resolveArrivalStayContext } = require('./arrivalStayResolver');
const { resolveAutomaticArrivalSchedule } = require('./arrivalSchedulePolicy');
const {
  ruleKeyForPropertyKind
} = require('./arrivalAutomationScheduler');
const {
  scheduleArrivalForConfirmedBooking
} = require('./arrivalScheduleHandoffService');
const {
  ensureGroupArrivalHandoffSafely
} = require('./groupArrivalHandoffService');

const DEFAULT_HORIZON_DAYS = 120;
const DEFAULT_LOOKBACK_HOURS = 24;
const DEFAULT_LIMIT = 1000;
const DEFAULT_GRACE_MS = 5 * 60 * 1000;
const GROUP_HANDOFF_CATEGORY = 'comms_arrival_group_handoff';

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

function normalizeWindow({ now = new Date(), horizonDays = DEFAULT_HORIZON_DAYS } = {}) {
  const at = now instanceof Date ? now : new Date(now);
  return {
    now: at,
    from: new Date(at.getTime() - hourMs(DEFAULT_LOOKBACK_HOURS)),
    until: new Date(at.getTime() + dayMs(horizonDays))
  };
}

function classificationFor({
  booking,
  stay,
  schedule,
  jobs,
  acceptedInitial,
  comms,
  now,
  graceMs
}) {
  const stateKey = buildArrivalStateKey(booking, stay.propertyKind);
  const ruleKey = ruleKeyForPropertyKind(stay.propertyKind);
  const scheduled = (jobs || []).filter(
    (job) => job.status === 'scheduled' || job.status === 'claimed'
  );
  const current = scheduled.filter(
    (job) =>
      job.payloadSnapshot?.arrivalAutomationV2 === true &&
      String(job.payloadSnapshot?.stateKey || '') === String(stateKey)
  );

  if (current.length > 0) {
    const job = current[0];
    if (new Date(job.scheduledFor).getTime() <= now.getTime() - graceMs) {
      return {
        classification: 'overdue',
        action: 'operator_review',
        reason: 'current_job_past_grace',
        ruleKey,
        stateKey,
        scheduledFor: job.scheduledFor,
        jobStatus: job.status
      };
    }
    return {
      classification: 'covered_scheduled',
      action: 'none',
      reason: 'current_job_scheduled',
      ruleKey,
      stateKey,
      scheduledFor: job.scheduledFor,
      jobStatus: job.status
    };
  }

  const lastMatches = stateMatchesLastCommunicated(comms, stateKey);
  const hasLastState = comms.lastCommunicatedStateKey != null;
  if (acceptedInitial || lastMatches) {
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
      classification: 'stale',
      action: 'repair',
      reason: 'itinerary_changed_without_correction_job',
      ruleKey,
      stateKey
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
      jobStatus: job.status
    };
  }

  if (scheduled.length > 0) {
    return {
      classification: 'stale',
      action: 'repair',
      reason: 'scheduled_job_state_mismatch',
      ruleKey,
      stateKey,
      scheduledFor: scheduled[0].scheduledFor,
      jobStatus: scheduled[0].status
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

async function loadCoverageBookings({
  now,
  horizonDays,
  limit,
  includeStaffStay = false
}) {
  const { from, until } = normalizeWindow({ now, horizonDays });
  const filter = {
    status: { $in: ['confirmed', 'checked_in'] },
    checkIn: { $gte: from, $lte: until },
    archivedAt: null,
    isTest: { $ne: true },
    suppressGuestEmail: { $ne: true }
  };
  if (includeStaffStay !== true) {
    filter.manualReservationPurpose = { $ne: 'staff_stay' };
  }
  return Booking.find(filter)
    .select(
      '_id status checkIn checkOut guestInfo.email cabinId cabinTypeId unitId ' +
        'suppressGuestEmail isTest manualReservationPurpose archivedAt arrivalCommsV2'
    )
    .sort({ checkIn: 1 })
    .limit(Math.max(1, Number(limit) || DEFAULT_LIMIT))
    .lean();
}

async function scanArrivalCoverage({
  now = new Date(),
  horizonDays = DEFAULT_HORIZON_DAYS,
  limit = DEFAULT_LIMIT,
  includeStaffStay = false,
  graceMs = DEFAULT_GRACE_MS
} = {}) {
  const at = now instanceof Date ? now : new Date(now);
  const bookings = await loadCoverageBookings({
    now: at,
    horizonDays,
    limit,
    includeStaffStay
  });
  const ids = bookings.map((booking) => booking._id);

  const jobs = ids.length
    ? await ScheduledMessageJob.find({
        bookingId: { $in: ids },
        ruleKey: { $in: [...ARRIVAL_AUTOMATION_RULE_KEYS] }
      })
        .select('bookingId ruleKey status scheduledFor payloadSnapshot lastError')
        .sort({ scheduledFor: 1 })
        .lean()
    : [];
  const jobsByBooking = new Map();
  for (const job of jobs) {
    const key = String(job.bookingId);
    if (!jobsByBooking.has(key)) jobsByBooking.set(key, []);
    jobsByBooking.get(key).push(job);
  }

  const initialKeys = ids.map((id) => buildInitialArrivalIdempotencyKey(id));
  const accepted = initialKeys.length
    ? await MessageDispatch.find({
        bookingId: { $in: ids },
        status: 'accepted',
        idempotencyKey: { $in: initialKeys }
      })
        .select('bookingId')
        .lean()
    : [];
  const acceptedSet = new Set(accepted.map((row) => String(row.bookingId)));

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
    const result = classificationFor({
      booking,
      stay,
      schedule,
      jobs: jobsByBooking.get(String(booking._id)) || [],
      acceptedInitial: acceptedSet.has(String(booking._id)),
      comms,
      now: at,
      graceMs
    });
    rows.push({
      bookingId: String(booking._id),
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
      propertyKind: stay.propertyKind,
      recipient: maskEmail(booking.guestInfo?.email),
      ...result
    });
  }

  const byClassification = {};
  const byAction = {};
  for (const row of rows) {
    byClassification[row.classification] = (byClassification[row.classification] || 0) + 1;
    byAction[row.action] = (byAction[row.action] || 0) + 1;
  }
  return {
    now: at.toISOString(),
    horizonDays,
    scanned: rows.length,
    byClassification,
    byAction,
    gapCount: rows.filter((row) => row.action !== 'none').length,
    repairCount: rows.filter((row) => row.action === 'repair').length,
    reviewCount: rows.filter((row) => row.action === 'operator_review').length,
    rows
  };
}

async function scanGroupArrivalCoverage({
  now = new Date(),
  horizonDays = DEFAULT_HORIZON_DAYS,
  limit = 200
} = {}) {
  const at = now instanceof Date ? now : new Date(now);
  const { from, until } = normalizeWindow({ now: at, horizonDays });
  const rows = await LocationBooking.find({
    status: 'confirmed',
    checkIn: { $gte: from, $lte: until }
  })
    .select('_id status checkIn checkOut guestInfo.email childBookingIds')
    .sort({ checkIn: 1 })
    .limit(Math.max(1, Number(limit) || 200))
    .lean();

  const ids = rows.map((row) => String(row._id));
  const reviews = ids.length
    ? await ManualReviewItem.find({
        category: GROUP_HANDOFF_CATEGORY,
        entityType: 'LocationBooking',
        entityId: { $in: ids }
      })
        .select('entityId status resolution.resolvedAt')
        .lean()
    : [];
  const reviewByEntity = new Map();
  for (const review of reviews) {
    const key = String(review.entityId);
    if (!reviewByEntity.has(key)) reviewByEntity.set(key, []);
    reviewByEntity.get(key).push(review);
  }

  const items = rows.map((row) => {
    const entityReviews = reviewByEntity.get(String(row._id)) || [];
    const open = entityReviews.find((review) => review.status === 'open');
    const resolved = entityReviews.find((review) => review.status === 'resolved');
    let classification;
    let action;
    if (open) {
      classification = 'manual_handoff_open';
      action = 'operator_review';
    } else if (resolved) {
      classification = 'manual_handoff_resolved';
      action = 'none';
    } else {
      classification = 'missing_handoff';
      action = 'repair';
    }
    return {
      locationBookingId: String(row._id),
      checkIn: row.checkIn,
      checkOut: row.checkOut,
      guest: maskEmail(row.guestInfo?.email),
      childBookingIds: (row.childBookingIds || []).map(String),
      classification,
      action
    };
  });

  const byClassification = {};
  const byAction = {};
  for (const item of items) {
    byClassification[item.classification] =
      (byClassification[item.classification] || 0) + 1;
    byAction[item.action] = (byAction[item.action] || 0) + 1;
  }
  return {
    scanned: items.length,
    byClassification,
    byAction,
    gapCount: items.filter((item) => item.action !== 'none').length,
    repairCount: items.filter((item) => item.action === 'repair').length,
    rows: items
  };
}

async function scanArrivalCoverageIncludingGroups(options = {}) {
  const arrival = await scanArrivalCoverage(options);
  const group = await scanGroupArrivalCoverage(options);
  return {
    ...arrival,
    group,
    gapCount: arrival.gapCount + group.gapCount,
    repairCount: arrival.repairCount + group.repairCount,
    reviewCount: arrival.reviewCount + (group.byAction.operator_review || 0)
  };
}

async function repairMissingGroupArrivalHandoffs({
  now = new Date(),
  horizonDays = DEFAULT_HORIZON_DAYS,
  limit = 200,
  dryRun = true
} = {}) {
  const at = now instanceof Date ? now : new Date(now);
  const scan = await scanGroupArrivalCoverage({ now: at, horizonDays, limit });
  const candidates = scan.rows.filter((row) => row.action === 'repair');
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
    const locationBooking = await LocationBooking.findById(row.locationBookingId).lean();
    // eslint-disable-next-line no-await-in-loop
    const result = await ensureGroupArrivalHandoffSafely({
      locationBooking,
      childBookingIds: row.childBookingIds,
      source: 'coverage_repair'
    });
    results.push({ locationBookingId: row.locationBookingId, result });
  }
  return {
    dryRun: false,
    scanned: scan.scanned,
    candidates: candidates.length,
    repaired: results.filter((row) => row.result?.ok === true).length,
    skipped: results.filter((row) => row.result?.ok !== true).length,
    results
  };
}

async function repairMissingArrivalSchedules({
  now = new Date(),
  horizonDays = DEFAULT_HORIZON_DAYS,
  limit = DEFAULT_LIMIT,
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
  const candidates = scan.rows.filter((row) => row.action === 'repair');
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
  DEFAULT_HORIZON_DAYS,
  DEFAULT_GRACE_MS,
  GROUP_HANDOFF_CATEGORY,
  scanArrivalCoverage,
  scanGroupArrivalCoverage,
  scanArrivalCoverageIncludingGroups,
  repairMissingArrivalSchedules,
  repairMissingGroupArrivalHandoffs,
  classificationFor,
  maskEmail
};
