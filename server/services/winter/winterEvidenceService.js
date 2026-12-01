'use strict';

const { resolveCancellationPolicySnapshot } = require('../cancellationPolicyService');
const {
  resolveCancellationPolicyDocumentFromSnapshot
} = require('../cancellationPolicyDocumentResolver');
const { WinterConfigIntegrityError } = require('./winterConfigService');

/**
 * Runtime legal-integrity guard for the referenced winter cancellation policy.
 * Mirrors activation-time invariants so an applicable winter stay can never use
 * a policy that is not active, not legally approved, missing approval metadata,
 * or lacks a valid immutable published document.
 */
function assertWinterPolicyIntegrity(policySnapshot) {
  if (!policySnapshot || typeof policySnapshot !== 'object') {
    throw new WinterConfigIntegrityError(
      'WINTER_POLICY_MISSING',
      'Referenced winter cancellation policy snapshot is required'
    );
  }
  if (policySnapshot.status !== 'active') {
    throw new WinterConfigIntegrityError(
      'WINTER_POLICY_NOT_ACTIVE',
      'Referenced winter cancellation policy is not active',
      { status: policySnapshot.status ?? null }
    );
  }
  if (policySnapshot.legalReviewStatus !== 'approved') {
    throw new WinterConfigIntegrityError(
      'WINTER_POLICY_LEGAL_NOT_APPROVED',
      'Referenced winter cancellation policy has not passed legal approval',
      { legalReviewStatus: policySnapshot.legalReviewStatus ?? null }
    );
  }
  const meta = policySnapshot.legalApprovalMetadata || {};
  if (!meta.reviewedAt || !meta.reviewedBy) {
    throw new WinterConfigIntegrityError(
      'WINTER_POLICY_LEGAL_METADATA_INCOMPLETE',
      'Referenced winter cancellation policy is missing complete legal approval metadata'
    );
  }
  // Valid immutable document identity (throws POLICY_DOCUMENT_* if unpublished/drifted).
  resolveCancellationPolicyDocumentFromSnapshot(policySnapshot);
}

/**
 * Compose immutable winter evidence from an active destination config and the
 * referenced policy snapshot.
 *
 * The winter document URL is always resolved through the canonical policy
 * document resolver so a single published document backs the evidence.
 *
 * `policyApplied` distinguishes:
 *  - true:  the referenced winter policy IS the contractual cancellation policy
 *           for this stay (normal winter stays).
 *  - false: the stay keeps its own commercial cancellation policy (e.g. fixed
 *           packages); winter evidence is attached alongside, never replacing it.
 */
function evidenceFromPolicy(config, policySnapshot, { policyApplied = false } = {}) {
  assertWinterPolicyIntegrity(policySnapshot);
  const shared = policySnapshot?.winterConditions?.shared || null;
  const weatherRule = policySnapshot?.weatherPostponementRule || null;
  const document = resolveCancellationPolicyDocumentFromSnapshot(policySnapshot || {});
  return {
    applicable: true,
    destinationKey: config.destinationKey,
    configVersion: Number(config.version),
    configStartsOn: config.startsOn,
    configEndsOn: config.endsOn,
    propertyKind: config.propertyKind,
    accommodationKeys: [...(config.accommodationKeys || [])],
    conditionsVersion: config.conditionsVersion,
    disclosureVersion: config.disclosureVersion,
    policyCode: config.policyCode,
    policyVersion: Number(config.policyVersion),
    policyApplied: policyApplied === true,
    documentUrl: document.url,
    disclosure: config.disclosure || null,
    conditions: config.conditions || null,
    sharedTerms: shared,
    weatherPostponementRule: weatherRule
      ? {
          enabled: weatherRule.enabled === true,
          defaultResolution: weatherRule.defaultResolution || null,
          adminFeeCents: Number(weatherRule.adminFeeCents || 0),
          requiresManualExecution: weatherRule.requiresManualExecution !== false,
          ordinaryWeatherAutomatic: weatherRule.ordinaryWeatherAutomatic === true,
          mandatoryRightsUnaffected: weatherRule.mandatoryRightsUnaffected !== false
        }
      : null
  };
}

async function buildWinterEvidence(config, {
  policySnapshot = null,
  policyApplied = false,
  deps = {}
} = {}) {
  if (!config) return null;
  const snapshot =
    policySnapshot ||
    (await resolveCancellationPolicySnapshot(config.policyCode, config.policyVersion, deps));
  return evidenceFromPolicy(config, snapshot, { policyApplied });
}

module.exports = {
  assertWinterPolicyIntegrity,
  evidenceFromPolicy,
  buildWinterEvidence
};
