'use strict';

/**
 * Redact sensitive token material from URLs before writing access logs (Morgan).
 *
 * Covers both:
 *  - query tokens (creator-portal magic links: GET /api/creator-portal/verify?token=...)
 *  - path tokens for token-bearing pages/APIs:
 *      /(bg/)?reservation-credit-request/<token>(/withdraw)?
 *      /(bg/)?communication-preferences/<token>
 *      /(bg/)?cabin-priority/unsubscribe/<token>
 *      /(bg/)?booking-continuation/<token>
 *      /api/public/(reservation-credit-request|communication-preferences)/<token>(/withdraw)?
 *
 * The literal segment `lookup` is never a token and is left intact.
 */

const TOKEN_PATH_PREFIXES = [
  '/api/public/reservation-credit-request',
  '/api/public/communication-preferences',
  '/reservation-credit-request',
  '/bg/reservation-credit-request',
  '/communication-preferences',
  '/bg/communication-preferences',
  '/cabin-priority/unsubscribe',
  '/bg/cabin-priority/unsubscribe',
  '/booking-continuation',
  '/bg/booking-continuation'
];

const QUERY_TOKEN_PATH = '/api/creator-portal/verify';
const NON_TOKEN_SEGMENTS = new Set(['lookup']);

function redactPathToken(pathname) {
  for (const prefix of TOKEN_PATH_PREFIXES) {
    if (!pathname.startsWith(`${prefix}/`)) continue;
    const rest = pathname.slice(prefix.length + 1);
    if (!rest) continue;
    const slash = rest.indexOf('/');
    const segment = slash === -1 ? rest : rest.slice(0, slash);
    if (!segment || NON_TOKEN_SEGMENTS.has(segment)) continue;
    const remainder = slash === -1 ? '' : rest.slice(slash);
    return `${prefix}/[redacted]${remainder}`;
  }
  return pathname;
}

function redactAccessLogUrl(originalUrl) {
  if (typeof originalUrl !== 'string' || !originalUrl) return originalUrl || '';
  const q = originalUrl.indexOf('?');
  const pathPart = q === -1 ? originalUrl : originalUrl.slice(0, q);
  const queryPart = q === -1 ? '' : originalUrl.slice(q);

  let redactedPath = redactPathToken(pathPart);
  let redactedQuery = queryPart;

  if (pathPart === QUERY_TOKEN_PATH) {
    redactedQuery = queryPart.replace(/([?&])token=[^&]*/gi, '$1token=[redacted]');
  }

  if (redactedPath === pathPart && redactedQuery === queryPart) return originalUrl;
  return `${redactedPath}${redactedQuery}`;
}

/**
 * Redact any provided secret values from an arbitrary string (e.g. error
 * messages before logging). Only exact matches are replaced.
 */
function redactSecretsFromText(text, secrets = []) {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 8) continue;
    out = out.split(secret).join('[redacted]');
  }
  return out;
}

module.exports = { redactAccessLogUrl, redactSecretsFromText, TOKEN_PATH_PREFIXES };
