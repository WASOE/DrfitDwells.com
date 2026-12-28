'use strict';

/**
 * Valley winter booking choices (Release B): keep, change dates, stay credit.
 *
 * In-memory MongoDB replica set (credit approval needs transactions). Email and
 * OPS push are stubbed; nothing is sent. Dates are chosen inside the next
 * Valley winter window so the suite is stable in every season.
 *
 * Run: node --test scripts/valleyWinterChoices.test.cjs (from server/)
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const Cabin = require('../models/Cabin');
const CabinType = require('../models/CabinType');
const Booking = require('../models/Booking');
const BookingInstallment = require('../models/BookingInstallment');
const AvailabilityBlock = require('../models/AvailabilityBlock');
const GiftVoucher = require('../models/GiftVoucher');
const StayCredit = require('../models/StayCredit');
const ReservationCreditRequest = require('../models/ReservationCreditRequest');
const ReservationCreditAccessToken = require('../models/ReservationCreditAccessToken');
const MessageDispatch = require('../models/MessageDispatch');
const CancellationPolicy = require('../models/CancellationPolicy');
const { formatSofiaDateOnly } = require('../utils/dateTime');
const {
  seedDefaultCancellationPolicies,
  seedWinterPolicyV3,
  seedWinterConfig
} = require('./testHelpers/cancellationPolicyFixture.cjs');
const { hashToken } = require('../utils/secureToken');

const emailService = require('../services/emailService');
const opsPush = require('../services/ops/push/opsPushEventNotifications');
const winterChoices = require('../services/winterChoices/winterChoiceService');
const { issueAccessToken } = require('../services/creditRequests/reservationCreditAccessTokenService');
const { createRequest } = require('../services/creditRequests/reservationCreditRequestService');
const {
  approveReservationCreditRequest,
  minimumCreditAmountCentsForRequest
} = require('../services/creditRequests/reservationCreditApprovalService');
const { issueCancellationCompensationVoucher } = require('../services/giftVouchers/issueCancellationCompensationVoucherService');
const { transitionReservation } = require('../services/ops/domain/reservationWriteService');
const { composeArrivalGuestEmail, composeGroupArrivalGuestEmail } = require('../services/messaging/arrival/arrivalEmailComposer');
const preparation = require('../../shared/valley/winterPreparation.json');

const FLAGS = [
  'VALLEY_WINTER_CHOICES_ENABLED', 'RESERVATION_CREDIT_REQUESTS_ENABLED', 'RESERVATION_CREDIT_APPROVAL_ENABLED',
  'WINTER_OPERATIONS_ENABLED', 'ARRIVAL_EMAIL_V2'
];
const saved = {};
let mongo;
let app;
const sentEmails = [];
const pushes = [];
const ADMIN = { id: 'ops-jose', role: 'admin', email: 'ops@example.test' };

// ---------------------------------------------------------------- helpers

function sofiaMidday(dateOnly) {
  return new Date(`${dateOnly}T10:00:00Z`);
}

/** A check-in day 20+ days ahead that lies in the Valley winter window. */
function winterDay(offsetDays = 20) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  const month = d.getUTCMonth();
  if ([11, 0, 1].includes(month)) return d.toISOString().slice(0, 10);
  const year = month >= 2 ? d.getUTCFullYear() + 1 : d.getUTCFullYear();
  return `${year}-01-${String(10 + (offsetDays % 10)).padStart(2, '0')}`;
}

