'use strict';

/**
 * Claim/sweep filter for the dedicated Arrival Automation V2 scheduler worker.
 *
 * When ARRIVAL_AUTOMATION_WORKER_MODE=1 (set by runArrivalAutomationWorker):
 *   - Only Cabin/Valley T-3 allowlisted rule keys are claimable/recoverable
 *   - Only jobs marked payloadSnapshot.arrivalAutomationV2 === true
 *   - Optional ARRIVAL_AUTOMATION_WORKER_EMAIL_ALLOWLIST restricts by guest email
 *
 * When mode is off, the shared scheduler keeps historical claim-all behaviour.
 */

const {
  ARRIVAL_AUTOMATION_RULE_KEYS,
  isArrivalAutomationRuleKey
} = require('./arrivalFeatureFlags');

const ENV_WORKER_MODE = 'ARRIVAL_AUTOMATION_WORKER_MODE';
const ENV_EMAIL_ALLOWLIST = 'ARRIVAL_AUTOMATION_WORKER_EMAIL_ALLOWLIST';
const ENV_ALLOW_ALL_GUESTS = 'ARRIVAL_AUTOMATION_WORKER_ALLOW_ALL_GUESTS';

function isArrivalAutomationWorkerMode(env = process.env) {
  return String(env[ENV_WORKER_MODE] || '').trim() === '1';
}

