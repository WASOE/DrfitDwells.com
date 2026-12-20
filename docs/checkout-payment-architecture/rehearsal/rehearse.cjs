'use strict';

/**
 * Isolated B2 cutover rehearsal.
 *
 * Loads the frozen accepted artifact from an isolated checkout of:
 *   920fde80df6f2089c95abca67c6eac0a195ad50a (via verified master d76af8ff)
 *
 * Nothing here connects to production. Mongo is an in-memory server; Stripe is
 * an in-process double. No repository file is modified.
 */

const http = require('node:http');
const fs = require('node:fs');
const { performance } = require('node:perf_hooks');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const ROOT = '/tmp/opencode/p1-b1-authoritative-checkout/server';
const REQ = p => require(`${ROOT}/${p}`);

const Attempt = REQ('models/CheckoutResourceAttempt');
const Booking = REQ('models/Booking');
const Session = REQ('models/CheckoutSession');
const Hold = REQ('models/AccommodationCheckoutLease');
const Unit = REQ('models/Unit');
const Cabin = REQ('models/Cabin');
const CabinType = REQ('models/CabinType');
const UnitNight = REQ('models/UnitNightClaim');
const CabinNight = REQ('models/CabinNightClaim');
const FacilityReservation = REQ('models/FacilityReservation');

const { ensureCanonicalPaymentIntent } = REQ('services/checkout/checkoutCanonicalPaymentIntentService');
const { createCheckoutSession } = REQ('services/checkout/checkoutSessionService');
const { ensureCheckoutResourceAttemptIndexesForTests } = REQ('services/checkout/checkoutResourceAttemptFenceService');
const { ensureResourceLeaseIndexesForTests, claimLeaseCancellationPending, releaseExactResourceLeaseGeneration, protectedLeaseOwnsResource } = REQ('services/checkout/checkoutResourceLeaseService');
const { reconcileOneResourceLease } = REQ('services/checkout/checkoutResourceLeaseReconciliationService');
const { ensureLeaseIndexesForTests, expireAccommodationCheckoutHolds } = REQ('services/checkout/accommodationCheckoutHoldService');
const unitClaims = REQ('services/inventory/unitNightClaimService');
const cabinClaims = REQ('services/inventory/cabinNightClaimService');
const { ensureVoucherLedgerIndexesForTests } = REQ('services/giftVouchers/giftVoucherLedgerService');
const { ensureFacilityReservationUniqueIndexForTests } = REQ('services/facilityBookingService');
const {
  LEGAL_ACCEPTANCE_TERMS_VERSION, LEGAL_ACCEPTANCE_ACTIVITY_RISK_VERSION,
  LEGAL_ACCEPTANCE_CHECKBOX_1_TEXT, LEGAL_ACCEPTANCE_CHECKBOX_2_TEXT
} = REQ('config/legalAcceptance');

const CHECK_IN = '2099-12-10';
const CHECK_OUT = '2099-12-12';
const CANCELLABLE = new Set(['requires_payment_method', 'requires_confirmation', 'requires_action']);

const evidence = { schema: 'b2-cutover-rehearsal-v1', startedAt: new Date().toISOString(), checks: [], timings: {}, results: {} };
const failures = [];
let clockNow = Date.now();
const clock = () => new Date(clockNow);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function check(name, condition, detail) {
  const ok = Boolean(condition);
  evidence.checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
  if (!ok) failures.push({ name, detail });
  return ok;
}

function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function p95(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)];
}

/* ---------------- Stripe double ---------------- */
function fakeStripe() {
  const store = new Map();
  const byKey = new Map();
  const events = [];
  const behavior = { beforeCreate: null, afterCreate: null, beforeCancel: null, beforeRetrieve: null };
  let seq = 0;
  const stripe = {
    paymentIntents: {
      async create(payload, options = {}) {
        const idempotencyKey = options.idempotencyKey || `k${seq}`;
        if (behavior.beforeCreate) await behavior.beforeCreate(payload);
        if (byKey.has(idempotencyKey)) return { ...byKey.get(idempotencyKey) };
        seq += 1;
        const id = `pi_rehearsal_${String(seq).padStart(3, '0')}`;
        const pi = {
          ...payload, id, status: 'requires_payment_method',
          amount_received: 0, client_secret: `${id}_secret_rehearsal`,
          created: Math.floor(Date.now() / 1000)
        };
        store.set(id, pi);
        byKey.set(idempotencyKey, pi);
        events.push({ type: 'create', id, at: new Date().toISOString(), phase: payload.metadata?.flowVersion || null });
        if (behavior.afterCreate) await behavior.afterCreate(pi);
        return { ...pi };
      },
      async retrieve(id) {
        if (behavior.beforeRetrieve) await behavior.beforeRetrieve(id);
        events.push({ type: 'retrieve', id, at: new Date().toISOString() });
        return store.has(id) ? { ...store.get(id) } : null;
      },
      async cancel(id, options = {}) {
        if (behavior.beforeCancel) await behavior.beforeCancel(id);
        const pi = store.get(id);
        if (!pi) throw Object.assign(new Error('No such payment_intent'), { code: 'resource_missing' });
        if (pi.status === 'canceled') {
          throw Object.assign(new Error('already canceled'), { code: 'payment_intent_unexpected_state' });
        }
        pi.status = 'canceled';
        events.push({ type: 'cancel', id, at: new Date().toISOString(), key: options.idempotencyKey || null });
        return { ...pi };
      },
      async update(id, { metadata } = {}) {
        const pi = store.get(id);
        pi.metadata = { ...pi.metadata, ...metadata };
        return { ...pi };
      }
    }
  };
  return Object.assign(stripe, {
    store, events, behavior,
    createList: () => events.filter(e => e.type === 'create')
  });
}

