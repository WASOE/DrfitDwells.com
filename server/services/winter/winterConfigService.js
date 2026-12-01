'use strict';

const WinterOperationsConfig = require('../../models/WinterOperationsConfig');
const { formatSofiaDateOnly } = require('../../utils/dateTime');

const ENV_FLAG = 'WINTER_OPERATIONS_ENABLED';
const CONFIG_KEY = 'winter-operations';

/**
 * Typed integrity failure for winter configuration.
 *
 * These are NOT normal "winter not applicable" states. They represent a broken
 * operational invariant (ambiguous active configuration, active configuration
 * lacking approved legal review, or an invalid policy identity). Callers MUST
 * propagate them and fail closed — never convert them into `applicable: false`,
 * which would silently apply non-winter terms to guests who should be protected.
 */
class WinterConfigIntegrityError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'WinterConfigIntegrityError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

/**
 * INTEGRATION CONTRACT — winter configuration vs. hosting availability.
 *
 * Winter configuration is SEASONAL POLICY only. It never represents, and must
 * never be treated as, hosting availability or an operational suspension.
 * Retiring/activating a winter configuration only changes which seasonal
 * disclosure/policy terms apply to new quotes; it does not pause, block or
 * suspend hosting.
 *
 * Operational availability — including deliberately suspending either
 * destination — is owned exclusively by the canonical availability system and
 * will be executed in a later batch. This constant records the canonical sources
 * a future suspension operation must use. Do not implement a parallel
 * availability store, and do not derive availability from winter configuration.
 */
const CANONICAL_HOSTING_AVAILABILITY = Object.freeze({
  owner: 'canonical-availability',
  entityFlags: Object.freeze(['Cabin.isActive', 'CabinType.isActive', 'Unit.isActive']),
  blockingModel: 'AvailabilityBlock',
  blockingBlockTypes: Object.freeze(['external_hold', 'manual_block', 'maintenance', 'reservation', 'checkout_hold']),
  legacyBlockedDates: Object.freeze(['Cabin.blockedDates', 'Unit.blockedDates']),
  suspensionExecutionBatch: 'later'
});

function isWinterOperationsEnabled(env = process.env) {
  return String(env[ENV_FLAG] || '').trim() === '1';
}

function resolveDestinationKey(entity = {}) {
  const kind = entity.propertyKind != null ? String(entity.propertyKind).trim().toLowerCase() : '';
  return kind === 'cabin' || kind === 'valley' ? kind : null;
}

function resolveAccommodationKey(entity = {}) {
  const raw = entity.slug != null ? entity.slug : entity.accommodationKey;
  return raw ? String(raw).trim().toLowerCase() : null;
}

function normalizeStayDates(checkIn, checkOut) {
  const start = checkIn ? formatSofiaDateOnly(checkIn) : null;
  const end = checkOut ? formatSofiaDateOnly(checkOut) : null;
  return { start, end };
}

function isWinterApplicable({ checkIn, checkOut, entity, config }) {
  if (!config || config.status !== 'active') return false;
  const destinationKey = resolveDestinationKey(entity);
  if (!destinationKey || destinationKey !== config.destinationKey) return false;
  const accommodationKey = resolveAccommodationKey(entity);
  const allowed = (config.accommodationKeys || []).map((k) => String(k).toLowerCase());
  if (allowed.length && (!accommodationKey || !allowed.includes(accommodationKey))) return false;
  const { start, end } = normalizeStayDates(checkIn, checkOut);
  if (!start || !end) return false;
  return start < config.endsOn && end > config.startsOn;
}

/**
 * Load the single active configuration for a destination.
 * Never silently chooses a "newest" when the invariant is broken; a broken
 * invariant raises a typed integrity error so callers fail closed.
 */
async function loadActiveWinterConfig({
  destinationKey,
  Model = WinterOperationsConfig
} = {}) {
  if (!destinationKey) return null;
  const actives = await Model.find({ key: CONFIG_KEY, destinationKey, status: 'active' }).lean();
  if (actives.length > 1) {
    throw new WinterConfigIntegrityError(
      'MULTIPLE_ACTIVE_WINTER_CONFIGS',
      `Destination ${destinationKey} has multiple active winter configurations`,
      { destinationKey, activeCount: actives.length }
    );
  }
  return actives[0] || null;
}

/**
 * Runtime legal-integrity guard for an applicable active configuration.
 * Enforced at quote time (not only at activation) so an active configuration
 * that is not fully legally approved can never silently apply or silently drop
 * out of the winter disclosure path.
 */
function assertActiveWinterConfigIntegrity(config) {
  if (!config) {
    throw new WinterConfigIntegrityError('WINTER_CONFIG_MISSING', 'Active winter configuration is required');
  }
  if (config.status !== 'active') {
    throw new WinterConfigIntegrityError('WINTER_CONFIG_NOT_ACTIVE', 'Winter configuration is not active', {
      status: config.status
    });
  }
  if (config.legalReviewStatus !== 'approved') {
    throw new WinterConfigIntegrityError(
      'WINTER_CONFIG_LEGAL_NOT_APPROVED',
      'Active winter configuration has not passed legal approval',
      { legalReviewStatus: config.legalReviewStatus ?? null }
    );
  }
  const meta = config.legalApprovalMetadata || {};
  if (!meta.reviewedAt || !meta.reviewedBy) {
    throw new WinterConfigIntegrityError(
      'WINTER_CONFIG_LEGAL_METADATA_INCOMPLETE',
      'Active winter configuration is missing complete legal approval metadata'
    );
  }
  if (
    !config.policyCode ||
    !Number.isInteger(Number(config.policyVersion)) ||
    Number(config.policyVersion) < 1
  ) {
    throw new WinterConfigIntegrityError(
      'WINTER_CONFIG_POLICY_IDENTITY_INVALID',
      'Active winter configuration has an invalid policy identity'
    );
  }
}

async function resolveWinterContext({
  checkIn,
  checkOut,
  entity,
  config = undefined,
  destinationKey = null,
  Model = WinterOperationsConfig,
  env = process.env
} = {}) {
  if (!isWinterOperationsEnabled(env)) return { applicable: false, reason: 'flag_disabled' };
  const destination = destinationKey || resolveDestinationKey(entity);
  if (!destination) return { applicable: false, reason: 'destination_unknown' };
  // A multiple-active integrity failure propagates (never downgraded to
  // `applicable: false`).
  const active = config === undefined
    ? await loadActiveWinterConfig({ destinationKey: destination, Model })
    : config;
  if (!active) return { applicable: false, reason: 'no_active_config' };
  if (active.status !== 'active') return { applicable: false, reason: 'config_not_active' };
  if (!isWinterApplicable({ checkIn, checkOut, entity, config: active })) {
    return { applicable: false, reason: 'not_applicable', config: active };
  }
  // Runtime legal integrity for an applicable active configuration.
  assertActiveWinterConfigIntegrity(active);
  return { applicable: true, destinationKey: destination, config: active };
}

module.exports = {
  ENV_FLAG,
  CONFIG_KEY,
  CANONICAL_HOSTING_AVAILABILITY,
  WinterConfigIntegrityError,
  isWinterOperationsEnabled,
  isWinterApplicable,
  loadActiveWinterConfig,
  assertActiveWinterConfigIntegrity,
  resolveWinterContext,
  resolveDestinationKey,
  resolveAccommodationKey
};
