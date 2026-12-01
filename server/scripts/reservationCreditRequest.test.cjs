'use strict';

/**
 * Batch 2 — Shared reservation credit request infrastructure.
 *
 * Covers persistence, secure access, public request/withdrawal APIs, centralized
 * eligibility (technical/commercial/operational/financial), lifecycle primitives
 * (atomic claim, withdrawal/denial only before processing), OTA exclusion,
 * feature-flag gating, lookup non-enumeration, and both destinations /
 * multi-inventory / legacy bookings.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Cabin = require('../models/Cabin');
const CabinType = require('../models/CabinType');
const Booking = require('../models/Booking');
const BookingInstallment = require('../models/BookingInstallment');
const StayCredit = require('../models/StayCredit');
const ReservationCreditRequest = require('../models/ReservationCreditRequest');
const ReservationCreditAccessToken = require('../models/ReservationCreditAccessToken');
const CancellationPolicy = require('../models/CancellationPolicy');
const publicRoutes = require('../routes/publicReservationCreditRequestRoutes');
const {
  issueAccessToken,
  resolveAccessToken
} = require('../services/creditRequests/reservationCreditAccessTokenService');
const {
  createRequest,
  withdrawRequest,
  claimForProcessing,
  denyPending,
  finalizeProcessing,
  listStaleProcessing,
  findOpenRequest,
  getStateForBooking
} = require('../services/creditRequests/reservationCreditRequestService');
const {
  evaluateEligibility
} = require('../services/creditRequests/reservationCreditEligibilityService');
const emailService = require('../services/emailService');
const { formatSofiaDateOnly } = require('../utils/dateTime');
const {
  seedDefaultCancellationPolicies,
  seedWinterPolicyV3,
  seedWinterConfig
} = require('./testHelpers/cancellationPolicyFixture.cjs');

let mongo;
let app;
const saved = {};

function daysFromNow(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d;
}

function winterWindow() {
  return {
    startsOn: formatSofiaDateOnly(daysFromNow(-10)),
    endsOn: formatSofiaDateOnly(daysFromNow(120))
  };
}

async function seedWinter({ creditRequestsEnabled = true } = {}) {
  const window = winterWindow();
  await seedWinterPolicyV3({ status: 'active' });
  await seedWinterConfig({
    destinationKey: 'cabin',
    overrides: { creditRequestsEnabled },
    ...window
  });
  await seedWinterConfig({
    destinationKey: 'valley',
    overrides: { creditRequestsEnabled },
    ...window
  });
}

async function createCabin(slug, propertyKind) {
  return Cabin.create({
    name: `${slug} credit`,
    slug,
    description: 'credit test',
    capacity: 4,
    minGuests: 1,
    pricePerNight: 200,
    minNights: 1,
    imageUrl: '/uploads/cabins/credit.jpg',
    location: 'Bansko',
    propertyKind,
    isActive: true,
    transportOptions: []
  });
}

async function createAframeType() {
  return CabinType.create({
    name: 'A-Frame credit',
    slug: 'a-frame',
    description: 'credit',
    capacity: 4,
    minGuests: 1,
    pricePerNight: 150,
    minNights: 1,
    imageUrl: '/uploads/cabins/aframe.jpg',
    location: 'Bansko',
    propertyKind: 'valley',
    isActive: true
  });
}

async function makeBooking(overrides = {}) {
  const booking = await Booking.create({
    totalPrice: 200,
    guestInfo: { firstName: 'Ada', lastName: 'Guest', email: 'ada@example.test', phone: '+359811111111' },
    checkIn: daysFromNow(30),
    checkOut: daysFromNow(33),
    adults: 2,
    children: 0,
    status: 'confirmed',
    stripePaidAmountCents: 20000,
    ...overrides
  });
  return booking;
}

async function bookingForEntity(entity, entityKind = 'cabin', overrides = {}) {
  const base = entityKind === 'cabinType'
    ? { cabinTypeId: entity._id }
    : { cabinId: entity._id };
  return makeBooking({ ...base, ...overrides });
}

test.before(async () => {
  saved.CR = process.env.RESERVATION_CREDIT_REQUESTS_ENABLED;
  saved.WINTER = process.env.WINTER_OPERATIONS_ENABLED;
  process.env.RESERVATION_CREDIT_REQUESTS_ENABLED = '1';
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await Promise.all([
    Cabin.syncIndexes(),
    CabinType.syncIndexes(),
    Booking.syncIndexes(),
    BookingInstallment.syncIndexes(),
    StayCredit.syncIndexes(),
    ReservationCreditRequest.syncIndexes(),
    ReservationCreditAccessToken.syncIndexes()
  ]);
  await seedDefaultCancellationPolicies();
  app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/public', publicRoutes);
});

test.after(async () => {
  for (const [k, v] of [
    ['RESERVATION_CREDIT_REQUESTS_ENABLED', saved.CR],
    ['WINTER_OPERATIONS_ENABLED', saved.WINTER]
  ]) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await mongoose.disconnect();
  await mongo.stop();
});

test.beforeEach(async () => {
  process.env.RESERVATION_CREDIT_REQUESTS_ENABLED = '1';
  process.env.WINTER_OPERATIONS_ENABLED = '1';
  await Promise.all([
    Cabin.deleteMany({}),
    CabinType.deleteMany({}),
    Booking.deleteMany({}),
    BookingInstallment.deleteMany({}),
    StayCredit.deleteMany({}),
    ReservationCreditRequest.deleteMany({}),
    ReservationCreditAccessToken.deleteMany({}),
    require('../models/WinterOperationsConfig').deleteMany({}),
    CancellationPolicy.deleteMany({ version: 3 })
  ]);
  await seedWinter();
});

test('secure link opens state; creating a request leaves reservation and obligations unchanged', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin);
  const issued = await issueAccessToken({ booking });

  const stateRes = await request(app).get(`/api/public/reservation-credit-request/${issued.rawToken}`);
  assert.equal(stateRes.status, 200, JSON.stringify(stateRes.body));
  assert.equal(stateRes.body.data.eligibility.eligible, true);
  assert.equal(stateRes.body.data.ctaEnabled, true);
  assert.equal(stateRes.body.data.request.status, 'none');
  assert.ok(stateRes.body.data.booking.reference);

  const createRes = await request(app)
    .post(`/api/public/reservation-credit-request/${issued.rawToken}`)
    .send({ reasonNote: 'planned change' });
  assert.equal(createRes.status, 200, JSON.stringify(createRes.body));
  assert.equal(createRes.body.data.status, 'pending');

  const reloaded = await Booking.findById(booking._id).lean();
  assert.equal(reloaded.status, 'confirmed');
  assert.equal(reloaded.stripePaidAmountCents, 20000);
  assert.equal(reloaded.cancellationSettlement, undefined);
});

test('duplicate and concurrent requests yield exactly one open request', async () => {
  const cabin = await createCabin('stone-house', 'valley');
  const booking = await bookingForEntity(cabin);

  const results = await Promise.allSettled([
    createRequest({ booking }),
    createRequest({ booking }),
    createRequest({ booking })
  ]);
  const fulfilled = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  assert.ok(fulfilled.every((r) => r.ok === true));
  const count = await ReservationCreditRequest.countDocuments({ bookingId: booking._id });
  assert.equal(count, 1);
  const open = await findOpenRequest(booking._id);
  assert.equal(open.status, 'pending');
});

test('withdrawal is atomic and only allowed while pending', async () => {
  const cabin = await createCabin('lux-cabin', 'valley');
  const booking = await bookingForEntity(cabin);
  const created = await createRequest({ booking });
  const requestId = created.request._id;

  const results = await Promise.allSettled([
    withdrawRequest({ requestId, bookingId: booking._id }),
    withdrawRequest({ requestId, bookingId: booking._id })
  ]);
  const ok = results.filter((r) => r.status === 'fulfilled' && r.value.ok).length;
  assert.equal(ok, 1);
  const after = await ReservationCreditRequest.findById(requestId).lean();
  assert.equal(after.status, 'withdrawn');
  assert.equal(after.openSlot, null);
});

test('denial is only allowed before processing; claim is atomic and durable', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin);
  const created = await createRequest({ booking });
  const requestId = created.request._id;

  const claim1 = await claimForProcessing({ requestId, owner: 'ops-a' });
  assert.equal(claim1.ok, true);
  assert.equal(claim1.executionId, `reservation-credit:execute:${requestId}`);
  const claim2 = await claimForProcessing({ requestId, owner: 'ops-b' });
  assert.equal(claim2.ok, false);
  assert.equal(claim2.code, 'CLAIM_CONFLICT');

  // Denial and withdrawal must now be refused (processing began).
  const deny = await denyPending({ requestId, decidedByActorId: 'ops-a' });
  assert.equal(deny.ok, false);
  const withdraw = await withdrawRequest({ requestId, bookingId: booking._id });
  assert.equal(withdraw.ok, false);
  assert.equal(withdraw.code, 'WITHDRAWAL_NOT_ALLOWED');

  const finalized = await finalizeProcessing({ requestId, outcome: 'approved', decidedByActorId: 'ops-a' });
  assert.equal(finalized.ok, true);
  assert.equal(finalized.request.status, 'approved');
  assert.equal(finalized.request.openSlot, null);
});

test('stale processing requests are discoverable for recovery', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin);
  const created = await createRequest({ booking });
  const requestId = created.request._id;
  await claimForProcessing({ requestId, owner: 'ops', now: new Date(Date.now() - 3600 * 1000), leaseMs: 1000 });
  const stale = await listStaleProcessing({ now: new Date() });
  assert.equal(stale.length, 1);
  assert.equal(String(stale[0]._id), String(requestId));
});

test('expired and tampered tokens are rejected; changed guest email invalidates token', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin);
  const issued = await issueAccessToken({ booking, ttlDays: 1 });

  const expired = await resolveAccessToken(issued.rawToken, { now: new Date(Date.now() + 2 * 86400000) });
  assert.equal(expired.ok, false);
  assert.equal(expired.reason, 'expired_token');

  const tampered = await resolveAccessToken('A'.repeat(43));
  assert.equal(tampered.ok, false);

  await Booking.updateOne({ _id: booking._id }, { $set: { 'guestInfo.email': 'changed@example.test' } });
  const changed = await resolveAccessToken(issued.rawToken);
  assert.equal(changed.ok, false);
  assert.equal(changed.reason, 'invalid_token');
});

test('changed reservation dates outside the winter window become ineligible', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin);
  let elig = await evaluateEligibility({ booking });
  assert.equal(elig.eligible, true);

  const moved = await Booking.findByIdAndUpdate(
    booking._id,
    { $set: { checkIn: daysFromNow(300), checkOut: daysFromNow(303) } },
    { new: true }
  );
  elig = await evaluateEligibility({ booking: moved });
  assert.equal(elig.eligible, false);
  assert.ok(elig.blockingReasons.includes('STAY_NOT_IN_WINTER_WINDOW'));

  const created = await createRequest({ booking: moved });
  assert.equal(created.ok, false);
  assert.equal(created.code, 'NOT_ELIGIBLE');
});

test('legacy bookings (frozen v2 policy) are eligible without historical winter acceptance', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin, 'cabin', {
    resourceFinalizationSnapshot: {
      cancellationPolicy: { code: 'normal-stay-standard', version: 2, status: 'active' }
    },
    legalAcceptance: { cancellationPolicyCode: 'normal-stay-standard', cancellationPolicyVersion: 2 }
  });
  const elig = await evaluateEligibility({ booking });
  assert.equal(elig.eligible, true);
  assert.equal(elig.commercial.policy, 'winter');
});

test('both destinations and multi-inventory bookings are eligible', async () => {
  const valleyCabin = await createCabin('lux-cabin', 'valley');
  const cabinEntity = await createCabin('the-cabin', 'cabin');
  const aframe = await createAframeType();

  const valleyBooking = await bookingForEntity(valleyCabin);
  const cabinBooking = await bookingForEntity(cabinEntity);
  const aframeBooking = await bookingForEntity(aframe, 'cabinType');

  for (const b of [valleyBooking, cabinBooking, aframeBooking]) {
    const elig = await evaluateEligibility({ booking: b });
    assert.equal(elig.eligible, true, JSON.stringify(elig.blockingReasons));
  }
});

test('OTA bookings are excluded from automatic settlement', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin, 'cabin', {
    provenance: { source: 'airbnb_ical', channel: 'airbnb_ical' }
  });
  const elig = await evaluateEligibility({ booking });
  assert.equal(elig.eligible, false);
  assert.ok(elig.blockingReasons.includes('OTA_AUTOMATIC_SETTLEMENT_UNSUPPORTED'));
});

test('financial eligibility uses settled value and accounts for refunds and prior credits', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');

  // Refund reduces eligible value.
  const refunded = await bookingForEntity(cabin, 'cabin', {
    stripePaidAmountCents: 20000,
    cancellationSettlement: { cashRefundAmountCents: 5000 }
  });
  const e1 = await evaluateEligibility({ booking: refunded });
  assert.equal(e1.financial.eligibleCents, 15000);

  // Previously issued stay credit prevents duplication.
  const converted = await bookingForEntity(cabin, 'cabin', { stripePaidAmountCents: 20000 });
  await StayCredit.create({
    code: 'SC-TESTCREDIT01',
    originBookingId: converted._id,
    originInstallmentId: new mongoose.Types.ObjectId(),
    originInstallmentSequence: 1,
    guestEmail: 'ada@example.test',
    issuedCents: 20000,
    remainingCents: 20000,
    status: 'active',
    issuanceIdempotencyKey: 'stay-credit:issue:test:1',
    cashConvertible: false
  });
  const e2 = await evaluateEligibility({ booking: converted });
  assert.equal(e2.financial.eligibleCents, 0);
  assert.equal(e2.financial.previouslyIssuedCreditCents, 20000);

  // Split booking: paid installments count; outstanding obligations do not.
  const split = await bookingForEntity(cabin, 'cabin', { stripePaidAmountCents: 0 });
  await BookingInstallment.create({
    bookingId: split._id, sequence: 1, amountCents: 8000, currency: 'EUR',
    amountType: 'fixed_cents', dueRule: 'checkout', dueOffsetDays: 0, dueAtDateOnly: formatSofiaDateOnly(new Date()),
    cancellationTreatment: 'stay_credit', status: 'paid'
  });
  await BookingInstallment.create({
    bookingId: split._id, sequence: 2, amountCents: 12000, currency: 'EUR',
    amountType: 'remainder', dueRule: 'days_before_arrival', dueOffsetDays: 30, dueAtDateOnly: formatSofiaDateOnly(daysFromNow(30)),
    cancellationTreatment: 'standard_policy', status: 'scheduled'
  });
  const e3 = await evaluateEligibility({ booking: split });
  assert.equal(e3.financial.settledCents, 8000);
  assert.equal(e3.financial.outstandingCents, 12000);
  assert.equal(e3.financial.eligibleCents, 8000);
});

test('lookup returns a generic response and emails a link only for an exact match', async () => {
  const calls = [];
  const original = emailService.sendEmail;
  emailService.sendEmail = async (payload) => {
    calls.push(payload);
    return { queued: true };
  };
  try {
    const cabin = await createCabin('the-cabin', 'cabin');
    const booking = await bookingForEntity(cabin, 'cabin', {
      guestInfo: { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.test', phone: '+359811111111' }
    });
    const { buildBookingRef } = require('../services/bookings/bookingConfirmationReadModel');
    const ref = buildBookingRef(booking._id, formatSofiaDateOnly(booking.checkIn));

    const okRes = await request(app).post('/api/public/reservation-credit-request/lookup').send({
      reservationReference: ref,
      fullName: 'Ada Lovelace',
      bookingEmail: 'ada@example.test',
      arrivalDate: formatSofiaDateOnly(booking.checkIn)
    });
    assert.equal(okRes.status, 200);
    assert.ok(okRes.body.success);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].to, 'ada@example.test');

    // Mismatched name → still generic, but no email sent (no enumeration).
    const missRes = await request(app).post('/api/public/reservation-credit-request/lookup').send({
      reservationReference: ref,
      fullName: 'Wrong Name',
      bookingEmail: 'ada@example.test',
      arrivalDate: formatSofiaDateOnly(booking.checkIn)
    });
    assert.equal(missRes.status, 200);
    assert.ok(missRes.body.success);
    assert.equal(calls.length, 1);
  } finally {
    emailService.sendEmail = original;
  }
});

test('disabled feature flag gates the public API and create', async () => {
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin);
  const issued = await issueAccessToken({ booking });

  process.env.RESERVATION_CREDIT_REQUESTS_ENABLED = '0';
  const res = await request(app).get(`/api/public/reservation-credit-request/${issued.rawToken}`);
  assert.equal(res.status, 404);
  const created = await createRequest({ booking });
  assert.equal(created.ok, false);
  assert.equal(created.code, 'CREDIT_REQUESTS_DISABLED');
  process.env.RESERVATION_CREDIT_REQUESTS_ENABLED = '1';
});

test('operational config gate: creditRequestsEnabled=false blocks eligibility', async () => {
  await require('../models/WinterOperationsConfig').deleteMany({});
  const window = winterWindow();
  await seedWinterConfig({ destinationKey: 'cabin', overrides: { creditRequestsEnabled: false }, ...window });
  await seedWinterConfig({ destinationKey: 'valley', overrides: { creditRequestsEnabled: false }, ...window });
  const cabin = await createCabin('the-cabin', 'cabin');
  const booking = await bookingForEntity(cabin);
  const elig = await evaluateEligibility({ booking });
  assert.equal(elig.eligible, false);
  assert.ok(elig.blockingReasons.includes('CREDIT_REQUESTS_NOT_ENABLED_FOR_DESTINATION'));
});
