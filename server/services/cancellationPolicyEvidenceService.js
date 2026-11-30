'use strict';

const {
  resolveCancellationPolicySnapshot,
  CancellationPolicyError
} = require('./cancellationPolicyService');

function frozenPolicy(booking) {
  return (
    booking?.resourceFinalizationSnapshot?.cancellationPolicy ||
    booking?.cancellationPolicySnapshot ||
    booking?.chosenPaymentScheduleSnapshot?.cancellationPolicy ||
    null
  );
}

function explicitLegacyIdentity(input = {}) {
  const codeRaw =
    input.legacyCancellationPolicyCode != null
      ? input.legacyCancellationPolicyCode
      : input.cancellationPolicyCode;
  const versionRaw =
    input.legacyCancellationPolicyVersion != null
      ? input.legacyCancellationPolicyVersion
      : input.cancellationPolicyVersion;
  if (codeRaw == null && versionRaw == null) return null;
  const code = String(codeRaw || '').trim().toLowerCase();
  const version = Number(versionRaw);
  if (!code || !Number.isInteger(version) || version < 1) {
    throw new CancellationPolicyError(
      'CANCELLATION_POLICY_IDENTITY_AMBIGUOUS',
      'Legacy cancellation policy code and version must be supplied together'
    );
  }
  return { code, version };
}

/**
 * Resolve explicit policy evidence for an existing reservation.
 *
 * Order:
 * 1. Frozen booking snapshot (authoritative).
 * 2. Operator-supplied exact legacy policy identity.
 * 3. The exact policy accepted at checkout (booking.legalAcceptance).
 *
 * Missing evidence fails closed. Never substitute the latest policy and never
 * treat absence as automatic forfeiture.
 */
async function resolveCancellationPolicyEvidence(booking, { settlement = null, deps = {} } = {}) {
  const frozen = frozenPolicy(booking);
  if (frozen) {
    return {
      snapshot: frozen,
      source: 'frozen_snapshot',
      code: frozen.code || null,
      version: frozen.version || null
    };
  }

  const operatorIdentity = explicitLegacyIdentity(settlement || {});
  const accepted = booking?.legalAcceptance || {};
  const acceptedIdentity =
    accepted.cancellationPolicyCode && accepted.cancellationPolicyVersion != null
      ? {
          code: String(accepted.cancellationPolicyCode).trim().toLowerCase(),
          version: Number(accepted.cancellationPolicyVersion)
        }
      : null;

  if (
    operatorIdentity &&
    acceptedIdentity &&
    (operatorIdentity.code !== acceptedIdentity.code ||
      operatorIdentity.version !== acceptedIdentity.version)
  ) {
    throw new CancellationPolicyError(
      'LEGACY_POLICY_EVIDENCE_CONFLICT',
      'Operator legacy policy identity conflicts with recorded contractual evidence'
    );
  }

  const identity = acceptedIdentity || operatorIdentity;
  const source = acceptedIdentity ? 'legal_acceptance' : 'ops_explicit';

  if (!identity || !identity.code || !Number.isInteger(identity.version)) {
    throw new CancellationPolicyError(
      'LEGACY_POLICY_EVIDENCE_REQUIRED',
      'Historical reservation has no frozen cancellation policy. Provide the exact legacy policy code and version for settlement.'
    );
  }

  const snapshot = await resolveCancellationPolicySnapshot(identity.code, identity.version, deps);
  return {
    snapshot,
    source,
    code: identity.code,
    version: identity.version
  };
}

module.exports = {
  resolveCancellationPolicyEvidence,
  explicitLegacyIdentity,
  frozenPolicy
};
