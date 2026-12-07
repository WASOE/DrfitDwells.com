'use strict';

/**
 * Unit tests for the shared refundability math (no DB).
 *
 * Run: node --test scripts/bookingRefundability.test.cjs (from server/)
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  computePreviouslyRefundedCents,
  computeMaxCashRefundableCents
} = require('../services/ops/domain/bookingRefundability');

test('previously refunded is 0 when there is no settlement', () => {
  assert.equal(computePreviouslyRefundedCents({ stripePaidAmountCents: 50000 }), 0);
});

test('previously refunded is 0 for non cash_refunded outcomes', () => {
  assert.equal(
    computePreviouslyRefundedCents({
      stripePaidAmountCents: 50000,
      cancellationSettlement: { outcome: 'credits_issued', creditAmountCents: 50000 }
    }),
    0
  );
  assert.equal(
    computePreviouslyRefundedCents({
      stripePaidAmountCents: 50000,
      cancellationSettlement: { outcome: 'cash_refund_pending', cashRefundAmountCents: 20000 }
    }),
    0
  );
});

test('previously refunded reads evidence amount when cash_refunded', () => {
  assert.equal(
    computePreviouslyRefundedCents({
      cancellationSettlement: {
        outcome: 'cash_refunded',
        cashRefundAmountCents: 20000,
        cashRefundEvidence: { amountCents: 20000, method: 'bank_transfer' }
      }
    }),
    20000
  );
});

test('previously refunded falls back to cashRefundAmountCents when evidence missing', () => {
  assert.equal(
    computePreviouslyRefundedCents({
      cancellationSettlement: { outcome: 'cash_refunded', cashRefundAmountCents: 15000 }
    }),
    15000
  );
});

test('max refundable cash = card paid minus prior refunds (full card)', () => {
  const booking = {
    stripePaidAmountCents: 50000,
    giftVoucherAppliedCents: 0,
    stayCreditAppliedCents: 0,
    cancellationSettlement: {
      outcome: 'cash_refunded',
      cashRefundAmountCents: 20000,
      cashRefundEvidence: { amountCents: 20000 }
    }
  };
  assert.equal(computeMaxCashRefundableCents(booking), 30000);
});

test('non-cash coverage never inflates cash refundability', () => {
  const booking = {
    stripePaidAmountCents: 10000,
    giftVoucherAppliedCents: 40000,
    stayCreditAppliedCents: 0
  };
  assert.equal(computeMaxCashRefundableCents(booking), 10000);
});

test('zero cash paid yields zero refundable even with voucher coverage', () => {
  const booking = {
    stripePaidAmountCents: 0,
    giftVoucherAppliedCents: 50000,
    stayCreditAppliedCents: 0
  };
  assert.equal(computeMaxCashRefundableCents(booking), 0);
});

test('missing payment evidence is treated as zero', () => {
  assert.equal(
    computeMaxCashRefundableCents({ giftVoucherAppliedCents: null, stayCreditAppliedCents: null }),
    0
  );
});

test('split entitlement bounds max refundable cash', () => {
  const booking = {
    stripePaidAmountCents: 50000,
    cancellationSettlement: {
      outcome: 'cash_refund_pending',
      splitSettlement: { cashRefundCents: 30000 }
    }
  };
  assert.equal(computeMaxCashRefundableCents(booking), 30000);
});

test('split entitlement minus prior evidence when already refunded', () => {
  const booking = {
    stripePaidAmountCents: 50000,
    cancellationSettlement: {
      outcome: 'cash_refunded',
      cashRefundAmountCents: 10000,
      cashRefundEvidence: { amountCents: 10000 },
      splitSettlement: { cashRefundCents: 30000 }
    }
  };
  assert.equal(computeMaxCashRefundableCents(booking), 20000);
});
