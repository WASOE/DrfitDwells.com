import { describe, it, expect } from 'vitest';
import {
  sanitizeTrackingPath,
  sanitizeTrackingUrl,
  isSensitiveTokenPath
} from './sensitivePaths';

const TOKEN = 'T'.repeat(43);

describe('sensitive token path handling', () => {
  it('redacts tokens from tracked paths for all token routes', () => {
    expect(sanitizeTrackingPath(`/reservation-credit-request/${TOKEN}`)).toBe(
      '/reservation-credit-request/[redacted]'
    );
    expect(sanitizeTrackingPath(`/bg/communication-preferences/${TOKEN}`)).toBe(
      '/bg/communication-preferences/[redacted]'
    );
    expect(sanitizeTrackingPath(`/cabin-priority/unsubscribe/${TOKEN}`)).toBe(
      '/cabin-priority/unsubscribe/[redacted]'
    );
    expect(sanitizeTrackingPath(`/booking-continuation/${TOKEN}`)).toBe(
      '/booking-continuation/[redacted]'
    );
  });

  it('never redacts the literal lookup path or ordinary pages', () => {
    expect(sanitizeTrackingPath('/reservation-credit-request/lookup')).toBe(
      '/reservation-credit-request/lookup'
    );
    expect(sanitizeTrackingPath('/stays/lux-cabin')).toBe('/stays/lux-cabin');
  });

  it('sanitizes full URLs including query and hash', () => {
    expect(sanitizeTrackingUrl(`/reservation-credit-request/${TOKEN}?x=1#f`)).toBe(
      '/reservation-credit-request/[redacted]?x=1#f'
    );
  });

  it('detects token-bearing paths but not the lookup path', () => {
    expect(isSensitiveTokenPath(`/reservation-credit-request/${TOKEN}`)).toBe(true);
    expect(isSensitiveTokenPath('/reservation-credit-request/lookup')).toBe(false);
    expect(isSensitiveTokenPath('/stays/lux-cabin')).toBe(false);
  });
});
