'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  runWithCheckoutRequestContext,
  setIssuedRecoveryToken,
  getIssuedRecoveryToken
} = require('../services/checkout/checkoutRequestContext');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('recovery token context is bound to its own request', async () => {
  const results = await Promise.all([
    runWithCheckoutRequestContext(async () => {
      await delay(10);
      setIssuedRecoveryToken('token-a', 'checkout-a');
      await delay(20);
      return getIssuedRecoveryToken();
    }),
    runWithCheckoutRequestContext(async () => {
      setIssuedRecoveryToken('token-b', 'checkout-b');
      await delay(30);
      return getIssuedRecoveryToken();
    })
  ]);
  assert.deepEqual(results, ['token-a', 'token-b']);
});

test('no recovery token exists outside a request context', () => {
  assert.equal(getIssuedRecoveryToken(), null);
  setIssuedRecoveryToken('must-not-leak', 'checkout-x');
  assert.equal(getIssuedRecoveryToken(), null);
});
