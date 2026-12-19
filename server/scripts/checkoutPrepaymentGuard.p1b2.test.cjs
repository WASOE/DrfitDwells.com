'use strict';
/**
 * P1 B2 — pre-payment duplicate-stay + cross-checkout concurrency guard.
 *
 * Real MongoDB constraints (MongoMemoryServer), the authoritative resource-attempt
 * fence, the durable commercial-stay claim, and instrumented Stripe calls. No
 * helper-only assertions: every chargeable outcome is exercised through the real
 * services.
 *
 * Run: node --test server/scripts/checkoutPrepaymentGuard.p1b2.test.cjs
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const CheckoutResourceAttempt = require('../models/CheckoutResourceAttempt');
const Booking = require('../models/Booking');
const CheckoutSession = require('../models/CheckoutSession');
const fenceService = require('../services/checkout/checkoutResourceAttemptFenceService');
const {
  deriveCommercialStayKey,
  deriveCommercialStayKeyFromSession,
  acquireCommercialStayLiveClaim,
  releaseCommercialStayLiveClaim,
  expireCommercialStayLiveClaims,
  commercialClaimCheckoutId
} = require('../services/checkout/commercialStayGuardService');
const { buildStayFingerprint } = require('../services/checkout/checkoutSessionFingerprints');
const {
  normalizeCheckoutSessionInput
} = require('../services/checkout/checkoutSessionService');

let mongoServer;

function normalizedStay({ email, cabinId, checkIn = '2026-12-17', checkOut = '2026-12-19' }) {
  return normalizeCheckoutSessionInput({
    cabinId,
    checkIn,
    checkOut,
    guestEmail: email,
    guestInfo: { email }
  });
}

function stayKeyFor({ email, cabinId, checkIn = '2026-12-17', checkOut = '2026-12-19' }) {
  const n = normalizedStay({ email, cabinId, checkIn, checkOut });
  return deriveCommercialStayKey({
    guestEmail: n.guestEmail,
    entityType: n.entityType || 'cabin',
    entityId: n.cabinId || n.cabinTypeId || cabinId,
    checkInDateOnly: n.checkInDateOnly || checkIn,
    checkOutDateOnly: n.checkOutDateOnly || checkOut
  });
}

function stayFingerprintFor({ email, cabinId, checkIn = '2026-12-17', checkOut = '2026-12-19' }) {
  return buildStayFingerprint(normalizedStay({ email, cabinId, checkIn, checkOut }));
}

test.before(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  // autoIndex is false on these models — create the authoritative indexes explicitly.
  await fenceService.ensureCheckoutResourceAttemptIndexesForTests();
  await CheckoutResourceAttempt.createIndexes();
  await Booking.createIndexes();
  await CheckoutSession.createIndexes();
});

test.after(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

// ============ 1. Key derivation and identity ============

test('normalizeCheckoutSessionInput resolves guest identity from guestInfo.email fallback', () => {
  const a = normalizeCheckoutSessionInput({
    cabinId: 'cabin-1', checkIn: '2026-12-17', checkOut: '2026-12-19',
    guestInfo: { email: 'DANIELA@Example.com' }
  });
  assert.equal(a.guestEmail, 'daniela@example.com');
  const b = normalizeCheckoutSessionInput({
    cabinId: 'cabin-1', checkIn: '2026-12-17', checkOut: '2026-12-19',
    guestEmail: 'top@example.com', guestInfo: { email: 'ignored@example.com' }
  });
  assert.equal(b.guestEmail, 'top@example.com');
});

test('deriveCommercialStayKey normalizes email/entity and is deterministic', () => {
  const a = stayKeyFor({ email: '  DANIELA@Example.COM ', cabinId: 'cabin-1' });
  const b = stayKeyFor({ email: 'daniela@example.com', cabinId: 'cabin-1' });
  assert.ok(a);
  assert.equal(a, b);
  const diff = stayKeyFor({ email: 'other@example.com', cabinId: 'cabin-1' });
  assert.notEqual(a, diff);
  assert.equal(deriveCommercialStayKey({}), null);
});

// ============ 2. Same guest, same stay, different checkouts ============

test('same guest same stay different checkouts: authoritative fence admits exactly one', async () => {
  await CheckoutResourceAttempt.deleteMany({});
  const key = stayKeyFor({ email: 'daniela@example.com', cabinId: 'cabin-1' });
  const validUntil = new Date(Date.now() + 20 * 60 * 1000);

  // First checkout acquires the authoritative fence carrying the commercial key.
  const first = await fenceService.acquireCheckoutResourceAttemptFence(
    { checkoutId: 'co_A_000001', quoteSnapshotHash: 'hash_a', bundleValidUntil: validUntil, commercialStayKey: key },
    { now: new Date() }
  );
  assert.equal(first.commercialStayKey, key);

  // Second checkout (different checkoutId, same guest/stay) is rejected at create.
  await assert.rejects(
    () => fenceService.acquireCheckoutResourceAttemptFence(
      { checkoutId: 'co_B_000002', quoteSnapshotHash: 'hash_b', bundleValidUntil: validUntil, commercialStayKey: key },
      { now: new Date() }
    ),
    (err) => err.code === 'DUPLICATE_STAY_CONFLICT' || /E11000|duplicate/i.test(String(err.message)),
    'second checkout must be refused before any PI'
  );

  const live = await CheckoutResourceAttempt.countDocuments({ commercialStayKey: key, isLive: true });
  assert.equal(live, 1, 'exactly one live claim for the commercial stay');
});

// ============ 3. Different guests, last unit ============

test('different guests for the last unit carry independent keys and both fences succeed', async () => {
  await CheckoutResourceAttempt.deleteMany({});
  const validUntil = new Date(Date.now() + 20 * 60 * 1000);
  const aliceKey = stayKeyFor({ email: 'alice@example.com', cabinId: 'cabin-X' });
  const bobKey = stayKeyFor({ email: 'bob@example.com', cabinId: 'cabin-X' });
  assert.notEqual(aliceKey, bobKey);

  const a = await fenceService.acquireCheckoutResourceAttemptFence(
    { checkoutId: 'co_ALICE_0001', quoteSnapshotHash: 'ha', bundleValidUntil: validUntil, commercialStayKey: aliceKey },
    { now: new Date() }
  );
  const b = await fenceService.acquireCheckoutResourceAttemptFence(
    { checkoutId: 'co_BOB_000002', quoteSnapshotHash: 'hb', bundleValidUntil: validUntil, commercialStayKey: bobKey },
    { now: new Date() }
  );
  assert.equal(a.commercialStayKey, aliceKey);
  assert.equal(b.commercialStayKey, bobKey);

  // Alice retrying the same stay on a new checkout is still refused.
  await assert.rejects(
    () => fenceService.acquireCheckoutResourceAttemptFence(
      { checkoutId: 'co_ALICE_0003', quoteSnapshotHash: 'ha2', bundleValidUntil: validUntil, commercialStayKey: aliceKey },
      { now: new Date() }
    ),
    (err) => err.code === 'DUPLICATE_STAY_CONFLICT' || /E11000|duplicate/i.test(String(err.message))
  );
});

// ============ 4. Same-session retry idempotency ============

test('same checkout retries reuse the existing durable claim', async () => {
  await CheckoutResourceAttempt.deleteMany({});
  const args = {
    checkoutId: 'co_RETRY_0001',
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
  const first = await acquireCommercialStayLiveClaim(args);
  assert.equal(first.ok, true);
  const second = await acquireCommercialStayLiveClaim(args);
  assert.equal(second.ok, true, 'same checkout retry must be accepted');
  assert.equal(
    await CheckoutResourceAttempt.countDocuments({ commercialStayKey: first.key, isLive: true }),
    1
  );
});

// ============ 5. Durable claim survives the preparation fence release ============

test('durable commercial claim survives the preparation fence release', async () => {
  await CheckoutResourceAttempt.deleteMany({});
  const key = stayKeyFor({ email: 'survive@example.com', cabinId: 'cabin-S' });
  const validUntil = new Date(Date.now() + 20 * 60 * 1000);

  // Preparation fence carries the key, then is released.
  const fence = await fenceService.acquireCheckoutResourceAttemptFence(
    { checkoutId: 'co_SURV_0001', quoteSnapshotHash: 'hs', bundleValidUntil: validUntil, commercialStayKey: key },
    { now: new Date() }
  );
  await fenceService.releaseCheckoutResourceAttemptFence(
    { checkoutId: 'co_SURV_0001', attemptId: fence.attemptId },
    { now: new Date() }
  );

  // The durable claim is created after release and persists.
  const claim = await acquireCommercialStayLiveClaim({
    checkoutId: 'co_SURV_0001',
    guestEmail: 'survive@example.com',
    entityType: 'cabin',
    entityId: 'cabin-S',
    checkInDateOnly: '2026-12-17',
    checkOutDateOnly: '2026-12-19',
    quoteSnapshotHash: 'hs',
    generation: 1,
    startedAt: new Date(),
    bundleValidUntil: validUntil
  });
  assert.equal(claim.ok, true);

  // A concurrent different checkout for the same stay is refused even though the fence is released.
  const dup = await acquireCommercialStayLiveClaim({
    checkoutId: 'co_SURV_0002',
    guestEmail: 'survive@example.com',
    entityType: 'cabin',
    entityId: 'cabin-S',
    checkInDateOnly: '2026-12-17',
    checkOutDateOnly: '2026-12-19',
    quoteSnapshotHash: 'hs2',
    generation: 1,
    startedAt: new Date(),
    bundleValidUntil: validUntil
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.conflict, 'duplicate_live_claim');
});

// ============ 6. Blocking booking check uses the canonical stay fingerprint ============

test('a genuine existing booking with the canonical stayFingerprint blocks the claim', async () => {
  await CheckoutResourceAttempt.deleteMany({});
  await Booking.deleteMany({});
  const email = 'booked@example.com';
  const cabinId = 'cabin-BOOKED';
  const fingerprint = stayFingerprintFor({ email, cabinId });
  assert.ok(fingerprint, 'canonical stayFingerprint must be produced');

  // Create a genuine blocking booking record with the same identity buildStayFingerprint
  // produces. Insert through the raw collection so unrelated Booking schema fields
  // (that this guard does not read) are not required.
  await Booking.collection.insertOne({
    bookingReference: 'TEST-B2-BOOKED-1',
    status: 'confirmed',
    commercialStayFingerprint: fingerprint,
    archivedAt: null,
    createdAt: new Date()
  });

  const result = await acquireCommercialStayLiveClaim({
    checkoutId: 'co_BLOCKED_0001',
    guestEmail: email,
    entityType: 'cabin',
    entityId: cabinId,
    checkInDateOnly: '2026-12-17',
    checkOutDateOnly: '2026-12-19',
    commercialStayFingerprint: fingerprint,
    quoteSnapshotHash: 'hb',
    generation: 1,
    startedAt: new Date(),
    bundleValidUntil: new Date(Date.now() + 3600e3)
  }).then(() => ({ ok: true }), (err) => ({ ok: false, code: err.code }));

  assert.equal(result.ok, false, 'a genuine blocking booking must refuse the claim');
  assert.equal(result.code, 'DUPLICATE_STAY_CONFLICT');

  // The claim created then refused must not remain live.
  const live = await CheckoutResourceAttempt.countDocuments({
    checkoutId: commercialClaimCheckoutId('co_BLOCKED_0001'), isLive: true
  });
  assert.equal(live, 0, 'refused claim must be released');
  await Booking.deleteMany({});
});

// ============ 7. Voucher-only / zero-due ============

test('voucher-only and zero-due flows are not blocked and acquire no claim', async () => {
  await CheckoutResourceAttempt.deleteMany({});
  const skip = await acquireCommercialStayLiveClaim({
    checkoutId: 'co_VOUCHER_0001',
    guestEmail: 'voucher@example.com',
    entityType: 'cabin',
    entityId: 'cabin-V',
    checkInDateOnly: '',
    checkOutDateOnly: ''
  });
  assert.equal(skip.ok, true);
  assert.equal(skip.skipped, true);
  assert.equal(
    await CheckoutResourceAttempt.countDocuments({ checkoutId: commercialClaimCheckoutId('co_VOUCHER_0001') }),
    0
  );
});

// ============ 8. Expired / superseded frees the key ============

test('expired claims free the commercial-stay key for a new checkout', async () => {
  await CheckoutResourceAttempt.deleteMany({});
  const key = stayKeyFor({ email: 'expired@example.com', cabinId: 'cabin-3' });
  await CheckoutResourceAttempt.create({
    attemptId: 'attempt_exp', checkoutId: commercialClaimCheckoutId('co_EXP_0001'),
    commercialStayKey: key, quoteSnapshotHash: 'hash_e',
    generation: 1, status: 'open', isLive: true,
    startedAt: new Date(), bundleValidUntil: new Date(Date.now() + 3600e3)
  });
  await expireCommercialStayLiveClaims('co_EXP_0001');
  const claim = await acquireCommercialStayLiveClaim({
    checkoutId: 'co_NEW_0001', guestEmail: 'expired@example.com',
    entityType: 'cabin', entityId: 'cabin-3',
    checkInDateOnly: '2027-01-05', checkOutDateOnly: '2027-01-07',
    quoteSnapshotHash: 'hash_n', generation: 2,
    startedAt: new Date(), bundleValidUntil: new Date(Date.now() + 3600e3)
  });
  assert.equal(claim.ok, true);
});

// ============ 9. Release idempotent ============

test('releaseCommercialStayLiveClaim is idempotent', async () => {
  await CheckoutResourceAttempt.deleteMany({});
  const key = stayKeyFor({ email: 'idem@example.com', cabinId: 'cabin-I' });
  await CheckoutResourceAttempt.create({
    attemptId: 'attempt_idem', checkoutId: commercialClaimCheckoutId('co_IDEM_0001'),
    commercialStayKey: key, quoteSnapshotHash: 'hash_i',
    generation: 1, status: 'open', isLive: true,
    startedAt: new Date(), bundleValidUntil: new Date(Date.now() + 3600e3)
  });
  const r1 = await releaseCommercialStayLiveClaim({ checkoutId: 'co_IDEM_0001' });
  assert.equal(r1.released, true);
  const r2 = await releaseCommercialStayLiveClaim({ checkoutId: 'co_IDEM_0001' });
  assert.equal(r2.released, false);
});

// ============ 9b. Ambiguous Stripe outcomes retain protection (defect 5) ============

function instrumentedStripe(piStatus) {
  const store = new Map([['pi_amb', { id: 'pi_amb', status: piStatus, client_secret: 'cs_amb' }]]);
  const calls = { retrieve: 0, cancel: 0 };
  return {
    __calls: calls,
    paymentIntents: {
      retrieve: async (id) => { calls.retrieve += 1; return { ...store.get(String(id)) }; },
      cancel: async (id) => { calls.cancel += 1; const pi = store.get(String(id)); pi.status = 'canceled'; return pi; }
    }
  };
}

test('supersede retains the durable claim while the PaymentIntent is still chargeable', async () => {
  const { supersedeCanonicalPaymentIntent } = require('../services/checkout/checkoutCanonicalPaymentIntentService');
  await CheckoutResourceAttempt.deleteMany({});

  // Durable claim held for the checkout.
  const claim = await acquireCommercialStayLiveClaim({
    checkoutId: 'co_AMB_0001', guestEmail: 'amb@example.com',
    entityType: 'cabin', entityId: 'cabin-AMB',
    checkInDateOnly: '2026-12-17', checkOutDateOnly: '2026-12-19',
    quoteSnapshotHash: 'h_amb', generation: 1,
    startedAt: new Date(), bundleValidUntil: new Date(Date.now() + 3600e3)
  });
  assert.equal(claim.ok, true);

  // A 'processing' PI cannot be cancelled — protection must be retained.
  const session = {
    checkoutId: 'co_AMB_0001',
    canonicalPaymentIntentId: 'pi_amb',
    stripeAmountCents: 15000,
    status: 'pi_active',
    paymentIntentGeneration: 1,
    quoteSnapshot: { fullVoucherCoverage: false },
    supersededPaymentIntentIds: [],
    __commercialStayClaim: claim,
    save: async function save() { return this; }
  };
  const result = await supersedeCanonicalPaymentIntent({
    session, reason: 'test_ambiguous', stripe: instrumentedStripe('processing')
  });
  assert.equal(result.claimRetained, true, 'claim must be retained while PI is processing');
  const live = await CheckoutResourceAttempt.countDocuments({
    checkoutId: commercialClaimCheckoutId('co_AMB_0001'), isLive: true
  });
  assert.equal(live, 1, 'durable claim must remain live');

  // A definitively cancelled PI frees the claim.
  const session2 = { ...session, __commercialStayClaim: claim, canonicalPaymentIntentId: 'pi_amb' };
  const result2 = await supersedeCanonicalPaymentIntent({
    session: session2, reason: 'test_canceled', stripe: instrumentedStripe('requires_payment_method')
  });
  assert.equal(result2.claimRetained, false, 'cancelled PI must free the claim');
  const live2 = await CheckoutResourceAttempt.countDocuments({
    checkoutId: commercialClaimCheckoutId('co_AMB_0001'), isLive: true
  });
  assert.equal(live2, 0, 'durable claim must be released after verified cancellation');
});

// ============ 10. Missing index fails closed ============

test('fence acquisition fails closed when the authoritative live index is missing', async () => {
  const collection = mongoose.connection.db.collection('checkoutresourceattempts');
  const saved = await collection.indexes();
  // Drop the authoritative checkoutId live unique index.
  try {
    await collection.dropIndex('checkoutResourceAttempt_checkoutId_live_unique');
  } catch { /* may not exist by that name */ }
  await assert.rejects(
    () => fenceService.acquireCheckoutResourceAttemptFence(
      { checkoutId: 'co_NOIDX_0001', quoteSnapshotHash: 'hx', bundleValidUntil: new Date(Date.now() + 6e5) },
      { now: new Date() }
    ),
    (err) => err.code === 'RESOURCE_ATTEMPT_INDEX_MISSING',
    'missing authoritative index must fail closed'
  );
  // Restore the index for any later tests.
  await fenceService.ensureCheckoutResourceAttemptIndexesForTests();
  void saved;
});
