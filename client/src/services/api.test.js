import { beforeEach, describe, expect, it } from 'vitest';
import api, { bookingAPI } from './api';
import { buildCheckoutSessionV2BoundaryKey, writeCheckoutSessionV2Storage } from '../utils/checkoutSessionV2Storage';

const BOUNDARY = buildCheckoutSessionV2BoundaryKey({
  entityType: 'cabin',
  entityId: 'cabin-api-test',
  checkIn: '2030-06-10',
  checkOut: '2030-06-12'
});

function captureAdapter(captured) {
  return async (config) => {
    captured.push(config);
    return {
      data: { success: true },
      status: 200,
      statusText: 'OK',
      headers: {},
      config
    };
  };
}

describe('checkout recovery token Axios interceptor', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('attaches the stored recovery token to object-payload create-payment-intent requests', async () => {
    writeCheckoutSessionV2Storage({
      checkoutId: 'chk_api_object_payload',
      commercialBoundaryKey: BOUNDARY,
      quoteSnapshotHash: 'quote_hash',
      sessionVersion: 2,
      canonicalPaymentIntentId: 'pi_api_test',
      recoveryToken: 'recovery-token-object-payload',
      clientSecretPresent: false,
      voucherRedemptionId: null,
      stripeAmountCents: 15000,
      noPaymentRequired: false
    });
    const captured = [];
    const previous = api.defaults.adapter;
    api.defaults.adapter = captureAdapter(captured);
    try {
      await bookingAPI.createPaymentIntent({
        checkoutId: 'chk_api_object_payload',
        cabinId: 'cabin-api-test',
        checkIn: '2030-06-10',
        checkOut: '2030-06-12',
        adults: 2
      });
    } finally {
      api.defaults.adapter = previous;
    }
    expect(captured).toHaveLength(1);
    const sentBody = JSON.parse(captured[0].data);
    expect(sentBody.checkoutId).toBe('chk_api_object_payload');
    expect(captured[0].headers['X-Checkout-Recovery-Token']).toBe('recovery-token-object-payload');
  });

  it('attaches the stored recovery token to session/status routes', async () => {
    writeCheckoutSessionV2Storage({
      checkoutId: 'chk_api_status',
      commercialBoundaryKey: BOUNDARY,
      quoteSnapshotHash: 'quote_hash',
      sessionVersion: 2,
      canonicalPaymentIntentId: 'pi_api_status',
      recoveryToken: 'recovery-token-status',
      clientSecretPresent: false,
      voucherRedemptionId: null,
      stripeAmountCents: 0,
      noPaymentRequired: false
    });
    const captured = [];
    const previous = api.defaults.adapter;
    api.defaults.adapter = captureAdapter(captured);
    try {
      await bookingAPI.getCheckoutRecoveryStatus('chk_api_status');
      await bookingAPI.persistFinalizeIntent('chk_api_status', { guestInfo: { firstName: 'A' } });
    } finally {
      api.defaults.adapter = previous;
    }
    expect(captured).toHaveLength(2);
    expect(captured[0].headers['X-Checkout-Recovery-Token']).toBe('recovery-token-status');
    expect(captured[1].headers['X-Checkout-Recovery-Token']).toBe('recovery-token-status');
  });

  it('does not attach another checkout token after storage isolation', async () => {
    writeCheckoutSessionV2Storage({
      checkoutId: 'chk_api_old',
      commercialBoundaryKey: BOUNDARY,
      quoteSnapshotHash: 'quote_hash',
      sessionVersion: 1,
      canonicalPaymentIntentId: 'pi_old',
      recoveryToken: 'recovery-token-old',
      clientSecretPresent: false,
      voucherRedemptionId: null,
      stripeAmountCents: 0,
      noPaymentRequired: false
    });
    writeCheckoutSessionV2Storage({
      checkoutId: 'chk_api_new',
      commercialBoundaryKey: BOUNDARY,
      quoteSnapshotHash: 'quote_hash_new',
      sessionVersion: 1,
      canonicalPaymentIntentId: 'pi_new',
      clientSecretPresent: false,
      voucherRedemptionId: null,
      stripeAmountCents: 0,
      noPaymentRequired: false
    });
    const captured = [];
    const previous = api.defaults.adapter;
    api.defaults.adapter = captureAdapter(captured);
    try {
      await bookingAPI.createPaymentIntent({ checkoutId: 'chk_api_new' });
    } finally {
      api.defaults.adapter = previous;
    }
    expect(captured[0].headers['X-Checkout-Recovery-Token']).toBeUndefined();
  });

  it('attaches the recovery token to POST /bookings only for the matching checkoutId', async () => {
    writeCheckoutSessionV2Storage({
      checkoutId: 'chk_api_finalize',
      commercialBoundaryKey: BOUNDARY,
      quoteSnapshotHash: 'quote_hash',
      sessionVersion: 3,
      canonicalPaymentIntentId: 'pi_api_finalize',
      recoveryToken: 'recovery-token-finalize',
      clientSecretPresent: false,
      voucherRedemptionId: null,
      stripeAmountCents: 15000,
      noPaymentRequired: false
    });
    const captured = [];
    const previous = api.defaults.adapter;
    api.defaults.adapter = captureAdapter(captured);
    try {
      // Card finalization and voucher-only finalization share bookingAPI.create.
      await bookingAPI.create({
        checkoutId: 'chk_api_finalize',
        paymentIntentId: 'pi_api_finalize',
        cabinId: 'cabin-api-test'
      });
      await bookingAPI.create({
        checkoutId: 'chk_api_finalize',
        cabinId: 'cabin-api-test',
        noPaymentRequired: true
      });
      await bookingAPI.create({
        checkoutId: 'chk_api_other',
        paymentIntentId: 'pi_api_finalize',
        cabinId: 'cabin-api-test'
      });
    } finally {
      api.defaults.adapter = previous;
    }
    expect(captured).toHaveLength(3);
    expect(captured[0].headers['X-Checkout-Recovery-Token']).toBe('recovery-token-finalize');
    expect(captured[1].headers['X-Checkout-Recovery-Token']).toBe('recovery-token-finalize');
    expect(captured[2].headers['X-Checkout-Recovery-Token']).toBeUndefined();
  });
});
