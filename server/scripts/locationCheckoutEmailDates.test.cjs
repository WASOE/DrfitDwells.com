const test = require('node:test');
const assert = require('node:assert/strict');

process.env.TZ = 'UTC';
const emailService = require('../services/emailService');
const {
  sendLocationBookingConfirmationEmail,
  sendLocationBookingInternalNotification
} = require('../services/locationCheckout/locationCheckoutEmailService');

test('Valley confirmation and staff emails show Sofia stay dates on a UTC server', async (t) => {
  const send = t.mock.method(emailService, 'sendEmail', async () => ({ success: true }));
  const previousAdminEmail = process.env.ADMIN_EMAIL;
  process.env.ADMIN_EMAIL = 'staff@example.com';
  t.after(() => {
    if (previousAdminEmail === undefined) delete process.env.ADMIN_EMAIL;
    else process.env.ADMIN_EMAIL = previousAdminEmail;
  });

  const locationBooking = {
    checkIn: new Date('2027-02-18T22:00:00Z'),
    checkOut: new Date('2027-02-20T22:00:00Z'),
    adults: 9,
    totalPrice: 710,
    guestInfo: { firstName: 'Test', lastName: 'Guest', email: 'guest@example.com' }
  };
  await sendLocationBookingConfirmationEmail(locationBooking);
  await sendLocationBookingInternalNotification({ locationBooking, childCount: 4 });

  const [guest, staff] = send.mock.calls.map(({ arguments: [message] }) => message);
  const expected = /19 February 2027 – 21 February 2027/;
  assert.match(guest.html, expected);
  assert.match(guest.text, expected);
  assert.match(staff.html, expected);
});
