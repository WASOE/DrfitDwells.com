'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Attempt = require('../models/CheckoutResourceAttempt');
const Booking = require('../models/Booking');
const Session = require('../models/CheckoutSession');
const Hold = require('../models/AccommodationCheckoutLease');
const Unit = require('../models/Unit');
const Cabin = require('../models/Cabin');
const CabinType = require('../models/CabinType');
const UnitNight = require('../models/UnitNightClaim');
const CabinNight = require('../models/CabinNightClaim');
const Voucher = require('../models/GiftVoucher');
const Redemption = require('../models/GiftVoucherRedemption');
const FacilityReservation = require('../models/FacilityReservation');
const {
  LEGAL_ACCEPTANCE_TERMS_VERSION,
  LEGAL_ACCEPTANCE_ACTIVITY_RISK_VERSION,
  LEGAL_ACCEPTANCE_CHECKBOX_1_TEXT,
  LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT
} = require('../config/legalAcceptance');
const { ensureCanonicalPaymentIntent } = require('../services/checkout/checkoutCanonicalPaymentIntentService');
const { finalizePaidCheckout } = require('../services/checkout/finalizePaidCheckout');
const { buildStayFingerprint } = require('../services/checkout/checkoutSessionFingerprints');
const { createCheckoutSession, normalizeCheckoutSessionInput } = require('../services/checkout/checkoutSessionService');
const { ensureCheckoutResourceAttemptIndexesForTests } = require('../services/checkout/checkoutResourceAttemptFenceService');
const { ensureResourceLeaseIndexesForTests } = require('../services/checkout/checkoutResourceLeaseService');
const { reconcileDueResourceLeases } = require('../services/checkout/checkoutResourceLeaseReconciliationService');
const {
  ensureLeaseIndexesForTests, expireAccommodationCheckoutHolds
} = require('../services/checkout/accommodationCheckoutHoldService');
const unitClaims = require('../services/inventory/unitNightClaimService');
const cabinClaims = require('../services/inventory/cabinNightClaimService');
const {
  ensureVoucherLedgerIndexesForTests, expireVoucherRedemptionsV1
} = require('../services/giftVouchers/giftVoucherLedgerService');
const {
  ensureFacilityReservationUniqueIndexForTests, expireFacilityHolds
} = require('../services/facilityBookingService');
const { previewVoucherApplication } = require('../services/bookings/bookingVoucherRedemptionService');
const { createManualReservation } = require('../services/ops/domain/reservationWriteService');
const {
  handleCreatePaymentIntentV2, mapCheckoutSessionErrorToHttp
} = require('../routes/checkoutSessionRouteAdapter');

const checkIn = '2099-12-10';
const checkOut = '2099-12-12';
const index = Attempt.COMMERCIAL_STAY_LIVE_INDEX_SPEC;
let mongod;
let cabin;
let cabinType;
let unit;
let now;
const clock = () => new Date(now);

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Promise.all([
    ensureCheckoutResourceAttemptIndexesForTests(),
    ensureResourceLeaseIndexesForTests(),
    ensureLeaseIndexesForTests(),
    ensureVoucherLedgerIndexesForTests(),
    ensureFacilityReservationUniqueIndexForTests(),
    unitClaims.ensureAuthoritativeUniqueIndexForTests(),
    unitClaims.ensureCheckoutLookupIndexesForTests(),
    cabinClaims.ensureAuthoritativeUniqueIndexForTests(),
    cabinClaims.ensureCheckoutLookupIndexesForTests()
  ]);
  // The old head's helper only creates the checkoutId fence index.
  await Attempt.collection.createIndex(index.keys, index.options);
  cabinType = await CabinType.create({
    name: 'A-frame', slug: 'a-frame', description: 'A-frame', capacity: 2,
    pricePerNight: 100, minNights: 1, imageUrl: 'https://example.com/a.jpg',
    location: 'Bulgaria', propertyKind: 'valley'
  });
  cabin = await Cabin.create({
    name: 'A-frame cabin', slug: 'a-frame-cabin', description: 'A-frame cabin',
    capacity: 2, pricePerNight: 100, minNights: 1, imageUrl: 'https://example.com/a.jpg',
    location: 'Bulgaria', isActive: true, salesStatus: 'ready', cabinTypeId: cabinType._id
  });
  unit = await Unit.create({
    cabinTypeId: cabinType._id, unitNumber: 'AF-01', isActive: true, salesStatus: 'ready'
  });
});