function parseEmailAllowlist(env = process.env) {
  const raw = String(env[ENV_EMAIL_ALLOWLIST] || '').trim();
  if (!raw) return null;
  const set = new Set(
    raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
  return set.size ? set : null;
}

function allowsAllGuests(env = process.env) {
  return String(env[ENV_ALLOW_ALL_GUESTS] || '').trim() === '1';
}

/**
 * Validate dedicated-worker env before start. Throws Error with reason.
 *
 * When activation flags are OFF the worker may park (dormant: true) — it must
 * not claim jobs or send SMTP. Active claim/send still requires EMAIL=1,
 * AUTOMATION=1, SCHEDULER=1, plus allowlist (or ALLOW_ALL_GUESTS).
 */
function assertArrivalWorkerEnv(env = process.env) {
  if (!isArrivalAutomationWorkerMode(env)) {
    throw new Error(`${ENV_WORKER_MODE} must be 1 for the dedicated arrival worker`);
  }
  if (String(env.MESSAGE_DISPATCHER_ENABLED || '').trim() === '1') {
    throw new Error(
      'MESSAGE_DISPATCHER_ENABLED must be 0 (V2 uses arrival adapter; GMA dispatcher must stay off)'
    );
  }
  if (String(env.MESSAGE_ORCHESTRATOR_ENABLED || '').trim() === '1') {
    throw new Error(
      'MESSAGE_ORCHESTRATOR_ENABLED must be 0 on the dedicated arrival worker (GMA isolation)'
    );
  }

  const emailOn = String(env.ARRIVAL_EMAIL_V2 || '').trim() === '1';
  const automationOn = String(env.ARRIVAL_AUTOMATION_V2 || '').trim() === '1';
  const schedulerOn = String(env.MESSAGE_SCHEDULER_WORKER_ENABLED || '').trim() === '1';

  if (!emailOn || !automationOn || !schedulerOn) {
    return {
      dormant: true,
      reason: 'activation_off',
      emailOn,
      automationOn,
      schedulerOn,
      emailAllowlist: null,
      allowAllGuests: false
    };
  }

  const allowlist = parseEmailAllowlist(env);
  if (!allowlist && !allowsAllGuests(env)) {
    throw new Error(
      `${ENV_EMAIL_ALLOWLIST} required unless ${ENV_ALLOW_ALL_GUESTS}=1 (guest production enablement)`
    );
  }
  return {
    dormant: false,
    emailAllowlist: allowlist,
    allowAllGuests: allowsAllGuests(env)
  };
}

/**
 * Decide whether a lean ScheduledMessageJob (+ optional booking) may be claimed
 * or swept by this worker process.
 *
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
function evaluateArrivalWorkerClaim({
  job,
  booking = null,
  locationBooking = null,
  env = process.env
} = {}) {
  if (!isArrivalAutomationWorkerMode(env)) {
    return { ok: true, reason: 'shared_scheduler_unfiltered' };
  }
  if (!job) return { ok: false, reason: 'job_missing' };
  if (!isArrivalAutomationRuleKey(job.ruleKey)) {
    return { ok: false, reason: 'not_arrival_allowlist' };
  }
  if (job.payloadSnapshot?.arrivalAutomationV2 !== true) {
    return { ok: false, reason: 'missing_v2_payload' };
  }

  const allowlist = parseEmailAllowlist(env);
  if (allowlist) {
    const subject = job.locationBookingId ? locationBooking : booking;
    if (job.locationBookingId && !locationBooking) {
      return { ok: false, reason: 'location_booking_missing_at_gate' };
    }
    const email = String(subject?.guestInfo?.email || '').trim().toLowerCase();
    if (!email || !allowlist.has(email)) {
      return { ok: false, reason: 'email_not_allowlisted' };
    }
  } else if (!allowsAllGuests(env)) {
    return { ok: false, reason: 'allowlist_required' };
  }

  return { ok: true };
}

/**
 * Base Mongo filter for dedicated-worker V2 arrival jobs (no time/status).
 */
function buildArrivalV2JobScopeFilter(env = process.env) {
  return {
    ruleKey: { $in: [...ARRIVAL_AUTOMATION_RULE_KEYS] },
    'payloadSnapshot.arrivalAutomationV2': true
  };
}

/**
 * Resolve bookingIds for the email allowlist (empty array if none match).
 * Returns null when allowlist is not configured (ALLOW_ALL_GUESTS path).
 */
function allowlistEmailFilters(allowlist) {
  return [...allowlist].map((e) => ({
    'guestInfo.email': new RegExp(`^${e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
  }));
}

async function resolveAllowlistedBookingIds({ Booking, env = process.env } = {}) {
  const allowlist = parseEmailAllowlist(env);
  if (!allowlist) return null;
  const rows = await Booking.find({ $or: allowlistEmailFilters(allowlist) })
    .select('_id')
    .lean();
  return rows.map((r) => r._id);
}

async function resolveAllowlistedLocationBookingIds({ LocationBooking, env = process.env } = {}) {
  const allowlist = parseEmailAllowlist(env);
  if (!allowlist || !LocationBooking) return null;
  const rows = await LocationBooking.find({ $or: allowlistEmailFilters(allowlist) })
    .select('_id')
    .lean();
  return rows.map((r) => r._id);
}

/**
 * Due-candidate filter for tickOnce.
 * Shared mode: all scheduled due jobs EXCEPT V2-marked arrival allowlist rows
 *   when ARRIVAL_AUTOMATION_V2 is not authorized — those belong to the dedicated
 *   worker / staff CLI and must not be claimed+cancelled by an unscoped tick.
 * Worker mode: V2 arrival rules only; email allowlist applied via bookingId $in.
 */
async function buildDueCandidateFilter({ now, Booking, env = process.env } = {}) {
  const base = {
    status: 'scheduled',
    scheduledFor: { $lte: now }
  };
  if (!isArrivalAutomationWorkerMode(env)) {
    let automationOn = false;
    try {
      const { isArrivalAutomationAuthorized } = require('./arrivalFeatureFlags');
      automationOn = isArrivalAutomationAuthorized(env);
    } catch (_) {
      automationOn = false;
    }
    if (!automationOn) {
      // Protect force-scheduled staff/V2 jobs while shared automation is OFF.
      return {
        filter: {
          ...base,
          $nor: [
            {
              ruleKey: { $in: [...ARRIVAL_AUTOMATION_RULE_KEYS] },
              'payloadSnapshot.arrivalAutomationV2': true
            }
          ]
        },
        scoped: false,
        protectV2WhileAutomationOff: true,
        allowlistedBookingCount: null
      };
    }
    return { filter: base, scoped: false, allowlistedBookingCount: null };
  }

  const filter = {
    ...base,
    ...buildArrivalV2JobScopeFilter(env)
  };

  const allowlist = parseEmailAllowlist(env);
  if (allowlist) {
    const ids = await resolveAllowlistedBookingIds({ Booking, env });
    const locationIds = await resolveAllowlistedLocationBookingIds({
      LocationBooking: require('../../../models/LocationBooking'),
      env
    });
    filter.$or = [
      { bookingId: { $in: ids && ids.length ? ids : [] } },
      { locationBookingId: { $in: locationIds && locationIds.length ? locationIds : [] } }
    ];
    return {
      filter,
      scoped: true,
      allowlistedBookingCount: ids ? ids.length : 0,
      allowlistedLocationBookingCount: locationIds ? locationIds.length : 0
    };
  }
  if (!allowsAllGuests(env)) {
    // Fail closed: match nothing
    filter.$or = [{ bookingId: { $in: [] } }, { locationBookingId: { $in: [] } }];
    return { filter, scoped: true, allowlistedBookingCount: 0 };
  }
  return { filter, scoped: true, allowlistedBookingCount: null };
}

/**
 * Stale-claimed filter for sweepStaleClaimedOnce.
 * Worker mode never selects GMA / non-V2 / non-allowlisted guest jobs.
 */
async function buildStaleClaimedFilter({ now, Booking, env = process.env } = {}) {
  const base = {
    status: 'claimed',
    visibilityTimeoutAt: { $lte: now }
  };
  if (!isArrivalAutomationWorkerMode(env)) {
    return { filter: base, scoped: false };
  }

  const filter = {
    ...base,
    ...buildArrivalV2JobScopeFilter(env)
  };
  const allowlist = parseEmailAllowlist(env);
  if (allowlist) {
    const ids = await resolveAllowlistedBookingIds({ Booking, env });
    const locationIds = await resolveAllowlistedLocationBookingIds({
      LocationBooking: require('../../../models/LocationBooking'),
      env
    });
    filter.$or = [
      { bookingId: { $in: ids && ids.length ? ids : [] } },
      { locationBookingId: { $in: locationIds && locationIds.length ? locationIds : [] } }
    ];
  } else if (!allowsAllGuests(env)) {
    filter.$or = [{ bookingId: { $in: [] } }, { locationBookingId: { $in: [] } }];
  }
  return { filter, scoped: true };
}

/**
 * Staff-only schedule gate: booking email must be on allowlist.
 */
function isEmailAllowlisted(email, env = process.env) {
  const allowlist = parseEmailAllowlist(env);
  if (!allowlist) return false;
  const normalized = String(email || '').trim().toLowerCase();
  return Boolean(normalized && allowlist.has(normalized));
}

module.exports = {
  ENV_WORKER_MODE,
  ENV_EMAIL_ALLOWLIST,
  ENV_ALLOW_ALL_GUESTS,
  isArrivalAutomationWorkerMode,
  parseEmailAllowlist,
  allowsAllGuests,
  assertArrivalWorkerEnv,
  evaluateArrivalWorkerClaim,
  buildArrivalV2JobScopeFilter,
  resolveAllowlistedBookingIds,
  resolveAllowlistedLocationBookingIds,
  buildDueCandidateFilter,
  buildStaleClaimedFilter,
  isEmailAllowlisted
};
