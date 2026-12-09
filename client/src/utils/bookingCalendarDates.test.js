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
});
