'use strict';

/**
 * PR #93 — whole-location confirmation email dates in Europe/Sofia.
 *
 * Uses the real email service module but replaces sendEmail with a capture
 * function. No SMTP, no network, no production access.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const emailService = require('../services/emailService');
const {
  sendLocationBookingConfirmationEmail
} = require('../services/locationCheckout/locationCheckoutEmailService');

function booking({ checkIn, checkOut }) {
  return {
    _id: '000000000000000000000001',
    guestInfo: {
      firstName: 'Group',
      lastName: 'Guest',
      email: 'group@example.com',
      phone: '+359000000000'
    },
    checkIn,
    checkOut,
    adults: 6,
    children: 0,
    totalPrice: 710
  };
}

async function captureSend(locationBooking) {
  const original = emailService.sendEmail;
  const calls = [];
  emailService.sendEmail = async (args) => {
    calls.push(args);
    return { success: true };
  };
  try {
    const result = await sendLocationBookingConfirmationEmail(locationBooking);
    return { result, calls };
  } finally {
    emailService.sendEmail = original;
  }
}

test('winter whole-Valley confirmation uses Sofia dates', async () => {
  const { result, calls } = await captureSend(
    booking({
      checkIn: '2026-12-17T22:00:00Z',
      checkOut: '2026-12-19T22:00:00Z'
    })
  );
  assert.equal(result.success, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /18 December 2026/);
  assert.match(calls[0].text, /20 December 2026/);
  assert.match(calls[0].html, /18 December 2026/);
  assert.match(calls[0].html, /20 December 2026/);
});

test('spring DST boundary uses the EEST offset', async () => {
  const { calls } = await captureSend(
    booking({
      checkIn: '2026-03-28T22:00:00Z',
      checkOut: '2026-03-30T21:00:00Z'
    })
  );
  assert.match(calls[0].text, /29 March 2026/);
  assert.match(calls[0].text, /31 March 2026/);
});

test('autumn DST boundary uses the EET offset', async () => {
  const { calls } = await captureSend(
    booking({
      checkIn: '2026-10-24T21:00:00Z',
      checkOut: '2026-10-25T22:00:00Z'
    })
  );
  assert.match(calls[0].text, /25 October 2026/);
  assert.match(calls[0].text, /26 October 2026/);
});

test('summer whole-Valley confirmation uses Sofia dates', async () => {
  const { calls } = await captureSend(
    booking({
      checkIn: '2027-07-01T21:00:00Z',
      checkOut: '2027-07-03T21:00:00Z'
    })
  );
  assert.match(calls[0].text, /2 July 2027/);
  assert.match(calls[0].text, /4 July 2027/);
});