test.after(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

test.beforeEach(async () => {
  now = new Date();
  await Promise.all(
    [Attempt, Booking, Session, Hold, UnitNight, CabinNight, Voucher, Redemption, FacilityReservation]
      .map(model => model.deleteMany({}))
  );
});

function requestFixture({ email = 'guest@example.com', single = false, voucher = 0, free = false } = {}) {
  const entityType = single ? 'cabin' : 'cabinType';
  return {
    input: {
      [single ? 'cabinId' : 'cabinTypeId']: String(single ? cabin._id : cabinType._id),
      checkIn, checkOut, adults: 2, children: 0,
      voucherCode: voucher ? 'DD-A2B3-C4D5-1234' : '',
      guestInfo: { firstName: 'Test', lastName: 'Guest', email, phone: '+359888000111' },
      legalAcceptance: {
        acceptedTermsAndCancellation: true, acceptedActivityRisk: true,
        termsVersion: LEGAL_ACCEPTANCE_TERMS_VERSION,
        activityRiskVersion: LEGAL_ACCEPTANCE_ACTIVITY_RISK_VERSION,
        checkbox1TextSnapshot: LEGAL_ACCEPTANCE_CHECKBOX_1_TEXT,
        checkbox2TextSnapshot: LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT,
        locale: 'en'
      }
    },
    quote: {
      entityType, entity: single ? cabin : cabinType,
      checkInDate: new Date(`${checkIn}T12:00:00Z`), checkOutDate: new Date(`${checkOut}T12:00:00Z`),
      subtotalPrice: 200, discountAmount: free ? 200 : 0, totalPrice: free ? 0 : 200,
      voucherAppliedCents: voucher, remainingDueCents: free ? 0 : 20000 - voucher,
      fullVoucherCoverage: voucher === 20000
    }
  };
}

function fakeStripe() {
  const store = new Map();
  const byKey = new Map();
  const calls = { create: 0, retrieve: 0, cancel: 0 };
  const behavior = {};
  const stripe = { paymentIntents: {
    async create(payload, { idempotencyKey }) {
      calls.create++;
      await behavior.beforeCreate?.(payload);
      if (behavior.reject) throw Object.assign(new Error('declined'), { type: 'StripeCardError' });
      if (byKey.has(idempotencyKey)) return { ...byKey.get(idempotencyKey) };
      const id = `pi_${store.size + 1}`;
      const pi = {
        ...payload, id, status: 'requires_payment_method', client_secret: `${id}_secret_test`
      };
      store.set(id, pi);
      byKey.set(idempotencyKey, pi);
      if (behavior.lostResponse) throw new Error('Stripe create response lost');
      return { ...pi };
    },
    async retrieve(id) {
      calls.retrieve++;
      if (behavior.missing) throw Object.assign(new Error('cannot retrieve'), { code: 'resource_missing' });
      return store.has(id) ? { ...store.get(id) } : null;
    },
    async cancel(id) {
      calls.cancel++;
      if (behavior.cancelFails) throw new Error('cancel response lost');
      store.get(id).status = 'canceled';
      return { ...store.get(id) };
    },
    async update(id, { metadata }) {
      const pi = store.get(id);
      pi.metadata = { ...pi.metadata, ...metadata };
      return { ...pi };
    }
  } };
  return { stripe, store, calls, behavior };
}

function prepare(stripe, request, checkoutId = null, extra = {}) {
  return ensureCanonicalPaymentIntent({
    stripe, checkoutId, ...request, resourceLeaseGateEnabled: true, clock, ...extra
  });
}

function assertConflict(error, code) {
  assert.equal(error.code, code);
  assert.equal(mapCheckoutSessionErrorToHttp(error).status, 409);
  return true;
}

async function assertSingleWinner(results, payment, code) {
  const winners = results.filter(result => result.status === 'fulfilled');
  const losers = results.filter(result => result.status === 'rejected');
  assert.equal(winners.length, 1, losers.map(result => result.reason.stack).join('\n'));
  assert.equal(losers.length, 1);
  assertConflict(losers[0].reason, code);
  assert.equal(payment.calls.create, 1);
  assert.equal(payment.store.size, 1);
  return winners[0].value;
}

async function assertOwnership(dto, nightModel = UnitNight) {
  const session = await Session.findOne({ checkoutId: dto.checkoutId }).lean();
  const [attempt] = await Attempt.find({ isLive: true }).lean();
  assert.equal(await Attempt.countDocuments({ isLive: true }), 1);
  assert.equal(attempt.checkoutId, dto.checkoutId);
  assert.equal(attempt.status, 'leased');
  assert.ok(attempt.commercialStayKey);
  assert.equal(attempt.attemptId, session.resourceLease.attemptId);
  assert.equal(attempt.generation, session.resourceLease.generation);
  assert.equal(attempt.quoteSnapshotHash, session.quoteSnapshotHash);
  const [hold] = await Hold.find({ isLive: true }).lean();
  assert.equal(await Hold.countDocuments({ isLive: true }), 1);
  assert.equal(hold.leaseId, session.resourceLease.accommodation.leaseId);
  assert.equal(await nightModel.countDocuments({ checkoutId: dto.checkoutId, leaseId: hold.leaseId }), 2);
  return session;
}

test('same guest with independent sessions races for one indexed stay; winner retry reuses one PI', async () => {
  const payment = fakeStripe();
  const first = requestFixture({ email: 'GUEST@example.com' });
  const second = requestFixture();
  const sessions = await Promise.all([createCheckoutSession(first), createCheckoutSession(second)]);
  assert.notEqual(sessions[0].session.checkoutId, sessions[1].session.checkoutId);
  const winner = await assertSingleWinner(await Promise.allSettled([
    prepare(payment.stripe, first, sessions[0].session.checkoutId),
    prepare(payment.stripe, second, sessions[1].session.checkoutId)
  ]), payment, 'DUPLICATE_STAY_CONFLICT');
  await assertOwnership(winner);
  const retry = await prepare(payment.stripe, second, winner.checkoutId);
  assert.equal(retry.canonicalPaymentIntentId, winner.canonicalPaymentIntentId);
  assert.equal(payment.calls.create, 1);
});

test('public payment handler maps the live-stay loser to HTTP 409', async t => {
  t.mock.method(require('../services/bookingQuoteService'), 'buildPublicBookingQuote', async () => ({
    ok: true, ...requestFixture().quote
  }));
  const previous = process.env.CHECKOUT_RESOURCE_LEASE_ENABLED;
  process.env.CHECKOUT_RESOURCE_LEASE_ENABLED = '1';
  try {
    const payment = fakeStripe();
    const request = () => ({ body: requestFixture().input, headers: {} });
    const results = await Promise.allSettled([
      handleCreatePaymentIntentV2(request(), payment.stripe),
      handleCreatePaymentIntentV2(request(), payment.stripe)
    ]);
    assert.equal((await assertSingleWinner(results, payment, 'DUPLICATE_STAY_CONFLICT')).status, 200);
    const loser = results.find(result => result.status === 'rejected');
    assert.equal(loser.reason.name, 'CheckoutSessionError');
  } finally {
    if (previous == null) delete process.env.CHECKOUT_RESOURCE_LEASE_ENABLED;
    else process.env.CHECKOUT_RESOURCE_LEASE_ENABLED = previous;
  }
});

test('explicit gate-off keeps the B1 preparation path independent of commercial indexes', async () => {
  const payment = fakeStripe();
  const result = await prepare(payment.stripe, requestFixture(), null, { resourceLeaseGateEnabled: false });
  assert.ok(result.clientSecret);
  assert.equal(payment.calls.create, 1);
  assert.equal(await Attempt.countDocuments({}), 0);
  assert.equal(await Hold.countDocuments({}), 0);
});

test('different guests race for the last A-frame unit: one real hold, PI and Booking', async () => {
  const payment = fakeStripe();
  const winner = await assertSingleWinner(await Promise.allSettled([
    prepare(payment.stripe, requestFixture()),
    prepare(payment.stripe, requestFixture({ email: 'other@example.com' }))
  ]), payment, 'ACCOMMODATION_UNAVAILABLE');
  await assertOwnership(winner);
  assert.equal(await UnitNight.countDocuments({ unitId: unit._id }), 2);
  const pi = payment.store.get(winner.canonicalPaymentIntentId);
  pi.status = 'succeeded';
  pi.amount_received = pi.amount;
  const result = await finalizePaidCheckout({
    checkoutId: winner.checkoutId, paymentIntentId: pi.id, source: 'webhook',
    now: clock(), dependencies: { stripe: payment.stripe }
  });
  assert.ok(result.bookingId || result.booking?._id);
  assert.equal(await Booking.countDocuments({ unitId: unit._id }), 1);
  assert.equal(await UnitNight.countDocuments({ unitId: unit._id, ownerType: 'booking' }), 2);
});

for (const voucher of [0, 5000]) {
  test(`lost response after durable attachment preserves the same indexed attempt (voucher ${voucher})`, async t => {
    if (voucher) await seedVoucher();
    const request = requestFixture({ voucher });
    const payment = fakeStripe();
    const saved = Session.findOneAndUpdate;
    const attach = t.mock.method(Session, 'findOneAndUpdate', async function (filter, update, options) {
      const result = await saved.call(this, filter, update, options);
      if (result && update.$set?.resourceLease?.status === 'active') {
        throw new Error('lost response after attaching the lease');
      }
      return result;
    });
    const { session } = await createCheckoutSession(request);
    await assert.rejects(prepare(payment.stripe, request, session.checkoutId), /lost response after attaching/);
    attach.mock.restore();
    const attached = await Session.findOne({ checkoutId: session.checkoutId }).lean();
    const original = await Attempt.findOne({ checkoutId: session.checkoutId, isLive: true }).lean();
    assert.equal(original.attemptId, attached.resourceLease.attemptId);
    assert.equal(payment.calls.create, 0);
    await assert.rejects(prepare(payment.stripe, request), error => assertConflict(error, 'DUPLICATE_STAY_CONFLICT'));
    const retry = await prepare(payment.stripe, request, session.checkoutId);
    await assertOwnership(retry);
    assert.equal(retry.resourceLease.attemptId, original.attemptId);
    assert.equal(payment.calls.create, 1);
    if (voucher) assert.equal(await Redemption.countDocuments({ checkoutId: session.checkoutId }), 1);
  });
}

test('the indexed preparation row is still the exact owner when Stripe create begins', async () => {
  const payment = fakeStripe();
  payment.behavior.beforeCreate = async ({ metadata }) => {
    await assertOwnership({ checkoutId: metadata.checkoutId });
  };
  const first = await prepare(payment.stripe, requestFixture());
  assert.ok(first.clientSecret);
  assert.equal(await Attempt.countDocuments({}), 1);
  await Attempt.updateOne({ checkoutId: first.checkoutId }, { $set: { isLive: false } });
  payment.calls.retrieve = 0;
  await assert.rejects(prepare(payment.stripe, requestFixture(), first.checkoutId), { code: 'RESOURCE_BUNDLE_FENCE_LOST' });
  assert.equal(payment.calls.retrieve, 0);
  assert.equal(payment.calls.create, 1);
});

test('missing and wrong commercial indexes fail closed, including on an existing PI retry', async () => {
  const payment = fakeStripe();
  const first = await prepare(payment.stripe, requestFixture());
  await Attempt.collection.dropIndex(index.options.name);
  try {
    await assert.rejects(prepare(payment.stripe, requestFixture(), first.checkoutId), { code: 'RESOURCE_ATTEMPT_INDEX_MISSING' });
    await assert.rejects(
      prepare(payment.stripe, requestFixture({ email: 'different@example.com' })),
      { code: 'RESOURCE_ATTEMPT_INDEX_MISSING' }
    );
    await Attempt.collection.createIndex(index.keys, {
      ...index.options, partialFilterExpression: { isLive: true }
    });
    await assert.rejects(prepare(payment.stripe, requestFixture(), first.checkoutId), { code: 'RESOURCE_ATTEMPT_INDEX_MISSING' });
    assert.equal(payment.calls.retrieve, 0);
    assert.equal(payment.calls.create, 1);
  } finally {
    const indexes = await Attempt.collection.indexes();
    if (indexes.some(spec => spec.name === index.options.name)) await Attempt.collection.dropIndex(index.options.name);
    await Attempt.collection.createIndex(index.keys, index.options);
  }
});

test('canonical B1 Booking and active CheckoutSession fingerprints independently block before Stripe', async () => {
  const request = requestFixture();
  const payment = fakeStripe();
  const fingerprint = buildStayFingerprint(normalizeCheckoutSessionInput(request.input));
  const booking = await Booking.create({
    cabinTypeId: cabinType._id, unitId: unit._id,
    status: 'confirmed', totalPrice: 200, adults: 2,
    guestInfo: request.input.guestInfo,
    checkIn: request.quote.checkInDate, checkOut: request.quote.checkOutDate,
    commercialStayFingerprint: fingerprint
  });
  await assert.rejects(prepare(payment.stripe, request), { code: 'DUPLICATE_STAY_CONFLICT' });
  await Booking.updateOne({ _id: booking._id }, { $set: { archivedAt: clock() } });
  const { session } = await createCheckoutSession(request);
  assert.equal(session.stayFingerprint, fingerprint);
  await Session.updateOne({ checkoutId: session.checkoutId }, { $set: { finalizeStatus: 'in_progress' } });
  await assert.rejects(prepare(payment.stripe, request), { code: 'FINALIZE_IN_PROGRESS' });
  assert.equal(payment.calls.create, 0);
  assert.equal(await Attempt.countDocuments({ isLive: true }), 0);
});

test('known rejection releases exact inventory and attempt; a new session can acquire', async () => {
  const payment = fakeStripe();
  payment.behavior.reject = true;
  await assert.rejects(prepare(payment.stripe, requestFixture()), { type: 'StripeCardError' });
  assert.equal(await Attempt.countDocuments({ isLive: true }), 0);
  assert.equal(await Hold.countDocuments({ isLive: true }), 0);
  assert.equal(await UnitNight.countDocuments({}), 0);
  assert.equal(await Session.countDocuments({ 'resourceLease.status': 'released' }), 1);
  payment.behavior.reject = false;
  await assertOwnership(await prepare(payment.stripe, requestFixture()));
  assert.equal(payment.store.size, 1);
});

test('unknown Stripe status, unavailable retrieve and failed cancellation preserve the canonical PI', async () => {
  const payment = fakeStripe();
  const request = requestFixture();
  const first = await prepare(payment.stripe, request);
  const pi = payment.store.get(first.canonicalPaymentIntentId);
  pi.amount -= 1;
  pi.status = 'unrecognized';
  await assert.rejects(prepare(payment.stripe, request, first.checkoutId), { code: 'PAYMENT_INTENT_OUTCOME_AMBIGUOUS' });
  payment.behavior.missing = true;
  await assert.rejects(prepare(payment.stripe, request, first.checkoutId), { code: 'PAYMENT_INTENT_OUTCOME_AMBIGUOUS' });
  payment.behavior.missing = false;
  pi.status = 'requires_payment_method';
  payment.behavior.cancelFails = true;
  await assert.rejects(prepare(payment.stripe, request, first.checkoutId), { code: 'PAYMENT_INTENT_OUTCOME_AMBIGUOUS' });
  const stored = await assertOwnership(first);
  assert.equal(stored.canonicalPaymentIntentId, pi.id);
  assert.equal(payment.calls.cancel, 1);
  assert.equal(payment.calls.create, 1);
});

test('ambiguous Stripe create and interrupted bind route to durable review and retain nights past TTL', async t => {
  for (const phase of ['create', 'bind']) {
    await t.test(phase, async () => {
      await Promise.all([Session, Attempt, Hold, UnitNight].map(model => model.deleteMany({})));
      const payment = fakeStripe();
      payment.behavior.lostResponse = phase === 'create';
      const { session } = await createCheckoutSession(requestFixture());
      await assert.rejects(prepare(payment.stripe, requestFixture(), session.checkoutId, {
        beforeBindPaymentIntent() { throw new Error('lost bind'); }
      }), { code: 'PAYMENT_INTENT_OUTCOME_AMBIGUOUS' });
      const stored = await Session.findOne({ checkoutId: session.checkoutId }).lean();
      assert.equal(stored.resourceLease.status, 'needs_review');
      assert.ok(stored.resourceLease.paymentCreateKey);
      if (phase === 'bind') assert.equal(stored.resourceLease.unresolvedPaymentIntentId, 'pi_1');
      await assert.rejects(prepare(payment.stripe, requestFixture(), session.checkoutId), {
        code: 'CHECKOUT_RESOURCE_LEASE_CANCELLATION_PENDING'
      });
      now = new Date(stored.resourceLease.validUntil).getTime() + 1000;
      await expireAccommodationCheckoutHolds({ now: clock() });
      await assert.rejects(
        prepare(payment.stripe, requestFixture({ email: 'other@example.com' })),
        { code: 'ACCOMMODATION_UNAVAILABLE' }
      );
      await assertOwnership({ checkoutId: session.checkoutId });
      assert.equal(payment.calls.create, 1);
      assert.equal(payment.store.size, 1);
    });
  }
});

test('expiry verifies cancellation and reclaims; paid late webhook retains and converts inventory', async () => {
  const payment = fakeStripe();
  const request = requestFixture();
  const abandoned = await prepare(payment.stripe, request);
  now = new Date(abandoned.resourceLease.validUntil).getTime() + 1000;
  payment.behavior.missing = true;
  const uncertain = await reconcileDueResourceLeases({ stripe: payment.stripe }, { clock });
  assert.equal(uncertain.results[0].outcome, 'cancel_pending_ambiguous_retrieve');
  payment.behavior.missing = false;
  payment.behavior.cancelFails = true;
  const failure = await reconcileDueResourceLeases({ stripe: payment.stripe }, { clock });
  assert.equal(failure.results[0].outcome, 'cancel_pending');
  await assertOwnership(abandoned);
  payment.behavior.cancelFails = false;
  const reclaimed = await reconcileDueResourceLeases({ stripe: payment.stripe }, { clock });
  assert.equal(reclaimed.results[0].outcome, 'released');
  assert.equal(await UnitNight.countDocuments({}), 0);
  assert.equal(await Attempt.countDocuments({ isLive: true }), 0);
  assert.equal(payment.store.get(abandoned.canonicalPaymentIntentId).status, 'canceled');
  const paid = await prepare(payment.stripe, request);
  const pi = payment.store.get(paid.canonicalPaymentIntentId);
  pi.status = 'succeeded';
  pi.amount_received = pi.amount;
  now = new Date(paid.resourceLease.validUntil).getTime() + 1000;
  const result = await reconcileDueResourceLeases({ stripe: payment.stripe }, { clock });
  assert.equal(result.results[0].outcome, 'marked_paid_pi_succeeded');
  await expireAccommodationCheckoutHolds({ now: clock() });
  await assertOwnership(paid);
  const finalized = await finalizePaidCheckout({
    checkoutId: paid.checkoutId, paymentIntentId: pi.id, source: 'webhook',
    now: clock(), dependencies: { stripe: payment.stripe }
  });
  assert.ok(finalized.bookingId || finalized.booking?._id);
  assert.equal(await Booking.countDocuments({ unitId: unit._id }), 1);
  assert.equal(payment.calls.create, 2);
});

test('protected quote refresh refuses drift and a successful PI cannot be replaced', async () => {
  const payment = fakeStripe();
  const request = requestFixture();
  const first = await prepare(payment.stripe, request);
  const pi = payment.store.get(first.canonicalPaymentIntentId);
  pi.status = 'succeeded';
  const changedQuote = { ...request.quote, subtotalPrice: 220, totalPrice: 220, remainingDueCents: 22000 };
  await assert.rejects(prepare(payment.stripe, { ...request, quote: changedQuote }, first.checkoutId), {
    code: 'CHECKOUT_RESOURCE_LEASE_ACTIVE'
  });
  const replay = await prepare(payment.stripe, request, first.checkoutId);
  assert.equal(replay.canonicalPaymentIntentId, pi.id);
  assert.equal((await assertOwnership(first)).quoteSnapshotHash, first.quoteSnapshotHash);
  assert.equal(payment.calls.create, 1);
  assert.equal(payment.calls.cancel, 0);
});

test('the sixty-second floor is enforced before PI reuse', async () => {
  const payment = fakeStripe();
  const request = requestFixture();
  const first = await prepare(payment.stripe, request);
  now = new Date(first.resourceLease.validUntil).getTime() - 59_999;
  await assert.rejects(prepare(payment.stripe, request, first.checkoutId), {
    code: 'CHECKOUT_RESOURCE_LEASE_EXPIRED'
  });
  assert.equal(payment.calls.retrieve, 0);
  assert.equal(payment.calls.create, 1);
});

test('partial voucher and facility holds share cancellation and expiry authority', async () => {
  await seedVoucher();
  const addOn = {
    code: 'sauna-firewood', internalName: 'Sauna firewood', publicName: 'Sauna firewood',
    version: 1, status: 'active', currency: 'EUR', amount: 15, chargeUnit: 'per_firing',
    includedItems: ['firewood']
  };
  const start = `${checkIn}T14:00:00.000Z`;
  const end = `${checkIn}T16:00:00.000Z`;
  const facility = {
    facilityCode: 'sauna-b2', name: 'Sauna', status: 'active', selfLed: true,
    requiredAddOnCode: addOn.code, requiredAddOnVersion: addOn.version,
    slotDurationMinutes: 120, maxConcurrentBookings: 1,
    operatingSchedule: { absoluteWindows: [{ start, end }] }, unavailablePeriods: []
  };
  const request = requestFixture({ voucher: 5000 });
  request.quote.facilitySelections = [{
    facilityCode: facility.facilityCode, facilityName: facility.name,
    slotStart: start, startTime: start, endTime: end, selfLed: true, addOn
  }];
  const extra = {
    loadFacilityByCode: async () => facility,
    loadAddOnByCodeVersion: async () => addOn
  };
  const payment = fakeStripe();
  const first = await prepare(payment.stripe, request, null, extra);
  const session = await assertOwnership(first);
  assert.equal(session.resourceLease.facilityHoldIds.length, 1);
  assert.equal((await previewVoucherApplication({
    voucherCode: request.input.voucherCode, checkoutId: first.checkoutId, totalValueCents: 20000,
    now: clock()
  })).voucherAppliedCents, 5000);
  const replay = await prepare(payment.stripe, request, first.checkoutId, extra);
  assert.equal(replay.canonicalPaymentIntentId, first.canonicalPaymentIntentId);
  now = new Date(first.resourceLease.validUntil).getTime() + 1000;
  await expireFacilityHolds({ now: clock() });
  await expireVoucherRedemptionsV1({ now: clock() });
  assert.equal(await FacilityReservation.countDocuments({ status: 'hold' }), 1);
  assert.equal(await Redemption.countDocuments({ status: 'reserved' }), 1);
  const expiry = await reconcileDueResourceLeases({ stripe: payment.stripe }, { clock });
  assert.equal(expiry.results[0].outcome, 'released');
  assert.equal(await FacilityReservation.countDocuments({ status: 'hold' }), 0);
  assert.equal(await Redemption.countDocuments({ status: 'released' }), 1);
  assert.equal(await UnitNight.countDocuments({}), 0);
  assert.equal(payment.calls.create, 1);
});

async function seedVoucher() {
  await Voucher.create({
    code: 'DD-A2B3-C4D5-1234', amountOriginalCents: 20000, balanceRemainingCents: 20000,
    currency: 'EUR', status: 'active', buyerName: 'Buyer', buyerEmail: 'buyer@example.com',
    recipientName: 'Recipient', recipientEmail: 'recipient@example.com',
    expiresAt: new Date('2100-01-01'), reservationLedgerOperations: []
  });
}

for (const voucher of [0, 20000]) {
  test(`zero due (${voucher ? 'full voucher' : 'promo'}) protects cabin nights through actual Booking conversion`, async () => {
    if (voucher) await seedVoucher();
    const payment = fakeStripe();
    const request = requestFixture({ single: true, voucher, free: !voucher });
    const first = await prepare(payment.stripe, request);
    assert.equal(first.noPaymentRequired, true);
    assert.equal(first.clientSecret, null);
    await assertOwnership(first, CabinNight);
    await assert.rejects(prepare(payment.stripe, request), { code: 'DUPLICATE_STAY_CONFLICT' });
    await assert.rejects(
      prepare(payment.stripe, requestFixture({ single: true, email: 'other@example.com' })),
      { code: 'ACCOMMODATION_UNAVAILABLE' }
    );
    const result = await finalizePaidCheckout({
      checkoutId: first.checkoutId, now: clock(),
      dependencies: { stripe: payment.stripe }
    });
    assert.ok(result.bookingId || result.booking?._id);
    assert.equal(await CabinNight.countDocuments({ cabinId: cabin._id, ownerType: 'booking' }), 2);
    assert.equal(await Booking.countDocuments({ checkoutId: first.checkoutId }), 1);
    assert.equal(payment.calls.create, 0);
    if (voucher) assert.equal(await Redemption.countDocuments({ status: 'confirmed' }), 1);
  });
}

test('OPS can create two legitimate group stays on distinct units for the same guest and dates', async () => {
  await Cabin.updateOne({ _id: cabin._id }, { $set: { inventoryType: 'multi' } });
  const second = await Unit.create({
    cabinTypeId: cabinType._id, unitNumber: 'AF-02', isActive: true, salesStatus: 'ready'
  });
  try {
    const request = requestFixture();
    for (const target of [unit, second]) {
      const result = await createManualReservation({
        cabinId: String(cabin._id), cabinTypeId: String(cabinType._id), unitId: String(target._id),
        checkInDate: request.quote.checkInDate, checkOutDate: request.quote.checkOutDate,
        guestInfo: request.input.guestInfo, adults: 2, children: 0, initialStatus: 'pending',
        ctx: {
          user: { id: String(new mongoose.Types.ObjectId()), role: 'admin' },
          route: 'POST /api/ops/reservations/manual'
        }
      });
      assert.equal(result.unitId, String(target._id));
    }
    assert.equal(await Booking.countDocuments({ cabinTypeId: cabinType._id }), 2);
    assert.equal(await UnitNight.countDocuments({ ownerType: 'booking' }), 4);
    assert.equal(await Attempt.countDocuments({}), 0);
  } finally {
    await Unit.deleteOne({ _id: second._id });
    await Cabin.updateOne({ _id: cabin._id }, { $set: { inventoryType: 'single' } });
  }
});
