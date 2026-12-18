'use strict';
/**
 * P1 B3.0 — terminalization service: Stripe financial verification + atomicity.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const CheckoutSession = require('../models/CheckoutSession');
const CheckoutFinalizationJob = require('../models/CheckoutFinalizationJob');
const PaymentResolutionIssue = require('../models/PaymentResolutionIssue');
const Booking = require('../models/Booking');
const Payment = require('../models/Payment');
const {
  verifyDuplicateRefundTarget,
  terminalizeDuplicateCheckout
} = require('../services/checkout/terminalizeDuplicateCheckoutService');

let replSet;

function buildStripe({ piOverrides = {}, chargeOverrides = {} } = {}) {
  const pi = {
    id: 'pi_dup', status: 'succeeded', amount: 15000, currency: 'eur',
    latest_charge: 'ch_dup', ...piOverrides
  };
  const charge = {
    id: 'ch_dup', payment_intent: 'pi_dup', captured: true, status: 'succeeded',
    refunded: false, amount_refunded: 0, amount: 15000, currency: 'eur', ...chargeOverrides
  };
  return {
    paymentIntents: { retrieve: async () => pi },
    charges: { retrieve: async (id) => (id === charge.id ? charge : null) }
  };
}

async function seed() {
  const session = await CheckoutSession.create({
    checkoutId: 'dup_checkout', flowVersion: 'v2', status: 'paid', paymentStatus: 'paid',
    finalizeStatus: 'open', canonicalPaymentIntentId: 'pi_dup', stripeAmountCents: 15000,
    currency: 'eur', bookingId: null,
    expiresAt: new Date(Date.now() + 3600e3)
  });
  const job = await CheckoutFinalizationJob.create({
    checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', status: 'failed_permanent',
    stage: 'acquire_lock', lastErrorCode: 'DUPLICATE_STAY_CONFLICT', createdReason: 'webhook'
  });
  const payment = await Payment.create({
    provider: 'stripe', providerReference: 'pi_dup', status: 'paid',
    amount: 150, currency: 'eur', reservationId: null
  });
  return { session, job, payment };
}

test.before(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri());
  await Promise.all([
    CheckoutSession.syncIndexes(), CheckoutFinalizationJob.syncIndexes(),
    PaymentResolutionIssue.syncIndexes(), Payment.syncIndexes(), Booking.syncIndexes()
  ]);
});

test.beforeEach(async () => {
  await Promise.all([
    CheckoutSession.deleteMany({}), CheckoutFinalizationJob.deleteMany({}),
    PaymentResolutionIssue.deleteMany({}), Payment.deleteMany({}), Booking.deleteMany({})
  ]);
});

test.after(async () => {
  await mongoose.disconnect();
  if (replSet) await replSet.stop();
});

test('verification accepts a captured, unrefunded, correctly-owned charge', async () => {
  const { session } = await seed();
  const r = await verifyDuplicateRefundTarget({ session: session.toObject(), stripe: buildStripe() });
  assert.equal(r.charge.id, 'ch_dup');
});

test('verification rejects non-succeeded PI', async () => {
  const { session } = await seed();
  await assert.rejects(
    () => verifyDuplicateRefundTarget({ session: session.toObject(), stripe: buildStripe({ piOverrides: { status: 'requires_payment_method' } }) }),
    /not succeeded/
  );
});

test('verification rejects amount mismatch', async () => {
  const { session } = await seed();
  await assert.rejects(
    () => verifyDuplicateRefundTarget({ session: session.toObject(), stripe: buildStripe({ piOverrides: { amount: 9999 } }) }),
    /Amount mismatch/
  );
});

test('verification rejects already-refunded charge', async () => {
  const { session } = await seed();
  await assert.rejects(
    () => verifyDuplicateRefundTarget({ session: session.toObject(), stripe: buildStripe({ chargeOverrides: { refunded: true, amount_refunded: 15000 } }) }),
    /already.*refunded/
  );
});

test('verification rejects wrong ownership (charge belongs to a different PI)', async () => {
  const { session } = await seed();
  await assert.rejects(
    () => verifyDuplicateRefundTarget({ session: session.toObject(), stripe: buildStripe({ chargeOverrides: { payment_intent: 'pi_other' } }) }),
    /does not belong/
  );
});

test('terminalization is atomic + idempotent and leaves an actively-monitored issue', async () => {
  const { session, job } = await seed();
  const stripe = buildStripe();

  const first = await terminalizeDuplicateCheckout({
    checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe
  });
  assert.equal(first.chargeId, 'ch_dup');
  assert.equal(first.amountCents, 15000);

  let s = await CheckoutSession.findById(session._id).lean();
  assert.equal(s.paymentDisposition, 'refund_required');
  let j = await CheckoutFinalizationJob.findById(job._id).lean();
  assert.equal(j.resolutionStatus, 'terminal');
  assert.ok(j.terminalAt);
  let issue = await PaymentResolutionIssue.findOne({ paymentIntentId: 'pi_dup' }).lean();
  assert.equal(issue.status, 'needs_review', 'pending refund must remain an open, actively-monitored issue');

  // Idempotent: re-running does not change state or bump occurrenceCount.
  await terminalizeDuplicateCheckout({ checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe });
  s = await CheckoutSession.findById(session._id).lean();
  j = await CheckoutFinalizationJob.findById(job._id).lean();
  issue = await PaymentResolutionIssue.findOne({ paymentIntentId: 'pi_dup' }).lean();
  assert.equal(s.paymentDisposition, 'refund_required');
  assert.equal(j.resolutionStatus, 'terminal');
  assert.equal(issue.occurrenceCount, 1, 're-run must not bump occurrenceCount');
});

test('terminalization refuses a linked (non-orphan) session', async () => {
  const { session } = await seed();
  await CheckoutSession.updateOne({ _id: session._id }, { $set: { bookingId: new mongoose.Types.ObjectId() } });
  await assert.rejects(
    () => terminalizeDuplicateCheckout({ checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe: buildStripe() }),
    /not an orphan/
  );
});

test('terminalization aborts the whole transaction when ownership is lost after the read', async () => {
  const { session } = await seed();
  // A concurrent writer links the session to a booking between the initial
  // read and the transactional write (injected during Stripe retrieval).
  const linkedBookingId = new mongoose.Types.ObjectId();
  const stripe = buildStripe();
  const originalRetrieve = stripe.paymentIntents.retrieve;
  stripe.paymentIntents.retrieve = async (id) => {
    await CheckoutSession.updateOne(
      { _id: session._id },
      { $set: { bookingId: linkedBookingId } }
    );
    return originalRetrieve(id);
  };

  await assert.rejects(
    () => terminalizeDuplicateCheckout({ checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe }),
    /ownership\/orphan state changed/
  );

  // Transaction aborted: session disposition untouched, no issue created.
  const s = await CheckoutSession.findById(session._id).lean();
  assert.equal(String(s.bookingId), String(linkedBookingId));
  assert.equal(s.paymentDisposition, 'none');
  const issueCount = await PaymentResolutionIssue.countDocuments({ paymentIntentId: 'pi_dup' });
  assert.equal(issueCount, 0, 'aborted transaction must not leave a payment issue behind');
});

test('terminalization aborts the whole transaction when payment state is lost after the read', async () => {
  const { session } = await seed();
  // Concurrent writer flips the session away from paid before the write.
  const stripe = buildStripe();
  const originalRetrieve = stripe.paymentIntents.retrieve;
  stripe.paymentIntents.retrieve = async (id) => {
    await CheckoutSession.updateOne(
      { _id: session._id },
      { $set: { paymentStatus: 'failed' } }
    );
    return originalRetrieve(id);
  };

  await assert.rejects(
    () => terminalizeDuplicateCheckout({ checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe }),
    /ownership\/orphan state changed/
  );

  const s = await CheckoutSession.findById(session._id).lean();
  assert.equal(s.paymentStatus, 'failed');
  assert.equal(s.paymentDisposition, 'none');
});

test('terminalization aborts when the canonical PaymentIntent is replaced after the read', async () => {
  const { session } = await seed();
  // Concurrent writer re-points the session to a different canonical PI.
  const stripe = buildStripe();
  const originalRetrieve = stripe.paymentIntents.retrieve;
  stripe.paymentIntents.retrieve = async (id) => {
    await CheckoutSession.updateOne(
      { _id: session._id },
      { $set: { canonicalPaymentIntentId: 'pi_other' } }
    );
    return originalRetrieve(id);
  };

  await assert.rejects(
    () => terminalizeDuplicateCheckout({ checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe }),
    /ownership\/orphan state changed/
  );

  const s = await CheckoutSession.findById(session._id).lean();
  assert.equal(s.canonicalPaymentIntentId, 'pi_other');
  assert.equal(s.paymentDisposition, 'none');
});

test('terminalization refuses when a booking already exists for the canonical PI', async () => {
  await seed();
  await Booking.collection.insertOne({
    stripePaymentIntentId: 'pi_dup', status: 'confirmed', totalPrice: 150,
    cabinId: new mongoose.Types.ObjectId()
  });
  await assert.rejects(
    () => terminalizeDuplicateCheckout({ checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe: buildStripe() }),
    /resolves a booking/
  );
});

test('terminalization refuses when the payment ledger row is linked to a reservation', async () => {
  const { payment } = await seed();
  await Payment.updateOne({ _id: payment._id }, { $set: { reservationId: new mongoose.Types.ObjectId() } });
  await assert.rejects(
    () => terminalizeDuplicateCheckout({ checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe: buildStripe() }),
    /linked to reservation/
  );
});

test('terminalization refuses when the payment ledger row is not paid', async () => {
  const { payment } = await seed();
  await Payment.updateOne({ _id: payment._id }, { $set: { status: 'refunded' } });
  await assert.rejects(
    () => terminalizeDuplicateCheckout({ checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe: buildStripe() }),
    /not paid/
  );
});

test('terminalization refuses when the job is not a duplicate-conflict failure', async () => {
  const { job } = await seed();
  await CheckoutFinalizationJob.updateOne({ _id: job._id }, { $set: { status: 'succeeded' } });
  await assert.rejects(
    () => terminalizeDuplicateCheckout({ checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe: buildStripe() }),
    /no failed_permanent/
  );
});

test('terminalization preserves the payment ledger and creates no booking', async () => {
  const { payment } = await seed();
  await terminalizeDuplicateCheckout({
    checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe: buildStripe()
  });
  const p = await Payment.findById(payment._id).lean();
  assert.equal(p.status, 'paid', 'original payment ledger row stays paid; refund is a separate action');
  assert.equal(p.reservationId, null);
  assert.equal(await Booking.countDocuments({ stripePaymentIntentId: 'pi_dup' }), 0);
});

test('terminalization aborts when a booking is linked during the read window', async () => {
  const { session } = await seed();
  // Concurrent finalization creates a booking while Stripe evidence is fetched.
  const stripe = buildStripe();
  const originalRetrieve = stripe.charges.retrieve;
  stripe.charges.retrieve = async (id) => {
    await Booking.collection.insertOne({
      stripePaymentIntentId: 'pi_dup', status: 'confirmed', totalPrice: 150,
      cabinId: new mongoose.Types.ObjectId()
    });
    return originalRetrieve(id);
  };

  await assert.rejects(
    () => terminalizeDuplicateCheckout({ checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe }),
    /resolves a booking/
  );
  const s = await CheckoutSession.findById(session._id).lean();
  assert.equal(s.paymentDisposition, 'none', 'no partial terminalization on concurrent linkage');
});

test('terminalization aborts when the payment is linked during the read window', async () => {
  const { session, payment } = await seed();
  const linkedReservation = new mongoose.Types.ObjectId();
  const stripe = buildStripe();
  const originalRetrieve = stripe.charges.retrieve;
  stripe.charges.retrieve = async (id) => {
    await Payment.updateOne({ _id: payment._id }, { $set: { reservationId: linkedReservation } });
    return originalRetrieve(id);
  };

  await assert.rejects(
    () => terminalizeDuplicateCheckout({ checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe }),
    /linked to reservation/
  );
  const s = await CheckoutSession.findById(session._id).lean();
  assert.equal(s.paymentDisposition, 'none');
});

test('terminalization refuses when the job PaymentIntent differs from the canonical PI', async () => {
  const { job } = await seed();
  await CheckoutFinalizationJob.updateOne({ _id: job._id }, { $set: { paymentIntentId: 'pi_other' } });
  await assert.rejects(
    () => terminalizeDuplicateCheckout({ checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe: buildStripe() }),
    /no failed_permanent/
  );
});

test('terminalization refuses while a paid-orphan recovery owns the job', async () => {
  const { job } = await seed();
  await CheckoutFinalizationJob.updateOne({ _id: job._id }, { $set: { recoveryStatus: 'leased' } });
  await assert.rejects(
    () => terminalizeDuplicateCheckout({ checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe: buildStripe() }),
    /outside an active recovery/
  );
});

test('genuine transactional race: a concurrent transactional booking-link aborts terminalization', async () => {
  const { session } = await seed();
  const stripe = buildStripe();
  const originalRetrieve = stripe.paymentIntents.retrieve;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  stripe.paymentIntents.retrieve = async (id) => {
    await gate;
    return originalRetrieve(id);
  };

  // Terminalization begins, then blocks inside its Stripe verification.
  const terminalizationPromise = terminalizeDuplicateCheckout({
    checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe
  }).then(() => null, (err) => err);

  // A second, genuine Mongo transaction links a booking while terminalization
  // is blocked — this is the concurrent writer the conditional update guards
  // against (matchedCount === 0 → abort).
  const finalizationSession = await mongoose.startSession();
  await finalizationSession.withTransaction(async () => {
    await CheckoutSession.updateOne(
      { _id: session._id },
      { $set: { bookingId: new mongoose.Types.ObjectId() } },
      { session: finalizationSession }
    );
  });
  await finalizationSession.endSession();
  release();

  const result = await terminalizationPromise;
  assert.ok(result instanceof Error, 'terminalization must abort against a committed concurrent link');
  const s = await CheckoutSession.findById(session._id).lean();
  assert.equal(s.paymentDisposition, 'none', 'terminalization wrote nothing');
  assert.ok(s.bookingId, 'the concurrent link is preserved');
});

test('concurrent write DURING the terminalization transaction aborts (write-conflict + retry)', async () => {
  const { session } = await seed();
  const stripe = buildStripe();
  const linkedBookingId = new mongoose.Types.ObjectId();

  const result = await terminalizeDuplicateCheckout({
    checkoutId: 'dup_checkout', paymentIntentId: 'pi_dup', stripe,
    // Inject a concurrent transaction INSIDE the terminalization transaction,
    // after its snapshot reads but before its write.
    _testHookBeforeSessionWrite: async () => {
      const otherSession = await mongoose.startSession();
      try {
        await otherSession.withTransaction(async () => {
          await CheckoutSession.updateOne(
            { _id: session._id },
            { $set: { bookingId: linkedBookingId } },
            { session: otherSession }
          );
        });
      } finally {
        await otherSession.endSession();
      }
    }
  }).then(() => null, (err) => err);

  assert.ok(result instanceof Error, 'a concurrent write during the transaction must abort terminalization');
  const s = await CheckoutSession.findById(session._id).lean();
  assert.equal(String(s.bookingId), String(linkedBookingId), 'the concurrent link is preserved');
  assert.equal(s.paymentDisposition, 'none', 'terminalization wrote nothing');
});
