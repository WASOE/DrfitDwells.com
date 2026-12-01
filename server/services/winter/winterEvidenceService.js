'use strict';

const { resolveCancellationPolicySnapshot } = require('../cancellationPolicyService');
const {
  resolveCancellationPolicyDocumentFromSnapshot
} = require('../cancellationPolicyDocumentResolver');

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
  evidenceFromPolicy,
  buildWinterEvidence
};
