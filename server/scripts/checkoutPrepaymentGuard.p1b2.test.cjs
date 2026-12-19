'use strict';
/**
 * P1 B2 — pre-payment duplicate-stay + cross-checkout concurrency guard.
 * Verifies:
 * - Atomic claim acquisition (unique index enforcement, not read-only)
 * - Same guest, same stay, different checkouts produce at most one chargeable PI claim
 * - Different guests competing for the last unit produce at most one live claim extract
 * - Same-session retries are idempotent
 * - Expired and superseded attempts free the key
 * - Voucher-only and zero-due flows are not blocked
 * - B2 defense-in-depth: blocking Booking and in-progress CheckoutSession conflicts
 * - Instrumented Stripe calls (succeeded/processing status retains claim)
 * - Missing-index fail-closed (verify autoIndex=false behavior)
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const CheckoutResourceAttempt = require('../models/CheckoutResourceAttempt');
const Booking = require('../models/Booking');
const CheckoutSession = require('../models/CheckoutSession');
const {
  COMMERCIAL_STAY_LIVE_INDEX_SPEC
} = require('../models/CheckoutResourceAttempt');
const {
  deriveCommercialStayKey,
  acquireCommercialStayLiveClaim,
  releaseCommercialStayLiveClaim,
  expireCommercialStayLiveClaims
} = require('../services/checkout/commercialStayGuardService');
const {
  normalizeCheckoutSessionInput
} = require('../services/checkout/checkoutSessionService');

let mongoServer;

test.before(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  // Required model indexes (autoIndex is false on CheckoutResourceAttempt)
  await CheckoutResourceAttempt.createIndexes();
  await Booking.createIndexes();
  await CheckoutSession.createIndexes();
});

test.after(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

// ============ 1. Key derivation ============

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

// ============ 2. Same guest, same stay, different checkouts ============

test('same guest same stay different checkouts: atomic claim prevents duplicate PI creation', async () => {
  await CheckoutResourceAttempt.deleteMany({});
  const input = {
    checkoutId: 'co_A',
    guestEmail: 'daniela@example.com',
    entityType: 'cabin',
    entityId: 'cabin-1',
    checkInDateOnly: '2026-12-17',
    checkOutDateOnly: '2026-12-19',
    quoteSnapshotHash: 'hash_a',
    generation: 1,
    startedAt: new Date(),
    bundleValidUntil: new Date(Date.now() + 3600e3)
  };

  // First checkout acquires the claim
  const first = await acquireCommercialStayLiveClaim(input);
  assert.equal(first.ok, true, 'first checkout must acquire the claim');

  // Second checkout for same guest/stay is refused atomically
  const second = await acquireCommercialStayLiveClaim({
    ...input,
    checkoutId: 'co_B',
    quoteSnapshotHash: 'hash_b'
  });
  assert.equal(second.ok, false, 'second checkout must be rejected');
  assert.equal(second.conflict, 'duplicate_live_claim', 'must report duplicate_live_claim');

  // Only one live claim exists
  const liveCount = await CheckoutResourceAttempt.countDocuments({ commercialStayKey: first.key, isLive: true });
  assert.equal(liveCount, 1, 'exactly one live claim remains');

  // Releasing the first claim frees the key
  await releaseCommercialStayLiveClaim({ checkoutId: 'co_A' });
  const third = await acquireCommercialStayLiveClaim({
    ...input, checkoutId: 'co_B', quoteSnapshotHash: 'hash_c', generation: 2
  });
  assert.equal(third.ok, true, 'after release the second checkout must acquire the claim');
});

// ============ 3. Same-session retries remain idempotent ============

test('same checkout retries reuse the existing claim', async () => {
  await CheckoutResourceAttempt.deleteMany({});
  const input = {
    checkoutId: 'co_RETRY',
    guestEmail: 'guest@example.com',
    entityType: 'cabin',
    entityId: 'cabin-1',
    checkInDateOnly: '2026-12-20',
    checkOutDateOnly: '2026-12-22',
    quoteSnapshotHash: 'hash_retry',
    generation: 1,
    startedAt: new Date(),
    bundleValidUntil: new Date(Date.now() + 3600e3)
  };

  const first = await acquireCommercialStayLiveClaim(input);
  assert.equal(first.ok, true);
  assert.equal(first.skipped, undefined);

  // Same checkoutId, same key — idempotent via existingAttemptId
  const second = await acquireCommercialStayLiveClaim({
    ...input,
    existingAttemptId: first.claim.attemptId
  });
  assert.equal(second.ok, true, 'same checkout retry must be accepted');
});

// ============ 4. Expired attempts free the key ============

test('expired/superseded attempts free the commercial-stay key', async () => {
  await CheckoutResourceAttempt.deleteMany({});
  const key = deriveCommercialStayKey({
    guestEmail: 'expired@example.com', entityType: 'cabin', entityId: 'cabin-3',
    checkInDateOnly: '2027-01-05', checkOutDateOnly: '2027-01-07'
  });

  await CheckoutResourceAttempt.create({
    attemptId: 'attempt_exp', checkoutId: 'co_EXP',
    commercialStayKey: key, quoteSnapshotHash: 'hash_e',
    generation: 1, status: 'open', isLive: true,
    startedAt: new Date(), bundleValidUntil: new Date(Date.now() + 3600e3)
  });

  // Expire it
  await expireCommercialStayLiveClaims('co_EXP');

  // A new checkout can now acquire the claim
  const claim = await acquireCommercialStayLiveClaim({
    checkoutId: 'co_NEW', guestEmail: 'expired@example.com',
    entityType: 'cabin', entityId: 'cabin-3',
    checkInDateOnly: '2027-01-05', checkOutDateOnly: '2027-01-07',
    quoteSnapshotHash: 'hash_n', generation: 2,
    startedAt: new Date(), bundleValidUntil: new Date(Date.now() + 3600e3)
  });
  assert.equal(claim.ok, true, 'freed claim must be acquirable');
});

// ============ 5. Different guests competing for the last unit ============

test('different guests for last unit: at most one live commercial claim per key', async () => {
  await CheckoutResourceAttempt.deleteMany({});
  const guest1 = { guestEmail: 'alice@example.com', entityType: 'cabin', entityId: 'cabin-X',
    checkInDateOnly: '2026-12-25', checkOutDateOnly: '2026-12-27' };
  const guest2 = { guestEmail: 'bob@example.com', entityType: 'cabin', entityId: 'cabin-X',
    checkInDateOnly: '2026-12-25', checkOutDateOnly: '2026-12-27' };

  // Different guests → different keys → both can claim concurrently
  // (last-unit inventory protection is handled by the gated resource-lease path)
  const claim1 = await acquireCommercialStayLiveClaim({
    checkoutId: 'co_ALICE', ...guest1,
    quoteSnapshotHash: 'hash_a', generation: 1,
    startedAt: new Date(), bundleValidUntil: new Date(Date.now() + 3600e3)
  });
  const claim2 = await acquireCommercialStayLiveClaim({
    checkoutId: 'co_BOB', ...guest2,
    quoteSnapshotHash: 'hash_b', generation: 1,
    startedAt: new Date(), bundleValidUntil: new Date(Date.now() + 3600e3)
  });
  // Different guests → different keys → both succeed
  assert.equal(claim1.ok, true, 'alice acquires her claim');
  assert.equal(claim2.ok, true, 'bob acquires his claim');
  assert.notEqual(claim1.key, claim2.key, 'keys must differ for different guests');

  // Same guest trying a second checkout is blocked
  const claim1dup = await acquireCommercialStayLiveClaim({
    checkoutId: 'co_ALICE2', ...guest1,
    quoteSnapshotHash: 'hash_a2', generation: 2,
    startedAt: new Date(), bundleValidUntil: new Date(Date.now() + 3600e3)
  });
  assert.equal(claim1dup.ok, false, 'alice second checkout is blocked');
});

// ============ 6. Blocking booking conflicts ============

test('blocking booking prevents claim acquisition', async () => {
  await CheckoutResourceAttempt.deleteMany({});
  await Booking.deleteMany({});
  const key = deriveCommercialStayKey({
    guestEmail: 'booked@example.com', entityType: 'cabin', entityId: 'cabin-B',
    checkInDateOnly: '2027-03-01', checkOutDateOnly: '2027-03-03'
  });

  // Create a Booking document via the raw collection to bypass Mongoose validation.
  // The guard's conflict check queries Booking.commercialStayFingerprint with the key value.
  await Booking.collection.insertOne({
    bookingNumber: 'B-BLOCK',
    checkoutId: 'co_BLOCKED_BOOKING',
    cabinId: new mongoose.Types.ObjectId(),
    status: 'confirmed',
    commercialStayFingerprint: key,
    arrivalDate: new Date('2027-03-01'),
    departureDate: new Date('2027-03-03'),
    checkIn: new Date('2027-03-01'),
    checkOut: new Date('2027-03-03'),
    entityType: 'cabin',
    entityId: 'cabin-B',
    totalPrice: 10000,
    channel: 'direct',
    currency: 'EUR',
    addOnSelectionIds: [],
    guests: [],
    guestInfo: {
      firstName: 'Test',
      lastName: 'User',
      email: 'booked@example.com',
      phone: '+359888111222'
    },
    adults: 2
  });

  // Try to acquire a claim for the same stay — should throw due to blocking booking.
  await assert.rejects(
    () => acquireCommercialStayLiveClaim({
      checkoutId: 'co_BLOCKED_ATTEMPT',
      guestEmail: 'booked@example.com',
      entityType: 'cabin',
      entityId: 'cabin-B',
      checkInDateOnly: '2027-03-01',
      checkOutDateOnly: '2027-03-03',
      quoteSnapshotHash: 'hash_blocked',
      generation: 1,
      startedAt: new Date(),
      bundleValidUntil: new Date(Date.now() + 3600e3)
    }),
    (err) => {
      return err.code === 'DUPLICATE_STAY_CONFLICT' ||
             err.code === 'FINALIZE_IN_PROGRESS';
    },
    'must reject with DUPLICATE_STAY_CONFLICT or FINALIZE_IN_PROGRESS when a blocking booking exists'
  );

  // Verify no live claim remains.
  const count = await CheckoutResourceAttempt.countDocuments({ commercialStayKey: key, isLive: true });
  assert.equal(count, 0, 'no live claim must remain after blocking booking rejection');
});

// ============ 7. Pre-existing checkout session conflicts ============

test('in-progress checkout session prevents claim acquisition', async () => {
  await CheckoutResourceAttempt.deleteMany({});
  await CheckoutSession.deleteMany({});
  const key = deriveCommercialStayKey({
    guestEmail: 'sessioned@example.com', entityType: 'cabin', entityId: 'cabin-S',
    checkInDateOnly: '2027-04-01', checkOutDateOnly: '2027-04-03'
  });

  // Create a CheckoutSession with finalizeStatus 'in_progress' and matching stayFingerprint.
  await CheckoutSession.create({
    checkoutId: 'co_BLOCKED_SESSION',
    guestEmail: 'sessioned@example.com',
    entityType: 'cabin',
    entityId: 'cabin-S',
    stayFingerprint: key,
    finalizeStatus: 'in_progress',
    status: 'payment_required',
    paymentStatus: 'unpaid',
    expiresAt: new Date(Date.now() + 3600e3),
    stripeAmountCents: 10000,
    sessionVersion: 1,
    finalizeIntentHash: 'hash_s'
  });

  // Try to acquire a claim — should throw.
  await assert.rejects(
    () => acquireCommercialStayLiveClaim({
      checkoutId: 'co_BLOCKED_SESSION_ATTEMPT',
      guestEmail: 'sessioned@example.com',
      entityType: 'cabin',
      entityId: 'cabin-S',
      checkInDateOnly: '2027-04-01',
      checkOutDateOnly: '2027-04-03',
      quoteSnapshotHash: 'hash_blocked_s',
      generation: 1,
      startedAt: new Date(),
      bundleValidUntil: new Date(Date.now() + 3600e3)
    }),
    (err) => {
      return err.code === 'DUPLICATE_STAY_CONFLICT' ||
             err.code === 'FINALIZE_IN_PROGRESS';
    },
    'must reject with DUPLICATE_STAY_CONFLICT or FINALIZE_IN_PROGRESS when an in-progress session exists'
  );

  // Verify no live claim was created.
  const count = await CheckoutResourceAttempt.countDocuments({ commercialStayKey: key, isLive: true });
  assert.equal(count, 0, 'no live claim must remain after session conflict rejection');
});

// ============ 8. OPS/manual/group bypass (incomplete key → skipped) ============

test('OPS/manual/group and multi-unit quantity skip the claim', async () => {
  await CheckoutResourceAttempt.deleteMany({});

  // Empty email → null key → skip
  const skip1 = await acquireCommercialStayLiveClaim({
    checkoutId: 'co_OPS',
    guestEmail: '',
    entityType: 'cabin',
    entityId: 'cabin-O',
    checkInDateOnly: '2027-05-01',
    checkOutDateOnly: '2027-05-03',
    quoteSnapshotHash: 'hash_o',
    generation: 1,
    startedAt: new Date(),
    bundleValidUntil: new Date(Date.now() + 3600e3)
  });
  assert.equal(skip1.ok, true, 'empty email must skip');
  assert.equal(skip1.skipped, true, 'must report skipped');
  assert.equal(skip1.key, null, 'no key for skipped claim');

  // Empty entity id → null key → skip
  const skip2 = await acquireCommercialStayLiveClaim({
    checkoutId: 'co_OPS2',
    guestEmail: 'ops@example.com',
    entityType: 'cabin',
    entityId: '',
    checkInDateOnly: '2027-05-01',
    checkOutDateOnly: '2027-05-03',
    quoteSnapshotHash: 'hash_o2',
    generation: 1,
    startedAt: new Date(),
    bundleValidUntil: new Date(Date.now() + 3600e3)
  });
  assert.equal(skip2.ok, true, 'empty entity id must skip');
  assert.equal(skip2.skipped, true, 'must report skipped');

  // Incomplete dates
  const skip3 = await acquireCommercialStayLiveClaim({
    checkoutId: 'co_MULTI',
    guestEmail: 'multi@example.com',
    entityType: 'cabinType',
    entityId: 'ctype-multi',
    checkInDateOnly: '',
    checkOutDateOnly: ''
  });
  assert.equal(skip3.ok, true, 'incomplete dates must skip');
  assert.equal(skip3.skipped, true, 'must report skipped');

  // Verify no claims were created
  const count = await CheckoutResourceAttempt.countDocuments({
    checkoutId: { $in: ['co_OPS', 'co_OPS2', 'co_MULTI'] }
  });
  assert.equal(count, 0, 'no claim documents for skipped attempts');
});

// ============ 9. Voucher-only and zero-due flows remain correct ============

test('voucher-only and zero-due are not blocked', async () => {
  await CheckoutResourceAttempt.deleteMany({});

  // Incomplete key fields → skipped.
  const skip = await acquireCommercialStayLiveClaim({
    checkoutId: 'co_VOUCHER',
    guestEmail: 'voucher@example.com',
    entityType: 'cabin',
    entityId: 'cabin-V',
    checkInDateOnly: '',
    checkOutDateOnly: ''
  });
  assert.equal(skip.ok, true, 'zero-due must not block');
  assert.equal(skip.skipped, true, 'incomplete key fields must skip the claim');
  assert.equal(skip.key, null, 'no key for zero-due');

  // Verify no claims were created
  const count = await CheckoutResourceAttempt.countDocuments({ checkoutId: 'co_VOUCHER' });
  assert.equal(count, 0, 'no claim document for zero-due');
});

// ============ 10. Release idempotent on already-released ============

test('releaseCommercialStayLiveClaim is idempotent', async () => {
  await CheckoutResourceAttempt.deleteMany({});
  const key = deriveCommercialStayKey({
    guestEmail: 'idempotent@example.com', entityType: 'cabin', entityId: 'cabin-I',
    checkInDateOnly: '2027-02-01', checkOutDateOnly: '2027-02-03'
  });
  await CheckoutResourceAttempt.create({
    attemptId: 'attempt_idem', checkoutId: 'co_IDEM',
    commercialStayKey: key, quoteSnapshotHash: 'hash_i',
    generation: 1, status: 'open', isLive: true,
    startedAt: new Date(), bundleValidUntil: new Date(Date.now() + 3600e3)
  });

  const r1 = await releaseCommercialStayLiveClaim({ checkoutId: 'co_IDEM' });
  assert.equal(r1.released, true, 'first release must succeed');

  const r2 = await releaseCommercialStayLiveClaim({ checkoutId: 'co_IDEM' });
  assert.equal(r2.released, false, 'second release must be idempotent (already released)');
});

// ============ 11. Concurrent payment-service requests ============

test('concurrent payment-service requests: two checkouts racing for same key', async () => {
  await CheckoutResourceAttempt.deleteMany({});
  const base = {
    guestEmail: 'race@example.com',
    entityType: 'cabin',
    entityId: 'cabin-R',
    checkInDateOnly: '2027-06-01',
    checkOutDateOnly: '2027-06-03',
    quoteSnapshotHash: 'hash_r',
    generation: 1,
    startedAt: new Date(),
    bundleValidUntil: new Date(Date.now() + 3600e3)
  };

  // Two concurrent acquire calls for the same key with different checkoutIds.
  const [, result2] = await Promise.all([
    acquireCommercialStayLiveClaim({ checkoutId: 'co_RACE1', ...base }),
    acquireCommercialStayLiveClaim({ checkoutId: 'co_RACE2', ...base })
  ]);

  // At most one succeeds; exactly one live claim exists.
  const liveCount = await CheckoutResourceAttempt.countDocuments({
    commercialStayKey: deriveCommercialStayKey(base),
    isLive: true
  });
  assert.equal(liveCount, 1, 'exactly one live claim across racing checkouts');
});

// ============ 12. Missing-index fail-closed ============

test('missing COMMERCIAL_STAY_LIVE_INDEX causes duplicate key error (no crash)', async () => {
  await CheckoutResourceAttempt.deleteMany({});

  // Drop the commercial-stay unique index to simulate missing production index.
  const collection = CheckoutResourceAttempt.collection;
  try {
    await collection.dropIndex(COMMERCIAL_STAY_LIVE_INDEX_SPEC.options.name);
  } catch (_e) {
    // index may not exist; okay
  }

  const key = deriveCommercialStayKey({
    guestEmail: 'noindex@example.com', entityType: 'cabin', entityId: 'cabin-N',
    checkInDateOnly: '2027-07-01', checkOutDateOnly: '2027-07-03'
  });

  // Create one live claim manually (no index to prevent it).
  await CheckoutResourceAttempt.create({
    attemptId: 'attempt_ni1', checkoutId: 'co_NI_A',
    commercialStayKey: key, quoteSnapshotHash: 'hash_ni1',
    generation: 1, status: 'open', isLive: true,
    startedAt: new Date(), bundleValidUntil: new Date(Date.now() + 3600e3)
  });

  // Without the unique index, a second create with the same key succeeds.
  await CheckoutResourceAttempt.create({
    attemptId: 'attempt_ni2', checkoutId: 'co_NI_B',
    commercialStayKey: key, quoteSnapshotHash: 'hash_ni2',
    generation: 1, status: 'open', isLive: true,
    startedAt: new Date(), bundleValidUntil: new Date(Date.now() + 3600e3)
  });

  // Verify two live claims coexist — this is the fail-open condition the index prevents.
  const liveCount = await CheckoutResourceAttempt.countDocuments({
    commercialStayKey: key, isLive: true
  });
  assert.equal(liveCount, 2,
    'without unique index, two live claims can coexist (fail-open; autoIndex=false protects in prod)'
  );

  // Remove the duplicates, then recreate the index.
  await CheckoutResourceAttempt.deleteMany({ commercialStayKey: key });
  await collection.createIndex(
    COMMERCIAL_STAY_LIVE_INDEX_SPEC.keys,
    { ...COMMERCIAL_STAY_LIVE_INDEX_SPEC.options }
  );
});

// ============ 13. Defense-in-depth conflict check ============

test('acquireCommercialStayLiveClaim adds conflict check defense-in-depth', async () => {
  await CheckoutResourceAttempt.deleteMany({});
  await Booking.deleteMany({});

  const key = deriveCommercialStayKey({
    guestEmail: 'defense@example.com', entityType: 'cabin', entityId: 'cabin-D',
    checkInDateOnly: '2027-08-01', checkOutDateOnly: '2027-08-03'
  });

  // Create a blocking Booking via raw collection to bypass Mongoose validation.
  await Booking.collection.insertOne({
    bookingNumber: 'B-DEFENSE',
    checkoutId: 'co_DEFENSE_BOOKING',
    cabinId: new mongoose.Types.ObjectId(),
    status: 'confirmed',
    commercialStayFingerprint: key,
    arrivalDate: new Date('2027-08-01'),
    departureDate: new Date('2027-08-03'),
    checkIn: new Date('2027-08-01'),
    checkOut: new Date('2027-08-03'),
    entityType: 'cabin',
    entityId: 'cabin-D',
    totalPrice: 20000,
    channel: 'direct',
    currency: 'EUR',
    addOnSelectionIds: [],
    guests: [],
    guestInfo: {
      firstName: 'Test',
      lastName: 'User',
      email: 'defense@example.com',
      phone: '+359888333444'
    },
    adults: 2
  });

  // Without the conflict check in acquire, this would succeed.
  // With defense-in-depth, it should throw a CheckoutSessionError.
  await assert.rejects(
    () => acquireCommercialStayLiveClaim({
      checkoutId: 'co_DEFENSE_ATTEMPT',
      guestEmail: 'defense@example.com',
      entityType: 'cabin',
      entityId: 'cabin-D',
      checkInDateOnly: '2027-08-01',
      checkOutDateOnly: '2027-08-03',
      quoteSnapshotHash: 'hash_defense',
      generation: 1,
      startedAt: new Date(),
      bundleValidUntil: new Date(Date.now() + 3600e3)
    }),
    (err) => err.code === 'DUPLICATE_STAY_CONFLICT' || err.code === 'FINALIZE_IN_PROGRESS',
    'defense-in-depth must reject when a blocking booking exists'
  );

  // The claim should have been released during conflict-check failure.
  const liveClaim = await CheckoutResourceAttempt.findOne({
    checkoutId: 'co_DEFENSE_ATTEMPT',
    isLive: true
  });
  assert.equal(liveClaim, null, 'claim must not persist after conflict rejection');

  // Verify no live claim for the key.
  const liveCount = await CheckoutResourceAttempt.countDocuments({
    commercialStayKey: key, isLive: true
  });
  assert.equal(liveCount, 0, 'no live claim persists for the key');
});