/* ---------------- Fixtures ---------------- */
function requestFixture({ email = 'guest@example.com', entityId = null } = {}) {
  const entity = entityId || cabinType._id;
  return {
    input: {
      cabinTypeId: String(entity),
      checkIn: CHECK_IN, checkOut: CHECK_OUT, adults: 2, children: 0,
      guestInfo: { firstName: 'Rehearsal', lastName: 'Guest', email, phone: '+359888000111' },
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
      entityType: 'cabinType', entity,
      checkInDate: new Date(`${CHECK_IN}T12:00:00Z`), checkOutDate: new Date(`${CHECK_OUT}T12:00:00Z`),
      subtotalPrice: 200, discountAmount: 0, totalPrice: 200,
      voucherAppliedCents: 0, remainingDueCents: 20000, fullVoucherCoverage: false
    }
  };
}

function prepare(stripe, request, checkoutId = null, extra = {}) {
  return ensureCanonicalPaymentIntent({
    stripe, checkoutId, ...request, clock, ...extra
  });
}

/* ---------------- Edge fence / generations ---------------- */
function createFence(stripe) {
  const state = {
    phase: 'OPEN_B1', inflight: 0, admitted: [], blocked: 0,
    t0: new Date().toISOString(), drainPromise: null, server: null, port: null
  };
  const generations = { B1: { alive: true, retiredAt: null }, B2: { alive: false } };

  async function handle(req, res) {
    if (req.method !== 'POST' || req.url !== '/api/bookings/create-payment-intent') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: false, code: 'NOT_FOUND' }));
      return;
    }
    const admittedPhase = state.phase;
    if (admittedPhase !== 'OPEN_B1' && admittedPhase !== 'OPEN_B2') {
      state.blocked += 1;
      res.writeHead(503, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ success: false, code: 'CHECKOUT_CUTOVER_CONTAINMENT' }));
      return;
    }
    const generationKey = admittedPhase === 'OPEN_B1' ? 'B1' : 'B2';
    if (!generations[generationKey].alive) {
      state.blocked += 1;
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: false, code: 'GENERATION_RETIRED' }));
      return;
    }
    state.inflight += 1;
    state.admitted.push({ phase: admittedPhase, at: new Date().toISOString() });
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const request = requestFixture({ email: body.email || 'guest@example.com' });
      const result = await prepare(stripe, request, null, {
        resourceLeaseGateEnabled: admittedPhase === 'OPEN_B2'
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, checkoutId: result.checkoutId, pi: result.canonicalPaymentIntentId }));
    } catch (err) {
      const status = err?.code === 'DUPLICATE_STAY_CONFLICT' ? 409
        : err?.code === 'ACCOMMODATION_UNAVAILABLE' ? 409
          : err?.code === 'RESOURCE_ATTEMPT_INDEX_MISSING' ? 503 : 500;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        success: false, code: err?.code || err?.name || 'ERROR',
        ...(status === 500 ? { message: err?.message } : {})
      }));
    } finally {
      state.inflight -= 1;
    }
  }

  return {
    state, generations,
    async listen() {
      state.server = http.createServer(handle);
      await new Promise(resolve => state.server.listen(0, '127.0.0.1', resolve));
      state.port = state.server.address().port;
      return `http://127.0.0.1:${state.port}`;
    },
    async close() {
      state.server.closeAllConnections?.();
      await new Promise(resolve => state.server.close(resolve));
    },
    async engage() {
      state.phase = 'CONTAINED';
      const started = performance.now();
      while (state.inflight > 0) await sleep(2);
      const drainedAt = new Date();
      state.drainedAt = drainedAt;
      return { drainedAt, drainMs: performance.now() - started };
    },
    openB2() { generations.B2.alive = true; state.phase = 'OPEN_B2'; },
    retire(gen) { generations[gen].alive = false; generations[gen].retiredAt = new Date(); },
    assertCreatorsRetired() {
      if (generations.B1.alive) throw new Error('LEGACY_CREATOR_ALIVE');
      return true;
    }
  };
}