function addDays(dateOnly, n) {
  const d = new Date(`${dateOnly}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

async function valleyCabin(slug = 'stone-house') {
  return Cabin.create({
    name: slug === 'stone-house' ? 'Stone House' : slug,
    description: 'd',
    location: 'The Valley',
    capacity: 6,
    minGuests: 1,
    pricePerNight: 100,
    minNights: 1,
    imageUrl: 'https://example.com/v.jpg',
    propertyKind: 'valley',
    slug,
    arrivalGuideUrl: '/guides/the-valley',
    meetingPoint: { label: 'Chereshovo parking', googleMapsUrl: 'https://maps.google.com/?q=1' }
  });
}

async function cabinCabin() {
  return Cabin.create({
    name: 'The Cabin', description: 'd', location: 'Bachevo', capacity: 2, minGuests: 1, pricePerNight: 100,
    minNights: 1, imageUrl: 'https://example.com/c.jpg', propertyKind: 'cabin', slug: 'the-cabin',
    arrivalGuideUrl: '/guides/the-cabin'
  });
}

async function makeBooking(cabin, { checkIn = winterDay(), nights = 2, guestInfo = {}, ...overrides } = {}) {
  return Booking.create({
    cabinId: cabin._id,
    totalPrice: 200,
    guestInfo: { firstName: 'Ada', lastName: 'Guest', email: 'ada@example.test', phone: '+359811111111', ...guestInfo },
    checkIn: sofiaMidday(checkIn),
    checkOut: sofiaMidday(addDays(checkIn, nights)),
    adults: 2,
    children: 0,
    status: 'confirmed',
    stripePaidAmountCents: 20000,
    ...overrides
  });
}

async function tokenFor(booking, expiresAt = null) {
  const issued = await issueAccessToken({ booking, ...(expiresAt ? { expiresAt } : {}) });
  assert.equal(issued.ok, true);
  return issued.rawToken;
}

async function seedWinter(untilDay) {
  await CancellationPolicy.deleteMany({ version: 3 });
  await seedWinterPolicyV3({ status: 'active' });
  const window = { startsOn: formatSofiaDateOnly(new Date(Date.now() - 10 * 86400000)), endsOn: addDays(untilDay, 90) };
  await seedWinterConfig({ destinationKey: 'valley', overrides: { creditRequestsEnabled: true }, ...window });
  await seedWinterConfig({ destinationKey: 'cabin', overrides: { creditRequestsEnabled: true }, ...window });
}

// ---------------------------------------------------------------- setup

test.before(async () => {
  for (const k of FLAGS) saved[k] = process.env[k];
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri());
  await Promise.all([
    Cabin.syncIndexes(), CabinType.syncIndexes(), Booking.syncIndexes(), BookingInstallment.syncIndexes(),
    GiftVoucher.syncIndexes(), StayCredit.syncIndexes(), ReservationCreditRequest.syncIndexes(),
    ReservationCreditAccessToken.syncIndexes(), MessageDispatch.syncIndexes(), AvailabilityBlock.syncIndexes()
  ]);
  await seedDefaultCancellationPolicies();
  emailService.sendEmail = async (options) => {
    sentEmails.push(options);
    return { success: true, method: 'sent', messageId: `m${sentEmails.length}` };
  };
  opsPush.__setSendOpsPushSafelyForTesting(async (params) => { pushes.push(params); return { ok: true }; });
  app = express();
  app.use(express.json());
  app.use('/api/public', require('../routes/publicReservationCreditRequestRoutes'));
  app.use('/api/ops/reservations', (req, _res, next) => { req.user = ADMIN; next(); },
    require('../routes/ops/modules/reservationsRoutes'));
});

test.after(async () => {
  opsPush.__resetSendOpsPushSafelyForTesting();
  for (const k of FLAGS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await mongoose.disconnect();
  await mongo.stop();
});

test.beforeEach(async () => {
  process.env.VALLEY_WINTER_CHOICES_ENABLED = '1';
  process.env.RESERVATION_CREDIT_REQUESTS_ENABLED = '1';
  process.env.RESERVATION_CREDIT_APPROVAL_ENABLED = '1';
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  sentEmails.length = 0;
  pushes.length = 0;
  await Promise.all([
    Cabin.deleteMany({}), CabinType.deleteMany({}), Booking.deleteMany({}), BookingInstallment.deleteMany({}),
    AvailabilityBlock.deleteMany({}), GiftVoucher.deleteMany({}), StayCredit.deleteMany({}),
    ReservationCreditRequest.deleteMany({}), ReservationCreditAccessToken.deleteMany({}), MessageDispatch.deleteMany({}),
    require('../models/WinterOperationsConfig').deleteMany({})
  ]);
  await seedWinter(winterDay(40));
});

// ---------------------------------------------------------------- page state

test('guest page: three choices for a Valley winter stay; off by flag; not for Cabin or summer', async () => {
  const cabin = await valleyCabin();
  const booking = await makeBooking(cabin);
  const token = await tokenFor(booking);
  const res = await request(app).get(`/api/public/reservation-credit-request/${token}`);
  assert.equal(res.status, 200);
  const winter = res.body.data.winter;
  assert.equal(winter.stay.propertyName, 'Stone House');
  assert.equal(winter.stay.nights, 2);
  assert.deepEqual(
    [winter.choices.keep.available, winter.choices.changeDates.available, winter.choices.credit.available],
    [true, true, true]
  );
  assert.equal(winter.whatsappUrl, 'https://wa.me/359876342540');
  assert.equal(res.headers['cache-control'], 'no-store');

  process.env.VALLEY_WINTER_CHOICES_ENABLED = '0';
  assert.equal((await request(app).get(`/api/public/reservation-credit-request/${token}`)).body.data.winter, null);
  process.env.VALLEY_WINTER_CHOICES_ENABLED = '1';

  const other = await cabinCabin();
  const cabinToken = await tokenFor(await makeBooking(other, { guestInfo: { firstName: 'C', lastName: 'C', email: 'c@example.test' } }));
  assert.equal((await request(app).get(`/api/public/reservation-credit-request/${cabinToken}`)).body.data.winter, null);
  const summer = await makeBooking(cabin, { checkIn: `${Number(winterDay().slice(0, 4))}-07-10` });
  assert.equal(await winterChoices.getWinterChoiceState(summer), null);
});

test('keep and change dates do not depend on the credit settings; credit is hidden when not eligible', async () => {
  process.env.RESERVATION_CREDIT_REQUESTS_ENABLED = '0';
  process.env.RESERVATION_CREDIT_APPROVAL_ENABLED = '0';
  const booking = await makeBooking(await valleyCabin());
  const token = await tokenFor(booking);
  const res = await request(app).get(`/api/public/reservation-credit-request/${token}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.winter.choices.keep.available, true);
  assert.equal(res.body.data.winter.choices.changeDates.available, true);
  assert.equal(res.body.data.winter.choices.credit.available, false);
  assert.equal((await request(app).post(`/api/public/reservation-credit-request/${token}/keep`).send({ locale: 'en' })).status, 200);
  // The credit POST stays closed without the credit flag.
  assert.equal((await request(app).post(`/api/public/reservation-credit-request/${token}`).send({ flow: 'winter_choice' })).status, 404);
  // A non-winter booking keeps the old 404 when the credit flag is off.
  const cabinToken = await tokenFor(await makeBooking(await cabinCabin(), { guestInfo: { firstName: 'C', lastName: 'C', email: 'c@example.test' } }));
  assert.equal((await request(app).get(`/api/public/reservation-credit-request/${cabinToken}`)).status, 404);
});

