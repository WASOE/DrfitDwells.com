'use strict';

const WinterOperationsConfig = require('../../models/WinterOperationsConfig');
const { formatSofiaDateOnly } = require('../../utils/dateTime');

const ENV_FLAG = 'WINTER_OPERATIONS_ENABLED';
const CONFIG_KEY = 'winter-operations';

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
 * invariant throws so callers fail closed and surface the problem.
 */
async function loadActiveWinterConfig({
  destinationKey,
  Model = WinterOperationsConfig
} = {}) {
  if (!destinationKey) return null;
  const actives = await Model.find({ key: CONFIG_KEY, destinationKey, status: 'active' }).lean();
  if (actives.length > 1) {
    const error = new Error(
      `Destination ${destinationKey} has multiple active winter configurations`
    );
    error.code = 'MULTIPLE_ACTIVE_WINTER_CONFIGS';
    throw error;
  }
  return actives[0] || null;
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
  let active;
  try {
    active = config === undefined
      ? await loadActiveWinterConfig({ destinationKey: destination, Model })
      : config;
  } catch (error) {
    if (error.code === 'MULTIPLE_ACTIVE_WINTER_CONFIGS') {
      return { applicable: false, reason: 'multiple_active_configs' };
    }
    throw error;
  }
  if (!active) return { applicable: false, reason: 'no_active_config' };
  if (active.status !== 'active') return { applicable: false, reason: 'config_not_active' };
  if (!isWinterApplicable({ checkIn, checkOut, entity, config: active })) {
    return { applicable: false, reason: 'not_applicable', config: active };
  }
  return { applicable: true, destinationKey: destination, config: active };
}

module.exports = {
  ENV_FLAG,
  CONFIG_KEY,
  CANONICAL_HOSTING_AVAILABILITY,
  isWinterOperationsEnabled,
  isWinterApplicable,
  loadActiveWinterConfig,
  resolveWinterContext,
  resolveDestinationKey,
  resolveAccommodationKey
};