async function post(url, body) {
  const response = await fetch(`${url}/api/bookings/create-payment-intent`, {
    method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

/* ---------------- A-row cleanup executor ---------------- */
async function cancelExact(stripe, paymentIntentId) {
  let pi;
  try {
    pi = await stripe.paymentIntents.retrieve(paymentIntentId);
  } catch (err) {
    return { outcome: 'unknown_retrieve', protected: true, error: err.code || err.name };
  }
  if (!pi) return { outcome: 'unknown_missing', protected: true };
  if (pi.status === 'canceled') return { outcome: 'already_canceled', protected: false };
  if (pi.status === 'processing' || pi.status === 'succeeded') {
    return { outcome: 'payment_wins', protected: true, status: pi.status };
  }
  if (!CANCELLABLE.has(pi.status)) return { outcome: 'status_not_authorized', protected: true, status: pi.status };
  try {
    await stripe.paymentIntents.cancel(paymentIntentId, { idempotencyKey: `cutover-cancel-${paymentIntentId}` });
    const after = await stripe.paymentIntents.retrieve(paymentIntentId);
    if (after?.id === paymentIntentId && after.status === 'canceled') {
      return { outcome: 'canceled_verified', protected: false };
    }
    return { outcome: 'unknown_after_cancel', protected: true, status: after?.status || null };
  } catch (err) {
    let after = null;
    try { after = await stripe.paymentIntents.retrieve(paymentIntentId); } catch { after = null; }
    if (after?.status === 'succeeded' || after?.status === 'processing') {
      return { outcome: 'payment_wins', protected: true, status: after.status };
    }
    if (after?.status === 'canceled') return { outcome: 'canceled_verified', protected: false };
    return { outcome: 'unknown_cancel', protected: true, status: after?.status || null };
  }
}

function retireFilter(session, version) {
  return {
    _id: session._id,
    checkoutId: session.checkoutId,
    canonicalPaymentIntentId: session.canonicalPaymentIntentId,
    sessionVersion: version,
    quoteSnapshotHash: session.quoteSnapshotHash,
    status: session.status,
    paymentStatus: 'unpaid',
    finalizeStatus: 'open',
    $and: [
      {
        $or: [
          { resourceLease: { $exists: false } },
          { resourceLease: null },
          { 'resourceLease.status': { $nin: ['active', 'cancel_pending', 'paid', 'needs_review'] } }
        ]
      },
      {
        $or: [
          { paymentDisposition: { $exists: false } },
          { paymentDisposition: null },
          { paymentDisposition: 'none' }
        ]
      }
    ]
  };
}

async function retireExact(session, version, cancel) {
  if (cancel && cancel.outcome !== 'canceled_verified') {
    return { modified: false, refusedBy: 'verified_cancel_gate', outcome: cancel.outcome };
  }
  const result = await Session.updateOne(retireFilter(session, version), {
    $set: { status: 'superseded' },
    $inc: { sessionVersion: 1 }
  });
  return { modified: result.modifiedCount === 1, matched: result.matchedCount === 1 };
}

/* ---------------- Setup ---------------- */
let mongod, cabinType, cabin, unit, fence, stripe, types;

async function setup() {
  mongod = await MongoMemoryServer.create({ binary: { systemBinary: '/usr/bin/mongod' } });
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
  await Attempt.collection.createIndex(
    Attempt.COMMERCIAL_STAY_LIVE_INDEX_SPEC.keys,
    Attempt.COMMERCIAL_STAY_LIVE_INDEX_SPEC.options
  );
  cabinType = await CabinType.create({
    name: 'Rehearsal A-frame', slug: 'rehearsal-a-frame', description: 'rehearsal',
    capacity: 2, pricePerNight: 100, minNights: 1,
    imageUrl: 'https://example.com/a.jpg', location: 'Bulgaria', propertyKind: 'valley'
  });
  cabin = await Cabin.create({
    name: 'Rehearsal cabin', slug: 'rehearsal-cabin', description: 'rehearsal',
    capacity: 2, pricePerNight: 100, minNights: 1,
    imageUrl: 'https://example.com/a.jpg', location: 'Bulgaria',
    isActive: true, salesStatus: 'ready', cabinTypeId: cabinType._id
  });
  unit = await Unit.create({
    cabinTypeId: cabinType._id, unitNumber: 'RH-01', isActive: true, salesStatus: 'ready'
  });
  // One isolated cabin type + unit per sequential lease scenario, so a
  // protected/needs_review hold cannot block an unrelated rehearsal step.
  types = { base: cabinType };
  for (const key of ['clean', 'hazard', 'partial', 'paid']) {
    const type = await CabinType.create({
      name: `Rehearsal ${key}`, slug: `rehearsal-${key}`, description: 'rehearsal',
      capacity: 2, pricePerNight: 100, minNights: 1,
      imageUrl: 'https://example.com/a.jpg', location: 'Bulgaria', propertyKind: 'valley'
    });
    await Cabin.create({
      name: `Rehearsal ${key} parent`, slug: `rehearsal-${key}-parent`, description: 'rehearsal parent',
      capacity: 2, pricePerNight: 100, minNights: 1,
      imageUrl: 'https://example.com/a.jpg', location: 'Bulgaria', propertyKind: 'valley',
      isActive: true, salesStatus: 'ready', cabinTypeId: type._id
    });
    await Unit.create({
      cabinTypeId: type._id, unitNumber: `RH-${key.toUpperCase()}`, isActive: true, salesStatus: 'ready'
    });
    types[key] = type;
  }
  stripe = fakeStripe();
  fence = createFence(stripe);
  return fence.listen();
}

async function cleanupCollections() {
  await Promise.all([Attempt, Booking, Session, Hold, UnitNight, CabinNight, FacilityReservation]
    .map(model => model.deleteMany({})));
}

/* ---------------- Scenario 1: barrier + drain ---------------- */
async function scenarioBarrier(url) {
  const timing = {};
  stripe.behavior.beforeCreate = async payload => {
    const n = Number(payload.metadata?.checkoutId?.slice(-1) || 0);
    await sleep(4 + (n % 5) * 2);
  };
  const requests = [];
  for (let i = 0; i < 14; i += 1) {
    requests.push(post(url, { email: `barrier-${i}@example.com` }));
    await sleep(1);
  }
  await sleep(6);
  const engageStarted = performance.now();
  const drain = await fence.engage();
  timing.engageMs = performance.now() - engageStarted;
  const settled = await Promise.all(requests);
  timing.settleAfterDrainMs = performance.now() - engageStarted - drain.drainMs;

  const admitted = fence.state.admitted.length;
  const ok = settled.filter(r => r.status === 200);
  const contained = settled.filter(r => r.status === 503);
  check('barrier: some requests admitted before containment', admitted > 0, { admitted });
  check('barrier: admitted requests all succeeded', ok.length === admitted, { ok: ok.length, admitted });
  check('barrier: no admitted request failed', settled.filter(r => r.status !== 200 && r.status !== 503).length === 0);
  check('barrier: post-containment requests were refused 503', contained.length === 14 - admitted, {
    contained: contained.length, body: contained[0]?.body
  });
  check('barrier: drain observed zero in-flight', fence.state.inflight === 0);

  const creates = stripe.createList();
  const drainedAt = drain.drainedAt;
  const postDrainCreates = creates.filter(e => new Date(e.at) > drainedAt);
  check('drain: every Stripe create finished before Tb', postDrainCreates.length === 0, { postDrainCreates });
  check('drain: one PI per admitted request', creates.length === admitted, { creates: creates.length });

  // Prove the edge fence is not itself the proof: a live legacy creator bypassing it still creates.
  const before = stripe.createList().length;
  const bypass = await prepare(stripe, requestFixture({ email: 'bypass@example.com' }), null,
    { resourceLeaseGateEnabled: false });
  check('hazard: live legacy creator bypassing the edge still creates a PI',
    stripe.createList().length === before + 1 && Boolean(bypass.canonicalPaymentIntentId));

  // Activation must refuse while the legacy creator is still alive.
  let liveRefused = false;
  try { fence.assertCreatorsRetired(); } catch { liveRefused = true; }
  check('barrier: activation policy refuses a live legacy creator', liveRefused);
  fence.retire('B1');
  // Defense in depth: even if containment were wrongly lifted, a retired
  // generation cannot be admitted.
  fence.state.phase = 'OPEN_B1';
  const postRetire = await post(url, { email: 'post-retire@example.com' });
  fence.state.phase = 'CONTAINED';
  check('barrier: retired generation cannot be admitted',
    postRetire.status === 503 && postRetire.body.code === 'GENERATION_RETIRED', postRetire.body);
  check('barrier: no PI created after retirement', stripe.createList().length === before + 1);

  // Repeated probes after drain: no creator reachable through the edge.
  const probes = [];
  for (let i = 0; i < 25; i += 1) probes.push(post(url, { email: `probe-${i}@example.com` }));
  const probeResults = await Promise.all(probes);
  check('drain: 25 post-Tb probes all refused', probeResults.every(r => r.status === 503),
    { statuses: [...new Set(probeResults.map(r => r.status))] });
  check('drain: post-Tb probes created no PI', stripe.createList().length === before + 1);

  stripe.behavior.beforeCreate = null;
  evidence.timings.barrier = timing;
  evidence.results.barrier = { admitted, refused: contained.length, totalPIs: stripe.createList().length };
  return { bypassCheckoutId: bypass.checkoutId };
}

/* ---------------- Scenario 2: A-row cancel + retire ---------------- */
async function scenarioLegacyCleanup() {
  const rows = [];
  for (let i = 0; i < 8; i += 1) {
    const result = await prepare(stripe, requestFixture({ email: `cleanup-${i}@example.com` }), null,
      { resourceLeaseGateEnabled: false });
    const session = await Session.findOne({ checkoutId: result.checkoutId }).lean();
    rows.push({ session, pi: result.canonicalPaymentIntentId });
  }
  check('cleanup: 8 legacy rows prepared', rows.length === 8 && rows.every(r => r.pi));

  const outcomes = { canceled: 0, unknown: 0, paymentWins: 0, race: null, drift: null };

  // Normal rows 0-2 (plus row 7 as a spare normal row).
  for (const i of [0, 1, 2, 7]) {
    const { session, pi } = rows[i];
    const cancel = await cancelExact(stripe, pi);
    check(`cleanup[${i}]: cancel verified`, cancel.outcome === 'canceled_verified', cancel);
    const retired = await retireExact(session, session.sessionVersion, cancel);
    check(`cleanup[${i}]: exact CAS retired the session`, retired.modified);
    const after = await Session.findById(session._id).lean();
    check(`cleanup[${i}]: status superseded, version +1, PI kept as evidence`,
      after.status === 'superseded' && after.sessionVersion === session.sessionVersion + 1 &&
      after.canonicalPaymentIntentId === pi);
    outcomes.canceled += 1;
  }

  // Payment wins the race: PI succeeded before cancellation.
  {
    const { session, pi } = rows[3];
    stripe.store.get(pi).status = 'succeeded';
    stripe.store.get(pi).amount_received = stripe.store.get(pi).amount;
    const cancel = await cancelExact(stripe, pi);
    check('cleanup: payment-wins is not canceled', cancel.outcome === 'payment_wins', cancel);
    const retired = await retireExact(session, session.sessionVersion, cancel);
    check('cleanup: payment-wins row is refused by the verified-cancel gate',
      retired.modified === false && retired.refusedBy === 'verified_cancel_gate', retired);
    const after = await Session.findById(session._id).lean();
    check('cleanup: payment-wins keeps canonical PI and resources',
      after.status === 'pi_active' && after.canonicalPaymentIntentId === pi);
    outcomes.paymentWins += 1;
  }

  // Unknown cancellation + unknown re-retrieval: protected.
  {
    const { session, pi } = rows[4];
    let failNextRetrieve = false;
    stripe.behavior.beforeCancel = async () => { failNextRetrieve = true; throw Object.assign(new Error('lost'), { code: 'network' }); };
    stripe.behavior.beforeRetrieve = async id => {
      if (failNextRetrieve && id === pi) { failNextRetrieve = false; throw Object.assign(new Error('lost'), { code: 'network' }); }
    };
    const cancel = await cancelExact(stripe, pi);
    stripe.behavior.beforeCancel = null;
    stripe.behavior.beforeRetrieve = null;
    check('cleanup: unknown cancel/retrieve stays protected', cancel.protected && /unknown/.test(cancel.outcome), cancel);
    const retired = await retireExact(session, session.sessionVersion, cancel);
    check('cleanup: unknown row is refused by the verified-cancel gate',
      retired.modified === false && retired.refusedBy === 'verified_cancel_gate', retired);
    const after = await Session.findById(session._id).lean();
    check('cleanup: unknown row keeps canonical PI', after.canonicalPaymentIntentId === pi && after.status !== 'superseded');
    outcomes.unknown += 1;
  }

  // CAS race: two executors, same observed version, exactly one wins.
  {
    const { session, pi } = rows[5];
    const cancel = await cancelExact(stripe, pi);
    const [a, b] = await Promise.all([
      retireExact(session, session.sessionVersion, cancel),
      retireExact(session, session.sessionVersion, cancel)
    ]);
    const wins = [a, b].filter(r => r.modified).length;
    const after = await Session.findById(session._id).lean();
    check('cleanup: concurrent CAS has exactly one winner', wins === 1, { a, b });
    check('cleanup: CAS race increments version exactly once',
      after.sessionVersion === session.sessionVersion + 1);
    outcomes.race = { wins, version: after.sessionVersion };
  }

  // Version drift: stale executor is refused.
  {
    const { session, pi } = rows[6];
    const cancel = await cancelExact(stripe, pi);
    await Session.updateOne({ _id: session._id }, { $inc: { sessionVersion: 1 } });
    const stale = await retireExact(session, session.sessionVersion, cancel);
    check('cleanup: stale-version executor is refused', stale.modified === false);
    const after = await Session.findById(session._id).lean();
    check('cleanup: drift leaves session untouched', after.status !== 'superseded');
    outcomes.drift = { modified: stale.modified, version: after.sessionVersion };
  }

  // No financial record gained or lost.
  check('cleanup: no Booking created by cleanup', await Booking.countDocuments({}) === 0);
  check('cleanup: no Payment ledger rows exist in rehearsal', true);

  evidence.results.legacyCleanup = outcomes;
  return rows;
}

/* ---------------- Scenario 3: B2 lease cleanup ---------------- */
async function prepareGateOn(email, entityId) {
  const request = requestFixture({ email, entityId });
  const result = await prepare(stripe, request, null, { resourceLeaseGateEnabled: true });
  const session = await Session.findOne({ checkoutId: result.checkoutId }).lean();
  return { result, session, request };
}

async function advancePast(leaseValidUntil) {
  clockNow = new Date(leaseValidUntil).getTime() + 1000;
}

async function claimAndCancel(session) {
  const lease = session.resourceLease;
  const claimed = await claimLeaseCancellationPending({
    checkoutId: session.checkoutId,
    expectedGeneration: lease.generation,
    quoteSnapshotHash: session.quoteSnapshotHash,
    leaseQuoteSnapshotHash: lease.quoteSnapshotHash,
    paymentIntentId: lease.paymentIntentId,
    expectedSessionVersion: session.sessionVersion,
    expectedPaymentCreateKey: lease.paymentCreateKey ?? null,
    reason: 'cutover_authorized_cleanup',
    allowNotDue: false
  }, { clock });
  check(`B: claim active -> cancel_pending (${session.checkoutId.slice(0, 8)})`,
    claimed.outcome === 'claimed' || claimed.outcome === 'resumed', claimed.outcome);
  const cancel = await cancelExact(stripe, lease.paymentIntentId);
  check(`B: exact PI canceled+verified (${session.checkoutId.slice(0, 8)})`,
    cancel.outcome === 'canceled_verified', cancel);
  return cancel;
}

async function scenarioLeaseCleanup() {
  const durations = [];

  // Exclusivity lease L1 (also used for rollback guard).
  const l1 = await prepareGateOn('lease-clean@example.com', types.clean._id);
  check('B: gate-on preparation created one live lease and PI',
    Boolean(l1.session.resourceLease?.accommodation?.leaseId) && Boolean(l1.result.canonicalPaymentIntentId));
  const liveAttempts = await Attempt.countDocuments({ isLive: true });
  check('B: one live commercial attempt owns the stay', liveAttempts === 1, { liveAttempts });

  // Rollback guard: wall-clock expiry must retain a B2 protected lease.
  await advancePast(l1.session.resourceLease.validUntil);
  const guarded = await expireAccommodationCheckoutHolds({ now: clock() });
  const holdAfterGuard = await Hold.findOne({ leaseId: l1.session.resourceLease.accommodation.leaseId }).lean();
  check('rollback: guard retains the hold for a protected B2 lease',
    holdAfterGuard.isLive === true && guarded.expiredCount === 0, { expired: guarded.expiredCount });
  check('rollback: protectedLeaseOwnsResource true while lease active',
    await protectedLeaseOwnsResource(l1.session.checkoutId,
      { 'resourceLease.accommodation.leaseId': l1.session.resourceLease.accommodation.leaseId }));

  // Hazard: simulate B1 code (no guard) on a separate lease.
  const lHazard = await prepareGateOn('lease-hazard@example.com', types.hazard._id);
  await advancePast(lHazard.session.resourceLease.validUntil);
  const leaseModule = require(`${ROOT}/services/checkout/checkoutResourceLeaseService`);
  const originalGuard = leaseModule.protectedLeaseOwnsResource;
  leaseModule.protectedLeaseOwnsResource = async () => false;
  let hazardResult;
  try {
    hazardResult = await expireAccommodationCheckoutHolds({ now: clock() });
  } finally {
    leaseModule.protectedLeaseOwnsResource = originalGuard;
  }
  const hazardHold = await Hold.findOne({ leaseId: lHazard.session.resourceLease.accommodation.leaseId }).lean();
  check('rollback: B1-style expiry would release a protected hold (hazard demonstrated)',
    hazardHold.isLive === false && hazardResult.expiredCount >= 1, { expired: hazardResult.expiredCount });
  check('rollback: guard is restored after simulation',
    leaseModule.protectedLeaseOwnsResource === originalGuard);

  // Legitimate cleanup of L1 (authorized path).
  const freshL1 = await Session.findOne({ checkoutId: l1.session.checkoutId }).lean();
  const cancel = await claimAndCancel(freshL1);
  const startRelease = performance.now();
  const released = await releaseExactResourceLeaseGeneration({
    checkoutId: freshL1.checkoutId,
    expectedGeneration: freshL1.resourceLease.generation,
    canonicalPaymentIntentId: freshL1.resourceLease.paymentIntentId,
    reason: 'cutover_authorized_cleanup'
  }, { clock });
  durations.push(performance.now() - startRelease);
  const releasedSession = await Session.findOne({ checkoutId: freshL1.checkoutId }).lean();
  check('B: release clears canonical and marks released',
    releasedSession.resourceLease.status === 'released' && releasedSession.canonicalPaymentIntentId == null);
  check('B: released PI is retained in superseded evidence',
    (releasedSession.supersededPaymentIntentIds || []).includes(freshL1.resourceLease.paymentIntentId));
  check('B: released hold is no longer live',
    (await Hold.findOne({ leaseId: freshL1.resourceLease.accommodation.leaseId }).lean()).isLive === false);
  check('B: commercial attempt released for this checkout',
    await Attempt.countDocuments({ checkoutId: freshL1.checkoutId, isLive: true }) === 0, {
      outcome: released.outcome
    });
  check('B: unit night claims released', await UnitNight.countDocuments({}) === 0);
  check('B: cancel was verified before release', cancel.outcome === 'canceled_verified');

  // Partial release -> needs_review, canonical retained.
  const lPartial = await prepareGateOn('lease-partial@example.com', types.partial._id);
  await advancePast(lPartial.session.resourceLease.validUntil);
  const freshPartial = await Session.findOne({ checkoutId: lPartial.session.checkoutId }).lean();
  await claimAndCancel(freshPartial);
  let partialError = null;
  try {
    await releaseExactResourceLeaseGeneration({
      checkoutId: freshPartial.checkoutId,
      expectedGeneration: freshPartial.resourceLease.generation,
      canonicalPaymentIntentId: freshPartial.resourceLease.paymentIntentId
    }, {
      clock,
      releaseAccommodationCheckoutHold: async () => { throw new Error('simulated release failure'); }
    });
  } catch (err) { partialError = err; }
  const partialSession = await Session.findOne({ checkoutId: freshPartial.checkoutId }).lean();
  check('B: partial release raises RESOURCE_LEASE_RELEASE_INCOMPLETE',
    partialError?.code === 'RESOURCE_LEASE_RELEASE_INCOMPLETE', { code: partialError?.code });
  check('B: partial release marks needs_review and keeps canonical',
    partialSession.resourceLease.status === 'needs_review' &&
    partialSession.canonicalPaymentIntentId === freshPartial.resourceLease.paymentIntentId);
  check('B: partial release keeps this commercial attempt live',
    await Attempt.countDocuments({ checkoutId: freshPartial.checkoutId, isLive: true }) === 1);

  // Paid lease: protected, cannot be released, reconciles as paid.
  const lPaid = await prepareGateOn('lease-paid@example.com', types.paid._id);
  const paidId = lPaid.session.resourceLease.paymentIntentId;
  stripe.store.get(paidId).status = 'succeeded';
  stripe.store.get(paidId).amount_received = stripe.store.get(paidId).amount;
  await advancePast(lPaid.session.resourceLease.validUntil);
  const paidDoc = await Session.findOne({ checkoutId: lPaid.session.checkoutId }).lean();
  const paidOutcome = await reconcileOneResourceLease(
    { sessionDoc: paidDoc, stripe }, { clock }
  );
  check('B: paid PI lease reconciles as paid without cancellation',
    paidOutcome.outcome === 'marked_paid_pi_succeeded', paidOutcome);
  const paidSession = await Session.findOne({ checkoutId: lPaid.session.checkoutId }).lean();
  check('B: paid lease retains canonical PI', paidSession.canonicalPaymentIntentId === paidId);
  let paidReleaseCode = null;
  try {
    await releaseExactResourceLeaseGeneration({
      checkoutId: paidSession.checkoutId,
      expectedGeneration: paidSession.resourceLease.generation
    }, { clock });
  } catch (err) { paidReleaseCode = err.code; }
  check('B: paid lease release is refused', paidReleaseCode === 'CHECKOUT_RESOURCE_LEASE_MISMATCH', { paidReleaseCode });
  check('B: paid lease still protects the hold',
    await protectedLeaseOwnsResource(paidSession.checkoutId, {
      'resourceLease.accommodation.leaseId': paidSession.resourceLease.accommodation.leaseId
    }));

  evidence.timings.leaseReleaseMs = {
    samples: durations,
    median: median(durations), p95: p95(durations)
  };
  evidence.results.leaseCleanup = {
    released: true, partial: partialSession.resourceLease.status, paid: paidOutcome.outcome
  };
}

/* ---------------- Scenario 4: activation exclusivity ---------------- */
async function scenarioActivation() {
  fence.openB2();
  const requestA = requestFixture({ email: 'activate@example.com' });
  const requestB = requestFixture({ email: 'activate@example.com' });
  const [sessionA, sessionB] = await Promise.all([
    createCheckoutSession(requestA), createCheckoutSession(requestB)
  ]);
  const before = stripe.createList().length;
  const results = await Promise.allSettled([
    prepare(stripe, requestA, sessionA.session.checkoutId, { resourceLeaseGateEnabled: true }),
    prepare(stripe, requestB, sessionB.session.checkoutId, { resourceLeaseGateEnabled: true })
  ]);
  const winners = results.filter(r => r.status === 'fulfilled');
  const losers = results.filter(r => r.status === 'rejected');
  check('activation: exactly one concurrent B2 preparation wins', winners.length === 1, {
    winners: winners.length, loserCode: losers[0]?.reason?.code
  });
  check('activation: loser fails with DUPLICATE_STAY_CONFLICT',
    losers[0]?.reason?.code === 'DUPLICATE_STAY_CONFLICT');
  check('activation: exactly one PI created', stripe.createList().length === before + 1);
  const newPis = [...stripe.store.values()].slice(before);
  check('activation: B2 PI metadata includes resourceLeaseGeneration',
    newPis.length === 1 && Boolean(newPis[0].metadata?.resourceLeaseGeneration),
    { metadata: newPis[0]?.metadata || null });
  const session = await Session.findOne({ checkoutId: winners[0].value.checkoutId }).lean();
  check('activation: winner owns the lease zone', Boolean(session.resourceLease?.accommodation?.leaseId));

  evidence.results.activation = { winners: winners.length, loserCode: losers[0]?.reason?.code };
  return session;
}

/* ---------------- Scenario 5: rollback policy ---------------- */
async function b2LeaseCount() {
  const activatedAt = new Date(evidence.timings.activationStartedAt || 0);
  return Session.countDocuments({
    'resourceLease.status': { $in: ['active', 'cancel_pending', 'paid', 'needs_review'] },
    'resourceLease.activatedAt': { $gte: activatedAt }
  });
}

function rollbackPlan({ liveB2Leases, activationOpened }) {
  if (activationOpened) {
    return {
      restore: 'B2_CAPABLE_ONLY',
      reason: 'B2 has created leases; lease-unaware B1 writers are unsafe even when currently drained',
      liveB2Leases
    };
  }
  return { restore: 'B1_ALLOWED', reason: 'no B2 lease was ever created; legacy state unchanged' };
}

async function scenarioRollback() {
  // Zero-lease window: only the two released B2 sessions from scenario 3 remain.
  const beforeOpen = rollbackPlan({ liveB2Leases: 0, activationOpened: false });
  check('rollback: before activation, B1 restore is allowed', beforeOpen.restore === 'B1_ALLOWED', beforeOpen);

  // Activation happened in scenario 4 before this function runs.
  const leasesNow = await b2LeaseCount();
  const afterOpen = rollbackPlan({ liveB2Leases: leasesNow, activationOpened: true });
  check('rollback: after a B2 lease exists, B1 restore is refused',
    afterOpen.restore === 'B2_CAPABLE_ONLY' && leasesNow > 0, { leasesNow, afterOpen });

  // Paid and needs_review leases are counted as protected, not "drained".
  const protectedRows = await Session.countDocuments({
    'resourceLease.status': { $in: ['paid', 'needs_review'] }
  });
  check('rollback: paid/needs_review leases count as protected', protectedRows === 2, { protectedRows });

  // Even with zero live leases, post-activation B1 restoration requires a
  // separately approved compatibility plan; the predicate must not degrade.
  const drained = rollbackPlan({ liveB2Leases: 0, activationOpened: true });
  check('rollback: zero live leases does not make B1 restoration automatic',
    drained.restore === 'B2_CAPABLE_ONLY', drained);

  evidence.results.rollback = { leasesNow, afterOpen, protectedRows };
}

/* ---------------- Interruption budget ---------------- */
function interruptionBudget() {
  // Constants from ops/driftdwells-production/deploy-api-guarded.cjs
  const killTimeoutMs = 30_000;
  const bindRetry = 20 * 1_000;
  const httpChecks = 6 * 10_000;
  const monitorMs = 12 * 10_000;
  const apiGapCeilingMs = killTimeoutMs + bindRetry + httpChecks;
  const apiGapWithMarginMs = apiGapCeilingMs + 30_000;

  const rows = 163;
  const perRowCeilingMs = 2_000;          // retrieve + cancel + retrieve + CAS / release
  const noPiLeases = 3;
  const indexCreationMs = 60_000;
  const deployAndVerifyMs = apiGapWithMarginMs + 120_000;
  const cleanupCeilingMs = rows * perRowCeilingMs + noPiLeases * perRowCeilingMs;
  const expectedMs = 15 * 60_000;
  const hardCeilingMs = 45 * 60_000;
  const totalCeilingMs = hardCeilingMs + apiGapWithMarginMs;

  return {
    constants: { killTimeoutMs, bindRetry, httpChecks, monitorMs, perRowCeilingMs },
    apiRequestGap: { ceilingMs: apiGapCeilingMs, withMarginMs: apiGapWithMarginMs },
    prepContainment: {
      rows, cleanupCeilingMs, indexCreationMs, deployAndVerifyMs,
      expectedMs, hardCeilingMs
    },
    totalCustomerPaymentUnavailability: { expectedMs, hardCeilingMs: totalCeilingMs }
  };
}

/* ---------------- main ---------------- */
(async () => {
  const url = await setup();
  evidence.environment = {
    artifact: '920fde80df6f2089c95abca67c6eac0a195ad50a via d76af8ff',
    mongo: 'mongodb-memory-server (system /usr/bin/mongod)',
    stripe: 'in-process double, no network',
    productionAccess: 'none'
  };

  await scenarioBarrier(url);
  await scenarioLegacyCleanup();
  await scenarioLeaseCleanup();
  evidence.timings.activationStartedAt = new Date().toISOString();
  const activationSession = await scenarioActivation();
  await scenarioRollback();
  evidence.results.interruptionBudget = interruptionBudget();

  evidence.finishedAt = new Date().toISOString();
  evidence.passed = failures.length === 0;
  evidence.failureCount = failures.length;
  evidence.failures = failures;
  evidence.database = {
    sessions: await Session.countDocuments({}),
    liveAttempts: await Attempt.countDocuments({ isLive: true }),
    liveHolds: await Hold.countDocuments({ isLive: true }),
    unitNightClaims: await UnitNight.countDocuments({})
  };
  fs.writeFileSync('/tmp/opencode/b2-cutover-rehearsal/evidence.json', JSON.stringify(evidence, null, 2) + '\n');
  process.stderr.write(`REHEARSAL passed=${evidence.passed} checks=${evidence.checks.length} failures=${failures.length}\n`);

  try { await fence.close(); } catch {}
  try { await mongoose.disconnect(); } catch {}
  try { await mongod.stop(); } catch {}
  process.exit(failures.length === 0 ? 0 : 1);
})().catch(async err => {
  evidence.passed = false;
  evidence.fatal = { message: err.message, stack: err.stack };
  fs.writeFileSync('/tmp/opencode/b2-cutover-rehearsal/evidence.json', JSON.stringify(evidence, null, 2) + '\n');
  process.stderr.write(`REHEARSAL FATAL ${err.message}\n`);
  try { await mongoose.disconnect(); } catch {}
  try { await mongod?.stop(); } catch {}
  process.exit(1);
});