test('expired link, another guest\'s link and a guessed token never reach the booking', async () => {
  const cabin = await valleyCabin();
  const ada = await makeBooking(cabin);
  const bob = await makeBooking(cabin, {
    checkIn: addDays(winterDay(), 10), guestInfo: { firstName: 'Bob', lastName: 'B', email: 'bob@example.test' }
  });
  const adaToken = await tokenFor(ada);
  // Expired: the link was valid until check-in only.
  const expired = await tokenFor(ada, new Date(Date.now() + 1000));
  await ReservationCreditAccessToken.updateOne({ tokenHash: hashToken(expired) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  const r1 = await request(app).post(`/api/public/reservation-credit-request/${expired}/keep`).send({ locale: 'en' });
  assert.equal(r1.status, 410);
  assert.equal(r1.body.reason, 'expired_token');
  // Ada's link only ever acts on Ada's booking.
  await request(app).post(`/api/public/reservation-credit-request/${adaToken}/keep`).send({ locale: 'en' });
  assert.ok((await Booking.findById(ada._id).lean()).winterAcknowledgement);
  assert.equal((await Booking.findById(bob._id).lean()).winterAcknowledgement, undefined);
  // Changing the booking email invalidates earlier links.
  await Booking.updateOne({ _id: ada._id }, { $set: { 'guestInfo.email': 'new@example.test' } });
  assert.equal((await request(app).get(`/api/public/reservation-credit-request/${adaToken}`)).status, 400);
  const guessed = crypto.randomBytes(32).toString('base64url');
  assert.equal((await request(app).post(`/api/public/reservation-credit-request/${guessed}/date-change`).send({ checkIn: winterDay() })).status, 400);
  // Winter links expire at check-in.
  const issued = await issueAccessToken({ booking: bob, expiresAt: require('../services/creditRequests/reservationCreditEligibilityService').scheduledCheckInInstant(bob) });
  const row = await ReservationCreditAccessToken.findById(issued.tokenId).lean();
  assert.equal(formatSofiaDateOnly(row.expiresAt), formatSofiaDateOnly(bob.checkIn));
});

// ---------------------------------------------------------------- 1. keep

test('keep records date, time, statement and text version once (double click safe), visible in OPS', async () => {
  const booking = await makeBooking(await valleyCabin());
  const token = await tokenFor(booking);
  const [a, b] = await Promise.all([
    request(app).post(`/api/public/reservation-credit-request/${token}/keep`).send({ locale: 'bg' }),
    request(app).post(`/api/public/reservation-credit-request/${token}/keep`).send({ locale: 'bg' })
  ]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal([a.body.data.duplicate, b.body.data.duplicate].filter(Boolean).length, 1);
  const kept = (await Booking.findById(booking._id).lean()).winterAcknowledgement;
  assert.equal(kept.statement, preparation.choices.bg.keepStatement);
  assert.equal(kept.textVersion, preparation.choices.version);
  assert.equal(kept.locale, 'bg');
  assert.ok(kept.acknowledgedAt instanceof Date);
  const ops = await request(app).get('/api/ops/reservations/winter-acknowledgements');
  assert.equal(ops.status, 200);
  assert.equal(ops.body.data.items.length, 1);
  assert.equal(ops.body.data.items[0].statement, preparation.choices.bg.keepStatement);
  const detail = await require('../services/ops/readModels/reservationDetailReadModel').getReservationDetailReadModel(String(booking._id));
  assert.equal(detail.winterAcknowledgement.textVersion, preparation.choices.version);
  assert.equal(sentEmails.length, 0);
});

// ---------------------------------------------------------------- 2. change dates

test('date options: same accommodation and nights, taken nights and external holds excluded', async () => {
  const cabin = await valleyCabin();
  const booking = await makeBooking(cabin, { nights: 2 });
  const month = winterDay().slice(0, 7);
  const blockedStart = addDays(`${month}-01`, 20);
  await makeBooking(cabin, { checkIn: blockedStart, nights: 1, guestInfo: { firstName: 'X', lastName: 'X', email: 'x@example.test' } });
  const holdStart = addDays(`${month}-01`, 24);
  await AvailabilityBlock.create({
    cabinId: cabin._id, blockType: 'external_hold', startDate: sofiaMidday(holdStart), endDate: sofiaMidday(addDays(holdStart, 1)),
    status: 'active', source: 'airbnb', reason: 'ical'
  }).catch(() => null);
  const token = await tokenFor(booking);
  const res = await request(app).get(`/api/public/reservation-credit-request/${token}/date-options`).query({ month });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.nights, 2);
  const days = res.body.data.available;
  assert.ok(days.length > 0);
  assert.ok(!days.includes(formatSofiaDateOnly(booking.checkIn)), 'current dates are not offered');
  // A 2-night stay starting the day before or on the taken night overlaps it.
  assert.ok(!days.includes(addDays(blockedStart, -1)) && !days.includes(blockedStart));
  if (await AvailabilityBlock.countDocuments({ blockType: 'external_hold' })) {
    assert.ok(!days.includes(holdStart), 'external holds are treated as unavailable');
  }
  assert.equal((await request(app).get(`/api/public/reservation-credit-request/${token}/date-options`).query({ month: '1999-01' })).status, 400);
});

test('date change: request, double click, OPS alert, accept moves the booking and emails once; arrival follows', async () => {
  const cabin = await valleyCabin();
  const booking = await makeBooking(cabin, { legalAcceptance: { locale: 'bg' } });
  const token = await tokenFor(booking);
  const target = addDays(formatSofiaDateOnly(booking.checkIn), 7);
  const [a, b] = await Promise.all([
    request(app).post(`/api/public/reservation-credit-request/${token}/date-change`).send({ checkIn: target }),
    request(app).post(`/api/public/reservation-credit-request/${token}/date-change`).send({ checkIn: target })
  ]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(await ReservationCreditRequest.countDocuments({}), 1);
  assert.equal(pushes.length, 1, 'one OPS alert per new request');
  assert.match(pushes[0].url, /^\/ops\/credit-requests\?requestId=[a-f0-9]{24}$/);
  assert.equal(pushes[0].dedupeKey, `reservation_request:${pushes[0].url.split('=')[1]}`);
  // A different change while one is open is refused; the booking is unchanged.
  const other = await request(app).post(`/api/public/reservation-credit-request/${token}/date-change`).send({ checkIn: addDays(target, 3) });
  assert.equal(other.body.code, 'OPEN_REQUEST_EXISTS');
  assert.equal(formatSofiaDateOnly((await Booking.findById(booking._id)).checkIn), formatSofiaDateOnly(booking.checkIn));

  const req = await ReservationCreditRequest.findOne({}).lean();
  const list = await request(app).get('/api/ops/reservations/credit-requests');
  assert.equal(list.body.data.items[0].requestType, 'date_change');
  assert.deepEqual(list.body.data.items[0].requestedDates, { checkIn: target, checkOut: addDays(target, 2) });
  const detail = await request(app).get(`/api/ops/reservations/credit-requests/${req._id}`);
  assert.equal(detail.body.data.dateChange.oldDates.checkIn, formatSofiaDateOnly(booking.checkIn));
  assert.equal(detail.body.data.dateChange.newDates.checkIn, target);
  assert.equal(detail.body.data.dateChange.availableNow, true);
  assert.ok('newDatesPriceCents' in detail.body.data.dateChange);

  // Arrival automation is told about the new dates (it reschedules T-3 itself).
  const scheduler = require('../services/messaging/arrival/arrivalAutomationScheduler');
  const original = scheduler.fireAndForgetSync;
  const synced = [];
  scheduler.fireAndForgetSync = (id, reason) => synced.push([String(id), reason]);
  try {
    const [x, y] = await Promise.all([
      request(app).post(`/api/ops/reservations/credit-requests/${req._id}/approve`),
      request(app).post(`/api/ops/reservations/credit-requests/${req._id}/approve`)
    ]);
    assert.ok([x.status, y.status].includes(200));
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    scheduler.fireAndForgetSync = original;
  }
  const moved = await Booking.findById(booking._id).lean();
  assert.equal(formatSofiaDateOnly(moved.checkIn), target);
  assert.equal(formatSofiaDateOnly(moved.checkOut), addDays(target, 2));
  assert.equal(moved.totalPrice, 200, 'no extra charge, no refund');
  assert.ok(synced.some(([id, reason]) => id === String(booking._id) && reason === 'notifyReservationDatesChanged'));
  const done = await ReservationCreditRequest.findById(req._id).lean();
  assert.equal(done.status, 'approved');
  assert.equal(done.decisionNotification.status, 'sent');
  assert.equal(sentEmails.length, 1, 'exactly one guest email');
  assert.equal(sentEmails[0].subject, 'Новите ви дати в The Valley са потвърдени');
  // A third click is idempotent.
  const again = await request(app).post(`/api/ops/reservations/credit-requests/${req._id}/approve`);
  assert.equal(again.status, 200);
  assert.equal(sentEmails.length, 1);
});

test('dates taken before accept: nothing changes, Jose is told, the request stays open', async () => {
  const cabin = await valleyCabin();
  const booking = await makeBooking(cabin);
  const target = addDays(formatSofiaDateOnly(booking.checkIn), 9);
  const created = await winterChoices.requestDateChange({ booking, checkIn: target });
  assert.equal(created.ok, true);
  await makeBooking(cabin, { checkIn: target, nights: 1, guestInfo: { firstName: 'Z', lastName: 'Z', email: 'z@example.test' } });
  const res = await request(app).post(`/api/ops/reservations/credit-requests/${created.request._id}/approve`);
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'DATES_UNAVAILABLE');
  assert.equal(formatSofiaDateOnly((await Booking.findById(booking._id)).checkIn), formatSofiaDateOnly(booking.checkIn));
  assert.equal((await ReservationCreditRequest.findById(created.request._id)).status, 'pending');
  assert.equal(sentEmails.length, 0);
  // Deny: booking unchanged, one EN email with WhatsApp; a second deny sends nothing.
  const deny = await request(app).post(`/api/ops/reservations/credit-requests/${created.request._id}/deny`);
  assert.equal(deny.status, 200);
  assert.equal((await request(app).post(`/api/ops/reservations/credit-requests/${created.request._id}/deny`)).status, 409);
  assert.equal(sentEmails.length, 1);
  assert.equal(sentEmails[0].subject, 'About your date change request');
  assert.match(sentEmails[0].text, /https:\/\/wa\.me\/359876342540/);
  assert.equal((await ReservationCreditRequest.findById(created.request._id)).status, 'denied');
});

test('open installments and whole-Valley bookings: Keep + WhatsApp only', async () => {
  const cabin = await valleyCabin();
  const split = await makeBooking(cabin);
  await BookingInstallment.collection.insertOne({
    bookingId: split._id, sequence: 2, status: 'scheduled', amountCents: 10000, dueAtDateOnly: addDays(formatSofiaDateOnly(new Date()), 5)
  });
  const s1 = await winterChoices.getWinterChoiceState(split);
  assert.equal(s1.choices.keep.available, true);
  assert.equal(s1.choices.changeDates.available, false);
  assert.equal(s1.choices.changeDates.blockedReason, 'OPEN_INSTALLMENTS');
  assert.equal(s1.choices.credit.available, false);
  assert.equal((await winterChoices.requestDateChange({ booking: split, checkIn: addDays(winterDay(), 5) })).code, 'DATE_CHANGE_UNAVAILABLE');

  const group = await makeBooking(cabin, {
    checkIn: addDays(winterDay(), 12), locationBookingId: new mongoose.Types.ObjectId(),
    guestInfo: { firstName: 'G', lastName: 'G', email: 'g@example.test' }
  });
  const s2 = await winterChoices.getWinterChoiceState(group);
  assert.equal(s2.stay.wholeValley, true);
  assert.equal(s2.choices.changeDates.blockedReason, 'WHOLE_VALLEY');
  assert.equal(s2.choices.credit.available, false);
  assert.equal((await winterChoices.keepBooking({ booking: group, locale: 'en' })).ok, true);
});

test('OPS list shows date changes even when credit approval is off', async () => {
  process.env.RESERVATION_CREDIT_APPROVAL_ENABLED = '0';
  const booking = await makeBooking(await valleyCabin());
  await winterChoices.requestDateChange({ booking, checkIn: addDays(formatSofiaDateOnly(booking.checkIn), 5) });
  const list = await request(app).get('/api/ops/reservations/credit-requests');
  assert.equal(list.status, 200);
  assert.equal(list.body.data.items.length, 1);
  process.env.VALLEY_WINTER_CHOICES_ENABLED = '0';
  assert.equal((await request(app).get('/api/ops/reservations/credit-requests')).status, 404);
});

// ---------------------------------------------------------------- 3. credit

test('winter Valley credit through this flow: under EUR 100 is issued (all three checks pass the explicit minimum)', async () => {
  const booking = await makeBooking(await valleyCabin(), { stripePaidAmountCents: 5000, totalPrice: 50 });
  const token = await tokenFor(booking);
  const res = await request(app).post(`/api/public/reservation-credit-request/${token}`).send({ flow: 'winter_choice' });
  assert.equal(res.status, 200);
  assert.equal(pushes.length, 1);
  const req = await ReservationCreditRequest.findOne({}).lean();
  assert.equal(req.origin, 'winter_choice');
  assert.equal(minimumCreditAmountCentsForRequest(req), 1);
  const approved = await request(app).post(`/api/ops/reservations/credit-requests/${req._id}/approve`);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const after = await Booking.findById(booking._id).lean();
  assert.equal(after.status, 'cancelled');
  assert.equal(after.cancellationSettlement.minimumCreditAmountCents, 1);
  const voucher = await GiftVoucher.findOne({ sourceReservationId: booking._id }).lean();
  assert.equal(voucher.amountOriginalCents, 5000);
});

test('every other credit keeps the EUR 100 minimum', async () => {
  // Same Valley winter booking, but requested through the normal credit page.
  const booking = await makeBooking(await valleyCabin(), { stripePaidAmountCents: 5000, totalPrice: 50 });
  const created = await createRequest({ booking });
  assert.equal(created.ok, true);
  assert.equal(minimumCreditAmountCentsForRequest(created.request), 10000);
  const result = await approveReservationCreditRequest({ requestId: created.request._id, ctx: { actorId: 'ops' } });
  assert.equal(result.code, 'NEW_CREDIT_BELOW_MINIMUM');
  assert.equal((await Booking.findById(booking._id).lean()).status, 'confirmed');
  // A forged origin on a Cabin request does not lower it either.
  assert.equal(minimumCreditAmountCentsForRequest({ origin: 'winter_choice', destinationKey: 'cabin', eligibilitySnapshot: { commercial: { policy: 'winter' } } }), 10000);
  // The settlement engine ignores a minimum from a normal (non-internal) cancel.
  const plain = await makeBooking(await cabinCabin(), { stripePaidAmountCents: 5000, guestInfo: { firstName: 'P', lastName: 'P', email: 'p@example.test' } });
  await assert.rejects(
    transitionReservation({
      bookingId: plain._id, kind: 'cancel', reason: 'test',
      settlement: { outcome: 'credits_issued', creditAmountCents: 5000, minimumCreditAmountCents: 1 },
      ctx: { user: ADMIN }
    }),
    /at least 10000/
  );
  // The issuer refuses below 100 by default and any minimum above 100.
  await assert.rejects(issueCancellationCompensationVoucher({ reservationId: plain._id, creditAmountCents: 5000, recipientEmail: 'p@example.test', actor: 'ops', reason: 'r' }), /at least 10000/);
  await assert.rejects(issueCancellationCompensationVoucher({ reservationId: plain._id, creditAmountCents: 5000, recipientEmail: 'p@example.test', actor: 'ops', reason: 'r', minimumCreditAmountCents: 20000 }), /invalid/);
});

test('winter credit choice is refused when the booking is not eligible (hidden choice)', async () => {
  const booking = await makeBooking(await valleyCabin(), { stripePaidAmountCents: 0, totalPrice: 0 });
  const token = await tokenFor(booking);
  const page = await request(app).get(`/api/public/reservation-credit-request/${token}`);
  assert.equal(page.body.data.winter.choices.credit.available, false);
  assert.equal((await request(app).post(`/api/public/reservation-credit-request/${token}`).send({ flow: 'winter_choice' })).status, 409);
  assert.equal(pushes.length, 0);
});

// ---------------------------------------------------------------- email

test('3-day winter email: one personal button (EN/BG), fallback to WhatsApp, token only stored hashed', async () => {
  const cabin = await valleyCabin();
  const en = await makeBooking(cabin);
  const bg = await makeBooking(cabin, { checkIn: addDays(winterDay(), 9), legalAcceptance: { locale: 'bg-BG' }, guestInfo: { firstName: 'Б', lastName: 'Б', email: 'bg@example.test' } });

  const mEn = await composeArrivalGuestEmail({ booking: en, purpose: 'arrival' });
  assert.equal(mEn.templateVersion, 3);
  assert.equal(mEn.winterChoiceLink, true);
  const enUrl = mEn.text.match(/Confirm or change my booking: (https:\/\/driftdwells\.com\/reservation-credit-request\/(\S+))/);
  assert.ok(enUrl, 'EN button in text');
  assert.doesNotMatch(mEn.text, /Would you prefer other dates\?/);
  assert.match(mEn.html, />Confirm or change my booking<\/a>/);
  const raw = decodeURIComponent(enUrl[2]);
  assert.equal(await ReservationCreditAccessToken.countDocuments({ tokenHash: raw }), 0, 'raw token never stored');
  assert.equal(await ReservationCreditAccessToken.countDocuments({ tokenHash: hashToken(raw) }), 1);
  // The link opens this booking's page.
  const page = await request(app).get(`/api/public/reservation-credit-request/${raw}`);
  assert.equal(page.body.data.winter.stay.checkIn, formatSofiaDateOnly(en.checkIn));

  const mBg = await composeArrivalGuestEmail({ booking: bg, purpose: 'arrival' });
  assert.match(mBg.text, /Потвърдете или променете резервацията: https:\/\/driftdwells\.com\/bg\/reservation-credit-request\//);
  assert.match(mBg.html, /<p lang="bg"[^>]*><a href="https:\/\/driftdwells\.com\/bg\/reservation-credit-request\//);

  // Fallback: link cannot be created (flag off, or failure) -> WhatsApp line, never a broken button.
  process.env.VALLEY_WINTER_CHOICES_ENABLED = '0';
  const off = await composeArrivalGuestEmail({ booking: en, purpose: 'arrival' });
  assert.equal(off.templateVersion, 2);
  assert.match(off.text, /Would you prefer other dates\? Message us on WhatsApp before you travel: https:\/\/wa\.me\/359876342540/);
  process.env.VALLEY_WINTER_CHOICES_ENABLED = '1';
  const original = ReservationCreditAccessToken.create;
  ReservationCreditAccessToken.create = async () => { throw new Error('db down'); };
  try {
    const failed = await composeArrivalGuestEmail({ booking: en, purpose: 'arrival' });
    assert.equal(failed.ok, true);
    assert.equal(failed.winterChoiceLink, false);
    assert.match(failed.text, /Message us on WhatsApp before you travel: https:\/\/wa\.me\/359876342540/);
  } finally {
    ReservationCreditAccessToken.create = original;
  }
});

test('no duplicate arrival email or extra links on a repeated send; dispatch records the button, not the link', async () => {
  process.env.ARRIVAL_EMAIL_V2 = '1';
  try {
    const { sendArrivalEmailV2 } = require('../services/messaging/arrival/arrivalEmailSendService');
    const booking = await makeBooking(await valleyCabin());
    const first = await sendArrivalEmailV2({ booking, kind: 'send' });
    assert.equal(first.ok, true, JSON.stringify(first));
    const tokensAfterFirst = await ReservationCreditAccessToken.countDocuments({ bookingId: booking._id });
    assert.equal((await sendArrivalEmailV2({ booking, kind: 'send' })).duplicate, true);
    assert.equal(sentEmails.length, 1);
    assert.equal(await ReservationCreditAccessToken.countDocuments({ bookingId: booking._id }), tokensAfterFirst);
    const dispatch = await MessageDispatch.findOne({ bookingId: booking._id }).lean();
    assert.equal(dispatch.details.winterChoiceLink, true);
    assert.doesNotMatch(JSON.stringify(dispatch), /reservation-credit-request/);
    assert.equal(sentEmails[0].omitBodyFromLogs, true);
  } finally {
    delete process.env.ARRIVAL_EMAIL_V2;
  }
});

test('whole-Valley parent email links the same guest\'s child booking; no match keeps WhatsApp', async () => {
  const cabin = await valleyCabin();
  const parentId = new mongoose.Types.ObjectId();
  const child = await makeBooking(cabin, { locationBookingId: parentId, guestInfo: { firstName: 'G', lastName: 'G', email: 'group@example.test' } });
  const parent = { _id: parentId, locationKey: 'valley', status: 'confirmed', adults: 6, children: 0, checkIn: child.checkIn, checkOut: child.checkOut, guestInfo: { firstName: 'G', email: 'Group@Example.test' } };
  const linked = await composeGroupArrivalGuestEmail({ locationBooking: parent });
  assert.equal(linked.winterChoiceLink, true);
  const unrelated = await composeGroupArrivalGuestEmail({ locationBooking: { ...parent, guestInfo: { firstName: 'G', email: 'other@example.test' } } });
  assert.equal(unrelated.winterChoiceLink, false);
  assert.match(unrelated.text, /wa\.me\/359876342540/);
});

test('winter Valley booking confirmation no longer promises hot showers; summer unchanged', async () => {
  const cabinType = await CabinType.create({
    name: 'A-Frame', slug: 'a-frame', propertyKind: 'valley', description: 'd', location: 'The Valley', capacity: 2,
    minGuests: 1, pricePerNight: 80, minNights: 1, imageUrl: 'https://example.com/a.jpg', arrivalGuideUrl: '/guides/the-valley'
  }).catch(async () => CabinType.collection.insertOne({ name: 'A-Frame', slug: 'a-frame', propertyKind: 'valley', arrivalGuideUrl: '/guides/the-valley' }).then((r) => ({ _id: r.insertedId })));
  const unitId = new mongoose.Types.ObjectId();
  await require('../models/Unit').collection.insertOne({ _id: unitId, cabinTypeId: cabinType._id, displayName: 'A-Frame 2', unitNumber: '2', status: 'active' });
  const base = { cabinTypeId: cabinType._id, unitId, cabinId: undefined };
  const winterBooking = await Booking.collection.insertOne({
    ...base, status: 'confirmed', totalPrice: 100, adults: 2, children: 0,
    guestInfo: { firstName: 'Ada', lastName: 'G', email: 'a@example.test' },
    checkIn: sofiaMidday(winterDay()), checkOut: sofiaMidday(addDays(winterDay(), 2))
  });
  const summerDay = `${Number(winterDay().slice(0, 4))}-07-10`;
  const summerBooking = await Booking.collection.insertOne({
    ...base, status: 'confirmed', totalPrice: 100, adults: 2, children: 0,
    guestInfo: { firstName: 'Ada', lastName: 'G', email: 'a@example.test' },
    checkIn: sofiaMidday(summerDay), checkOut: sofiaMidday(addDays(summerDay, 2))
  });
  const w = await composeArrivalGuestEmail({ booking: await Booking.findById(winterBooking.insertedId).lean(), purpose: 'confirmation' });
  assert.doesNotMatch(w.text, /hot shower/i);
  assert.match(w.text, /The kitchen is in the shared Stone House\./);
  const s = await composeArrivalGuestEmail({ booking: await Booking.findById(summerBooking.insertedId).lean(), purpose: 'confirmation' });
  assert.match(s.text, /Kitchen, toilets, and hot showers are in the shared Stone House\./);
  assert.equal(s.templateVersion, 1);
});

// ---------------------------------------------------------------- fix round

test('credit choice needs BOTH credit flags; the server refuses the winter credit otherwise', async () => {
  const booking = await makeBooking(await valleyCabin());
  const token = await tokenFor(booking);
  process.env.RESERVATION_CREDIT_APPROVAL_ENABLED = '0';
  const page = await request(app).get(`/api/public/reservation-credit-request/${token}`);
  assert.equal(page.body.data.winter.choices.credit.available, false);
  assert.equal(page.body.data.winter.choices.keep.available, true);
  const refused = await request(app).post(`/api/public/reservation-credit-request/${token}`).send({ flow: 'winter_choice' });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body.reasons, ['CREDIT_APPROVAL_DISABLED']);
  assert.equal(await ReservationCreditRequest.countDocuments({}), 0);
  process.env.RESERVATION_CREDIT_APPROVAL_ENABLED = '1';
  process.env.RESERVATION_CREDIT_REQUESTS_ENABLED = '0';
  assert.equal((await request(app).get(`/api/public/reservation-credit-request/${token}`)).body.data.winter.choices.credit.available, false);
  process.env.RESERVATION_CREDIT_REQUESTS_ENABLED = '1';
  assert.equal((await request(app).get(`/api/public/reservation-credit-request/${token}`)).body.data.winter.choices.credit.available, true);
});

test('OPS date change shows booking total and paid so far separately; unproven payment is null (Unknown)', async () => {
  const cabin = await valleyCabin();
  const paid = await makeBooking(cabin, { totalPrice: 300, stripePaidAmountCents: 9000 });
  const r1 = await winterChoices.requestDateChange({ booking: paid, checkIn: addDays(formatSofiaDateOnly(paid.checkIn), 6) });
  const d1 = (await request(app).get(`/api/ops/reservations/credit-requests/${r1.request._id}`)).body.data.dateChange;
  assert.equal(d1.bookingTotalCents, 30000);
  assert.equal(d1.paidSoFarCents, 9000);
  assert.equal('paidTotalCents' in d1, false);

  const unknown = await makeBooking(cabin, {
    checkIn: addDays(winterDay(), 12), totalPrice: 300, stripePaidAmountCents: null,
    guestInfo: { firstName: 'U', lastName: 'U', email: 'u@example.test' }
  });
  const r2 = await winterChoices.requestDateChange({ booking: unknown, checkIn: addDays(formatSofiaDateOnly(unknown.checkIn), 6) });
  const d2 = (await request(app).get(`/api/ops/reservations/credit-requests/${r2.request._id}`)).body.data.dateChange;
  assert.equal(d2.bookingTotalCents, 30000);
  assert.equal(d2.paidSoFarCents, null);
});

test('kept list shows only pending or confirmed bookings; cancelled ones disappear', async () => {
  const cabin = await valleyCabin();
  const a = await makeBooking(cabin);
  const b = await makeBooking(cabin, { checkIn: addDays(winterDay(), 10), status: 'pending', guestInfo: { email: 'b@example.test' } });
  const c = await makeBooking(cabin, { checkIn: addDays(winterDay(), 20), guestInfo: { email: 'c@example.test' } });
  for (const booking of [a, b, c]) assert.equal((await winterChoices.keepBooking({ booking, locale: 'en' })).ok, true);
  await Booking.updateOne({ _id: c._id }, { $set: { status: 'cancelled' } });
  const ids = (await request(app).get('/api/ops/reservations/winter-acknowledgements')).body.data.items.map((r) => r.bookingId);
  assert.deepEqual(ids.sort(), [String(a._id), String(b._id)].sort());
});

// ---------------------------------------------------------------- design round

test('page data for the approved design: first name, email, stay type; OPS list names, stay, nights and credit amount', async () => {
  const stone = await makeBooking(await valleyCabin());
  const token = await tokenFor(stone);
  const page = (await request(app).get(`/api/public/reservation-credit-request/${token}`)).body.data.winter;
  assert.deepEqual(page.guest, { firstName: 'Ada', email: 'ada@example.test' });
  assert.equal(page.stay.family, 'stone_house');
  assert.equal(page.textVersion, 2);

  await winterChoices.requestDateChange({ booking: stone, checkIn: addDays(formatSofiaDateOnly(stone.checkIn), 5) });
  const luxBooking = await makeBooking(await valleyCabin('lux-cabin'), {
    checkIn: addDays(winterDay(), 14), nights: 3, guestInfo: { firstName: 'Boris', email: 'boris@example.test' }
  });
  assert.equal((await createRequest({ booking: luxBooking, origin: 'winter_choice' })).ok, true);
  const items = (await request(app).get('/api/ops/reservations/credit-requests')).body.data.items;
  const dateItem = items.find((i) => i.requestType === 'date_change');
  const creditItem = items.find((i) => i.requestType === 'credit');
  assert.equal(dateItem.guestFirstName, 'Ada');
  assert.equal(dateItem.propertyName, 'Stone House');
  assert.equal(dateItem.nights, 2);
  assert.equal(creditItem.guestFirstName, 'Boris');
  assert.equal(creditItem.nights, 3);
  assert.equal(creditItem.creditCents, 20000);
  const detail = (await request(app).get(`/api/ops/reservations/credit-requests/${creditItem.id}`)).body.data;
  assert.equal(detail.booking.guestFirstName, 'Boris');
  assert.deepEqual(detail.booking.stay, { checkIn: formatSofiaDateOnly(luxBooking.checkIn), checkOut: formatSofiaDateOnly(luxBooking.checkOut) });
});
