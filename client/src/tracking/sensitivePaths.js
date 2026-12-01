/**
 * Centralized handling of sensitive token-bearing SPA paths.
 *
 * Tokens are single-use secrets carried in the path for magic-link style pages.
 * We (a) prevent third-party tags from loading on those pages and (b) redact the
 * token from any URL we hand to analytics.
 */
export const TOKEN_PATH_PREFIXES = [
  '/reservation-credit-request',
  '/bg/reservation-credit-request',
  '/communication-preferences',
  '/bg/communication-preferences',
  '/cabin-priority/unsubscribe',
  '/bg/cabin-priority/unsubscribe',
  '/booking-continuation',
  '/bg/booking-continuation'
];

const NON_TOKEN_SEGMENTS = new Set(['lookup']);
const REDACTED = '[redacted]';

export function sanitizeTrackingPath(pathname) {
  const value = typeof pathname === 'string' ? pathname : '';
  for (const prefix of TOKEN_PATH_PREFIXES) {
    if (!value.startsWith(`${prefix}/`)) continue;
    const rest = value.slice(prefix.length + 1);
    const slash = rest.indexOf('/');
    const segment = slash === -1 ? rest : rest.slice(0, slash);
    if (!segment || NON_TOKEN_SEGMENTS.has(segment)) return value;
    const remainder = slash === -1 ? '' : rest.slice(slash);
    return `${prefix}/${REDACTED}${remainder}`;
  }
  return value;
}

export function sanitizeTrackingUrl(url) {
  if (typeof url !== 'string' || !url) return url || '';
  try {
    const parsed = new URL(url, 'https://driftdwells.com');
    parsed.pathname = sanitizeTrackingPath(parsed.pathname);
    if (url.startsWith('/')) return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    return parsed.toString();
  } catch {
    return url;
  }
}

/** True when the current path carries a sensitive token (excludes the literal lookup path). */
export function isSensitiveTokenPath(pathname) {
  const value = typeof pathname === 'string' ? pathname.split('?')[0] : '';
  if (!value) return false;
  return TOKEN_PATH_PREFIXES.some((prefix) => {
    if (!value.startsWith(`${prefix}/`)) return false;
    const segment = value.slice(prefix.length + 1).split('/')[0];
    return Boolean(segment) && !NON_TOKEN_SEGMENTS.has(segment);
  });
}
