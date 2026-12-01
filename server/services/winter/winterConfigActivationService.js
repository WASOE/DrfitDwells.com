'use strict';

/**
 * Winter configuration activation integrity.
 *
 * Activation is the only path that promotes a draft configuration to `active`.
 * It verifies every precondition, then performs a genuinely atomic swap inside a
 * MongoDB transaction: the partial unique index plus the transaction guarantee
 * that the destination never has two active configurations and never has zero
 * active configurations visible to readers. Process interruption aborts the
 * uncommitted transaction, leaving the previous active configuration untouched.
 * When the deployment cannot offer transactions, activation refuses rather than
 * performing a non-atomic swap that would briefly drop winter protection.
 */

const mongoose = require('mongoose');
const moment = require('moment-timezone');
const WinterOperationsConfig = require('../../models/WinterOperationsConfig');
const { CONFIG_KEY } = require('./winterConfigService');
const { resolveCancellationPolicySnapshot } = require('../cancellationPolicyService');
const {
  resolveCancellationPolicyDocumentFromSnapshot
} = require('../cancellationPolicyDocumentResolver');
const { canUseMongoTransactions } = require('../../utils/mongoTransactions');
const { PROPERTY_TIMEZONE } = require('../../utils/dateTime');

const DESTINATION_KEYS = Object.freeze(['cabin', 'valley']);
const REQUIRED_INDEX_NAMES = Object.freeze([
  'destinationKey_1_version_1',
  'winter_config_one_active_per_destination'
]);
const MIN_DISCLOSURE_LENGTH = 30;

class WinterConfigActivationError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'WinterConfigActivationError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function isSofiaCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = moment.tz(value, 'YYYY-MM-DD', true, PROPERTY_TIMEZONE);
  return parsed.isValid() && parsed.format('YYYY-MM-DD') === value;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateDisclosure(disclosure, errors) {
  if (!disclosure || typeof disclosure !== 'object') {
    errors.push('disclosure is required');
    return;
  }
  for (const lang of ['en', 'bg']) {
    const text = disclosure[lang];
    if (!isNonEmptyString(text) || text.trim().length < MIN_DISCLOSURE_LENGTH) {
      errors.push(`disclosure.${lang} must be complete (min ${MIN_DISCLOSURE_LENGTH} chars)`);
    }
  }
}

function validateConditions(conditions, errors) {
  if (!conditions || typeof conditions !== 'object') {
    errors.push('conditions are required');
    return;
  }
  for (const lang of ['en', 'bg']) {
    const block = conditions[lang];
    if (!block || typeof block !== 'object') {
      errors.push(`conditions.${lang} are required`);
      continue;
    }
    if (!isNonEmptyString(block.title)) errors.push(`conditions.${lang}.title is required`);
    if (!Array.isArray(block.items) || block.items.length === 0) {
      errors.push(`conditions.${lang}.items must be a non-empty array`);
    }
  }
}

function validateAccommodationScope(config, errors) {
  if (!DESTINATION_KEYS.includes(config.destinationKey)) {
    errors.push('destinationKey must be cabin or valley');
  }
  if (config.propertyKind !== config.destinationKey) {
    errors.push('propertyKind must match destinationKey');
  }
  const keys = Array.isArray(config.accommodationKeys) ? config.accommodationKeys : [];
  if (keys.length === 0) {
    errors.push('accommodationKeys must not be empty');
    return;
  }
  const seen = new Set();
  for (const key of keys) {
    const normalized = typeof key === 'string' ? key.trim().toLowerCase() : '';
    if (!normalized) {
      errors.push('accommodationKeys entries must be non-empty slugs');
      continue;
    }
    if (seen.has(normalized)) errors.push(`accommodationKeys contains duplicate ${normalized}`);
    seen.add(normalized);
  }
}

