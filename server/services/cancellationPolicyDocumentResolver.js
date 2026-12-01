'use strict';

/**
 * Authoritative cancellation-policy document resolver.
 *
 * Single source of truth mapping a policy identity (`code@version`) to the
 * immutable legal document URL that was published for that exact version.
 *
 * Every consumer (quote generation, checkout presentation, legal acceptance,
 * finalization, payment recovery and historical policy resolution) MUST resolve
 * document URLs through this module. Do not hardcode policy PDF paths elsewhere.
 *
 * The registry is append-only: published URLs never change for a given version.
 * Adding a version means publishing a new document and appending here.
 */

const POLICY_CODE = 'normal-stay-standard';

const POLICY_DOCUMENT_URLS = Object.freeze({
  [`${POLICY_CODE}@1`]: '/legal/cancellation-policy-2026-04-19-v1.pdf',
  [`${POLICY_CODE}@2`]: '/legal/cancellation-policy-2026-10-12-v2.pdf',
  [`${POLICY_CODE}@3`]: '/legal/cancellation-policy-2026-12-01-v3.pdf'
});

class PolicyDocumentResolutionError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'PolicyDocumentResolutionError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function normalizeIdentity(code, version) {
  const normalizedCode = code != null ? String(code).trim().toLowerCase() : '';
  const normalizedVersion = Number(version);
  if (!normalizedCode) {
    throw new PolicyDocumentResolutionError(
      'POLICY_DOCUMENT_IDENTITY_INVALID',
      'Cancellation policy code is required to resolve a document'
    );
  }
  if (!Number.isInteger(normalizedVersion) || normalizedVersion < 1) {
    throw new PolicyDocumentResolutionError(
      'POLICY_DOCUMENT_IDENTITY_INVALID',
      'Cancellation policy version must be a positive integer to resolve a document'
    );
  }
  return { code: normalizedCode, version: normalizedVersion };
}

/**
 * @returns {Readonly<{ code: string, version: number, url: string }>}
 */
function resolveCancellationPolicyDocument(code, version) {
  const identity = normalizeIdentity(code, version);
  const url = POLICY_DOCUMENT_URLS[`${identity.code}@${identity.version}`];
  if (!url) {
    throw new PolicyDocumentResolutionError(
      'POLICY_DOCUMENT_UNPUBLISHED',
      `No published legal document for cancellation policy ${identity.code}@v${identity.version}`
    );
  }
  return Object.freeze({ code: identity.code, version: identity.version, url });
}

/**
 * Resolve canonical identity + document for a policy snapshot/object.
 *
 * The published registry is authoritative. If the object carries an embedded
 * `winterConditions.documentUrl`, it must match the registry for that exact
 * version or resolution fails closed (guards against drifted/duplicated URLs).
 */
function resolveCancellationPolicyDocumentFromSnapshot(snapshot = {}) {
  const resolved = resolveCancellationPolicyDocument(snapshot.code, snapshot.version);
  const embeddedUrl = snapshot?.winterConditions?.documentUrl;
  if (embeddedUrl != null && String(embeddedUrl) !== resolved.url) {
    throw new PolicyDocumentResolutionError(
      'POLICY_DOCUMENT_URL_DRIFT',
      `Embedded document URL does not match the published document for ${resolved.code}@v${resolved.version}`,
      { embeddedUrl, expectedUrl: resolved.url }
    );
  }
  return resolved;
}

function isKnownCancellationPolicyVersion(code, version) {
  try {
    resolveCancellationPolicyDocument(code, version);
    return true;
  } catch {
    return false;
  }
}

function listKnownPolicyDocuments() {
  return Object.freeze(
    Object.entries(POLICY_DOCUMENT_URLS).map(([key, url]) => {
      const [code, version] = key.split('@');
      return Object.freeze({ code, version: Number(version), url });
    })
  );
}

module.exports = {
  POLICY_CODE,
  POLICY_DOCUMENT_URLS,
  PolicyDocumentResolutionError,
  normalizeIdentity,
  resolveCancellationPolicyDocument,
  resolveCancellationPolicyDocumentFromSnapshot,
  isKnownCancellationPolicyVersion,
  listKnownPolicyDocuments
};
