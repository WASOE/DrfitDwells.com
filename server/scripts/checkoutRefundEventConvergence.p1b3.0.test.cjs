'use strict';
/**
 * P1 B3.0 — refund event convergence: Stripe refund event state mapping.
 *
 * Verifies the Payment-status mapping the webhook ingestion applies for the
 * pending / succeeded / failed / repeated refund events that follow a
 * controlled duplicate refund (no automatic refund is issued by code).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  mapPaymentStatusFromStripeEvent
} = require('../services/ops/ingestion/stripeIngestionService');

function refundEvent(type, status, extra = {}) {
  return { type, data: { object: { object: 'refund', status, ...extra } } };
}

test('refund.created (pending) maps to partial (not yet refunded)', () => {
  assert.equal(
    mapPaymentStatusFromStripeEvent(refundEvent('refund.created', 'pending')),
    'partial'
  );
});

test('refund.updated (succeeded) maps to refunded', () => {
  assert.equal(
    mapPaymentStatusFromStripeEvent(refundEvent('refund.updated', 'succeeded')),
    'refunded'
  );
});

test('refund.updated (failed) maps to failed', () => {
  assert.equal(
    mapPaymentStatusFromStripeEvent(refundEvent('refund.updated', 'failed')),
    'failed'
  );
});

test('refund.failed maps to failed', () => {
  assert.equal(
    mapPaymentStatusFromStripeEvent(refundEvent('refund.failed', 'failed')),
    'failed'
  );
});

test('charge.refunded with a full refund maps to refunded', () => {
  assert.equal(
    mapPaymentStatusFromStripeEvent({
      type: 'charge.refunded',
      data: { object: { object: 'charge', amount: 15000, amount_refunded: 15000 } }
    }),
    'refunded'
  );
});

test('charge.refunded with a partial refund maps to partial', () => {
  assert.equal(
    mapPaymentStatusFromStripeEvent({
      type: 'charge.refunded',
      data: { object: { object: 'charge', amount: 15000, amount_refunded: 5000 } }
    }),
    'partial'
  );
});

test('repeated refund.updated event is stateless and maps deterministically', () => {
  // Replays of the same Stripe event must map to the same status every time;
  // webhook-level dedupe (StripeEventEvidence) prevents double side effects.
  const event = refundEvent('refund.updated', 'succeeded');
  assert.equal(mapPaymentStatusFromStripeEvent(event), 'refunded');
  assert.equal(mapPaymentStatusFromStripeEvent(event), 'refunded');
});