function validateDates(config, errors) {
  const startOk = isSofiaCalendarDate(config.startsOn);
  const endOk = isSofiaCalendarDate(config.endsOn);
  if (!startOk) errors.push('startsOn must be a valid Sofia calendar date (YYYY-MM-DD)');
  if (!endOk) errors.push('endsOn must be a valid Sofia calendar date (YYYY-MM-DD)');
  if (startOk && endOk && !(config.startsOn < config.endsOn)) {
    errors.push('startsOn must precede endsOn');
  }
}

function validateLegalApproval(config, errors) {
  if (config.legalReviewStatus !== 'approved') {
    errors.push('legalReviewStatus must be approved before activation');
  }
  const meta = config.legalApprovalMetadata || {};
  if (!meta.reviewedAt) errors.push('legalApprovalMetadata.reviewedAt is required');
  if (!isNonEmptyString(meta.reviewedBy)) errors.push('legalApprovalMetadata.reviewedBy is required');
}

async function validatePolicy(config, errors, deps) {
  if (!isNonEmptyString(config.policyCode)) {
    errors.push('policyCode is required');
    return;
  }
  if (!Number.isInteger(Number(config.policyVersion)) || Number(config.policyVersion) < 1) {
    errors.push('policyVersion must be a positive integer');
    return;
  }
  const resolve = deps.resolvePolicySnapshot || resolveCancellationPolicySnapshot;
  let snapshot;
  try {
    snapshot = await resolve(config.policyCode, Number(config.policyVersion), deps);
  } catch (error) {
    errors.push(`referenced cancellation policy ${config.policyCode}@v${config.policyVersion} does not exist or is invalid`);
    return;
  }
  if (!snapshot) {
    errors.push('referenced cancellation policy was not found');
    return;
  }
  if (snapshot.status !== 'active') {
    errors.push('referenced cancellation policy must be active');
  }
  if (
    String(snapshot.code || '').toLowerCase() !== String(config.policyCode).toLowerCase() ||
    Number(snapshot.version) !== Number(config.policyVersion)
  ) {
    errors.push('referenced cancellation policy identity does not match configuration');
  }
  if (!snapshot.winterConditions) {
    errors.push('referenced cancellation policy is missing winter conditions');
  }
  if (!snapshot.weatherPostponementRule) {
    errors.push('referenced cancellation policy is missing weather postponement rule');
  }
  // The referenced policy must itself be legally approved, with complete
  // approval metadata and a valid immutable published document identity.
  if (snapshot.legalReviewStatus !== 'approved') {
    errors.push('referenced cancellation policy must have approved legal review');
  }
  const policyMeta = snapshot.legalApprovalMetadata || {};
  if (!policyMeta.reviewedAt || !isNonEmptyString(policyMeta.reviewedBy)) {
    errors.push('referenced cancellation policy must have complete legal approval metadata');
  }
  try {
    resolveCancellationPolicyDocumentFromSnapshot(snapshot);
  } catch (error) {
    errors.push(`referenced cancellation policy has no valid immutable document identity (${error.code || error.message})`);
  }
}

async function validateIndexes(Model, errors) {
  let indexes;
  try {
    indexes = await Model.collection.indexes();
  } catch (error) {
    errors.push(`unable to read indexes: ${error.message}`);
    return;
  }
  const byName = new Map(indexes.map((idx) => [idx.name, idx]));
  if (!byName.has('destinationKey_1_version_1')) {
    errors.push('required unique index destinationKey_1_version_1 is missing');
  }
  const partial = byName.get('winter_config_one_active_per_destination');
  if (!partial) {
    errors.push('required unique active-config index is missing');
  } else if (
    !partial.unique ||
    partial.partialFilterExpression?.status !== 'active'
  ) {
    errors.push('active-config index must be unique and filter status=active');
  }
}

async function validateAccommodationExistence(config, errors, deps) {
  if (typeof deps.resolveAccommodation !== 'function') return;
  for (const key of config.accommodationKeys || []) {
    let found;
    try {
      found = await deps.resolveAccommodation(key, config.destinationKey);
    } catch (error) {
      errors.push(`unable to resolve accommodation ${key}: ${error.message}`);
      continue;
    }
    if (!found) {
      errors.push(`accommodation ${key} does not exist as an active ${config.destinationKey} entity`);
    }
  }
}

