'use strict';
/**
 * Request-bound checkout context.
 *
 * Recovery tokens are issued once, in the request that creates or upgrades a
 * session, and must be returned only by that request. Keeping them in an
 * AsyncLocalStorage store avoids a process-wide plaintext token map while still
 * letting the payment-preparation error path release a token created deeper in
 * the same request.
 */
const { AsyncLocalStorage } = require('node:async_hooks');

const storage = new AsyncLocalStorage();

function runWithCheckoutRequestContext(fn) {
  return storage.run({ recoveryToken: null, checkoutId: null }, fn);
}

function setIssuedRecoveryToken(recoveryToken, checkoutId = null) {
  const store = storage.getStore();
  if (!store || !recoveryToken) return;
  store.recoveryToken = String(recoveryToken);
  if (checkoutId) store.checkoutId = String(checkoutId);
}

function getIssuedRecoveryToken() {
  const store = storage.getStore();
  return store && store.recoveryToken ? store.recoveryToken : null;
}

function getIssuedCheckoutId() {
  const store = storage.getStore();
  return store && store.checkoutId ? store.checkoutId : null;
}

module.exports = {
  runWithCheckoutRequestContext,
  setIssuedRecoveryToken,
  getIssuedRecoveryToken,
  getIssuedCheckoutId
};
