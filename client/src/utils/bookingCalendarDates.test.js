import { describe, expect, it } from 'vitest';
import { getBookingCalendarDates } from './bookingCalendarDates';

describe('Sofia booking calendar dates', () => {
  it('exports the incident dates at property-local arrival and departure times', () => {
    const { checkIn, checkOut } = getBookingCalendarDates({
      checkIn: '2027-02-18T22:00:00Z',
      checkOut: '2027-02-20T22:00:00Z'
    });
    expect(checkIn.toISOString()).toBe('2027-02-19T13:00:00.000Z');
    expect(checkOut.toISOString()).toBe('2027-02-21T09:00:00.000Z');
  });

  it('prefers the authoritative calendar dates and applies each day’s offset', () => {
    const { checkIn, checkOut } = getBookingCalendarDates({
      checkIn: '2027-03-25T22:00:00Z',
      checkInDateOnly: '2027-03-27',
      checkOutDateOnly: '2027-03-28'
    });
    expect(checkIn.toISOString()).toBe('2027-03-27T13:00:00.000Z');
    expect(checkOut.toISOString()).toBe('2027-03-28T08:00:00.000Z');
  });

  it('uses the summer offset (EEST) for July stays', () => {
    const { checkIn, checkOut } = getBookingCalendarDates({
      checkIn: '2027-07-01T21:00:00Z',
      checkOut: '2027-07-03T21:00:00Z'
    });
    expect(checkIn.toISOString()).toBe('2027-07-02T12:00:00.000Z');
    expect(checkOut.toISOString()).toBe('2027-07-04T08:00:00.000Z');
  });

  it('uses the EEST offset after the spring DST transition', () => {
    const { checkIn, checkOut } = getBookingCalendarDates({
      checkIn: '2026-03-28T22:00:00Z',
      checkInDateOnly: '2026-03-29',
      checkOutDateOnly: '2026-03-31'
    });
    expect(checkIn.toISOString()).toBe('2026-03-29T12:00:00.000Z');
    expect(checkOut.toISOString()).toBe('2026-03-31T08:00:00.000Z');
  });

  it('uses the EET offset on the autumn DST transition day', () => {
    const { checkIn, checkOut } = getBookingCalendarDates({
      checkIn: '2026-10-24T21:00:00Z',
      checkInDateOnly: '2026-10-25',
      checkOutDateOnly: '2026-10-26'
    });
    expect(checkIn.toISOString()).toBe('2026-10-25T13:00:00.000Z');
    expect(checkOut.toISOString()).toBe('2026-10-26T09:00:00.000Z');
  });

  it('returns null for an invalid or backwards stay', () => {
    expect(getBookingCalendarDates({})).toBeNull();
    expect(
      getBookingCalendarDates({
        checkInDateOnly: '2027-02-20',
        checkOutDateOnly: '2027-02-19'
      })
    ).toBeNull();
  });
});
