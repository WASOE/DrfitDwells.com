'use strict';

const { resolveCancellationPolicySnapshot } = require('../cancellationPolicyService');

function evidenceFromPolicy(config, policySnapshot, { policyApplied = false } = {}) {
  const shared = policySnapshot?.winterConditions?.shared || null;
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
    documentUrl: policySnapshot?.winterConditions?.documentUrl || null,
    disclosure: config.disclosure || null,
    conditions: config.conditions || null,
    sharedTerms: shared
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