/**
 * @returns {Promise<{ ok: boolean, errors: string[] }>}
 */
async function validateWinterConfigForActivation(config, deps = {}) {
  const errors = [];
  if (!config) {
    return { ok: false, errors: ['configuration is required'] };
  }
  validateDates(config, errors);
  validateAccommodationScope(config, errors);
  validateDisclosure(config.disclosure, errors);
  validateConditions(config.conditions, errors);
  validateLegalApproval(config, errors);
  await validatePolicy(config, errors, deps);
  if (deps.skipIndexCheck !== true) {
    await validateIndexes(deps.Model || WinterOperationsConfig, errors);
  }
  await validateAccommodationExistence(config, errors, deps);
  return { ok: errors.length === 0, errors };
}

/**
 * Promote a draft configuration to active with a genuinely atomic swap.
 *
 * Preconditions are validated before any mutation. The swap runs inside a
 * MongoDB transaction so readers only ever observe the pre-swap or post-swap
 * state (never zero active configurations). Process interruption aborts the
 * uncommitted transaction. Concurrent activation is serialized by the
 * transaction and the unique active-per-destination index. When transactions
 * are unavailable, activation refuses rather than perform a non-atomic swap.
 */
async function activateWinterConfig({ destinationKey, version }, deps = {}) {
  const Model = deps.Model || WinterOperationsConfig;
  const target = await Model.findOne({
    key: CONFIG_KEY,
    destinationKey,
    version: Number(version)
  });
  if (!target) {
    throw new WinterConfigActivationError(
      'CONFIG_NOT_FOUND',
      `Configuration ${destinationKey}@v${version} was not found`
    );
  }

  const validation = await validateWinterConfigForActivation(target, deps);
  if (!validation.ok) {
    throw new WinterConfigActivationError(
      'CONFIG_INVALID',
      'Configuration failed activation validation',
      validation.errors
    );
  }

  const canUseTxn = deps.canUseMongoTransactions
    ? await deps.canUseMongoTransactions()
    : await canUseMongoTransactions();
  if (!canUseTxn) {
    throw new WinterConfigActivationError(
      'ACTIVATION_REQUIRES_TRANSACTION',
      'Activation requires a MongoDB deployment with transactions (replica set) so the active configuration can be swapped atomically without dropping winter protection'
    );
  }

  let previousVersion = null;
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const actives = await Model.find(
        { key: CONFIG_KEY, destinationKey, status: 'active' },
        null,
        { session }
      );
      if (actives.length > 1) {
        throw new WinterConfigActivationError(
          'MULTIPLE_ACTIVE_CONFIGS',
          `Destination ${destinationKey} has multiple active configurations`
        );
      }
      const previous =
        actives.find((doc) => String(doc._id) !== String(target._id)) || null;
      previousVersion = previous ? Number(previous.version) : null;
      if (previous) {
        previous.status = 'retired';
        await previous.save({ session });
      }
      if (target.status !== 'active') {
        target.status = 'active';
        await target.save({ session });
      }
    });
  } finally {
    await session.endSession();
  }

  // Never report success unless the post-state is verified. (The transaction
  // guarantees atomicity; this confirms the committed invariant.)
  const postActive = await Model.find({
    key: CONFIG_KEY,
    destinationKey,
    status: 'active'
  }).lean();
  if (postActive.length !== 1 || String(postActive[0]._id) !== String(target._id)) {
    throw new WinterConfigActivationError(
      'ACTIVATION_VERIFY_FAILED',
      'Activation did not produce exactly the target configuration as the single active configuration',
      { activeCount: postActive.length }
    );
  }

  return {
    ok: true,
    destinationKey,
    version: Number(version),
    previousVersion
  };
}

module.exports = {
  DESTINATION_KEYS,
  REQUIRED_INDEX_NAMES,
  WinterConfigActivationError,
  isSofiaCalendarDate,
  validateWinterConfigForActivation,
  activateWinterConfig
};
