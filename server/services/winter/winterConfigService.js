'use strict';

const WinterOperationsConfig = require('../../models/WinterOperationsConfig');
const { formatSofiaDateOnly } = require('../../utils/dateTime');

const ENV_FLAG = 'WINTER_OPERATIONS_ENABLED';
const CONFIG_KEY = 'winter-operations';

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

async function loadActiveWinterConfig({
  destinationKey,
  Model = WinterOperationsConfig
} = {}) {
  if (!destinationKey) return null;
  return Model.findOne({ key: CONFIG_KEY, destinationKey, status: 'active' })
    .sort({ version: -1 })
    .lean();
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
  const active = config === undefined
    ? await loadActiveWinterConfig({ destinationKey: destination, Model })
    : config;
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
  isWinterOperationsEnabled,
  isWinterApplicable,
  loadActiveWinterConfig,
  resolveWinterContext,
  resolveDestinationKey,
  resolveAccommodationKey
};
