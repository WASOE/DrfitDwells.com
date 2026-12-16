'use strict';
/**
 * P1 B2 — pre-payment duplicate-stay + cross-checkout concurrency guard.
 * Verifies commercial-stay key derivation and the live-claim unique index that
 * prevents two different checkoutIds from holding a live commercial-stay claim.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const CheckoutResourceAttempt = require('../models/CheckoutResourceAttempt');
const {
  deriveCommercialStayKey
} = require('../services/checkout/commercialStayGuardService');
const {
  normalizeCheckoutSessionInput
} = require('../services/checkout/checkoutSessionService');

let mongoServer;

test.before(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  // autoIndex is false on this model — create the authoritative live indexes explicitly.
  await CheckoutResourceAttempt.createIndexes();
});

test.after(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

test('normalizeCheckoutSessionInput resolves guest identity from guestInfo.email fallback', () => {
  const a = normalizeCheckoutSessionInput({
    cabinId: 'cabin-1', checkIn: '2026-12-17', checkOut: '2026-12-19',
    guestInfo: { email: 'DANIELA@Example.com' }
  });
  assert.equal(a.guestEmail, 'daniela@example.com', 'guestEmail must fall back to guestInfo.email');

  const b = normalizeCheckoutSessionInput({
    cabinId: 'cabin-1', checkIn: '2026-12-17', checkOut: '2026-12-19',
    guestEmail: 'top@example.com', guestInfo: { email: 'ignored@example.com' }
  });
  assert.equal(b.guestEmail, 'top@example.com', 'explicit guestEmail wins over guestInfo.email');

  const c = normalizeCheckoutSessionInput({ cabinId: 'cabin-1' });
  assert.equal(c.guestEmail, null, 'no identity yields null');
});

test('deriveCommercialStayKey normalizes email/entity and is deterministic', () => {
  const a = deriveCommercialStayKey({
    guestEmail: '  DANIELA@Example.COM ',
    entityType: 'cabin',
    entityId: 'cabin-1',
    checkInDateOnly: '2026-12-17',
    checkOutDateOnly: '2026-12-19'
  });
  const b = deriveCommercialStayKey({
    guestEmail: 'daniela@example.com',
    entityType: 'cabin',
    entityId: 'cabin-1',
    checkInDateOnly: '2026-12-17',
    checkOutDateOnly: '2026-12-19'
  });
  assert.ok(a);
  assert.equal(a, b, 'email case must not change the key');

  const diffGuest = deriveCommercialStayKey({
    guestEmail: 'other@example.com', entityType: 'cabin', entityId: 'cabin-1',
    checkInDateOnly: '2026-12-17', checkOutDateOnly: '2026-12-19'
  });
  assert.notEqual(a, diffGuest, 'different guest must yield a different key');

  assert.equal(deriveCommercialStayKey({}), null, 'incomplete inputs yield null (skip claim)');
});

test('live commercial-stay claim is exclusive across different checkoutIds', async () => {
  await CheckoutResourceAttempt.deleteMany({});
  const key = deriveCommercialStayKey({
    guestEmail: 'daniela@example.com', entityType: 'cabin', entityId: 'cabin-1',
    checkInDateOnly: '2026-12-17', checkOutDateOnly: '2026-12-19'
  });
  const base = {
    attemptId: 'attempt_1',
    checkoutId: 'checkout_A',
    quoteSnapshotHash: 'hash_a',
    generation: 1,
    status: 'open',
    startedAt: new Date(),
    bundleValidUntil: new Date(Date.now() + 3600e3),
    commercialStayKey: key
  };
  await CheckoutResourceAttempt.create(base);

  const dup = {
    ...base,
    attemptId: 'attempt_2',
    checkoutId: 'checkout_B',
    quoteSnapshotHash: 'hash_b'
  };
  await assert.rejects(
    () => CheckoutResourceAttempt.create(dup),
    /E11000|duplicate key/i,
    'second live claim for the same commercial stay must be rejected'
  );

  const liveCount = await CheckoutResourceAttempt.countDocuments({ commercialStayKey: key, isLive: true });
  assert.equal(liveCount, 1, 'exactly one live claim remains');
});

test('releasing a claim frees the commercial-stay key for a new checkout', async () => {
  await CheckoutResourceAttempt.deleteMany({});
  const key = deriveCommercialStayKey({
    guestEmail: 'guest2@example.com', entityType: 'cabin', entityId: 'cabin-2',
    checkInDateOnly: '2027-01-05', checkOutDateOnly: '2027-01-07'
  });
  const first = await CheckoutResourceAttempt.create({
    attemptId: 'attempt_rel_1',
    checkoutId: 'checkout_C',
    quoteSnapshotHash: 'hash_c',
    generation: 1,
    status: 'open',
    startedAt: new Date(),
    bundleValidUntil: new Date(Date.now() + 3600e3),
    commercialStayKey: key
  });
  first.status = 'released';
  first.releasedAt = new Date();
  await first.save();

  const second = await CheckoutResourceAttempt.create({
    attemptId: 'attempt_rel_2',
    checkoutId: 'checkout_D',
    quoteSnapshotHash: 'hash_d',
    generation: 1,
    status: 'open',
    startedAt: new Date(),
    bundleValidUntil: new Date(Date.now() + 3600e3),
    commercialStayKey: key
  });
  assert.equal(second.status, 'open');
  assert.equal(await CheckoutResourceAttempt.countDocuments({ commercialStayKey: key, isLive: true }), 1);
});
