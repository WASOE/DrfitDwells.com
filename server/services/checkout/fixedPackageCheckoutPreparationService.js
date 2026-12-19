/**
 * B8C/B8E — Internal checkout preparation for fixed packages (+ optional facilities).
 *
 * Composes buildFixedPackageQuote + B7 cancellation attachment + legal gate
 * + optional B6/B8E facility selections (validate-only; no holds).
 * Does not create CheckoutSession, holds, PaymentIntents, Bookings, refunds,
 * or transfers. Public fixed packages remain disabled elsewhere.
 */
'use strict';

const { buildFixedPackageQuote } = require('../bookingQuoteService');
const {
  CancellationPolicyError,
  applyCancellationPolicyToQuote,
  freezeDeep
} = require('../cancellationPolicyService');
const { applyFacilitySelectionsToQuote } = require('../facilityBookingService');

class FixedPackageCheckoutPreparationError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'FixedPackageCheckoutPreparationError';
    this.code = code;
    this.details = details;
  }
}

function assertHostedPackageLegalGate(snapshot, expectedCode, expectedVersion) {
  if (!snapshot || typeof snapshot !== 'object') {
    throw new FixedPackageCheckoutPreparationError(
      'CANCELLATION_POLICY_NOT_FOUND',
      'Cancellation policy snapshot is missing after attachment'
    );
  }

  if (String(snapshot.code).trim().toLowerCase() !== String(expectedCode).trim().toLowerCase()) {
    throw new FixedPackageCheckoutPreparationError(
      'CANCELLATION_POLICY_MISMATCH',
      'Attached cancellation policy code does not match the RatePlan reference'
    );
  }

  if (Number(snapshot.version) !== Number(expectedVersion)) {
    throw new FixedPackageCheckoutPreparationError(
      'CANCELLATION_POLICY_VERSION_MISMATCH',
      'Attached cancellation policy version does not match the RatePlan reference'
    );
  }

  if (snapshot.status !== 'active') {
    throw new FixedPackageCheckoutPreparationError(
      'CANCELLATION_POLICY_INACTIVE',
      'Only an active cancellation policy may attach to a checkout-ready package quote'
    );
  }

  if (snapshot.policyType !== 'hosted_package') {
    throw new FixedPackageCheckoutPreparationError(
      'CANCELLATION_POLICY_TYPE_MISMATCH',
      'Hosted package checkout requires a hosted_package cancellation policy'
    );
  }

  const legal = snapshot.legalReviewStatus != null ? String(snapshot.legalReviewStatus) : '';
  if (legal === 'pending') {
    throw new FixedPackageCheckoutPreparationError(
      'CANCELLATION_POLICY_LEGAL_REVIEW_PENDING',
      'Cancellation policy legal review is still pending'
    );
  }
  if (legal === 'rejected') {
    throw new FixedPackageCheckoutPreparationError(
      'CANCELLATION_POLICY_LEGAL_REVIEW_REJECTED',
      'Cancellation policy legal review was rejected'
    );
  }
  if (legal !== 'approved') {
    throw new FixedPackageCheckoutPreparationError(
      'CANCELLATION_POLICY_LEGAL_REVIEW_PENDING',
      'Cancellation policy must be legally approved before checkout preparation'
    );
  }

  // B7 currently always normalizes legalApprovalMetadata; fail only when absent.
  if (
    snapshot.legalApprovalMetadata == null ||
    typeof snapshot.legalApprovalMetadata !== 'object'
  ) {
    throw new FixedPackageCheckoutPreparationError(
      'CANCELLATION_POLICY_LEGAL_APPROVAL_METADATA_MISSING',
      'Approved cancellation policy is missing legal approval metadata required by validation'
    );
  }
}

/**
 * Attach optional facility selections after a base quote is ready.
 * Enforces B8D exact slot grid. Does not acquire holds.
 */
async function attachFacilitySelectionsForCheckout(quote, facilitySelections, deps = {}) {
  const selections = Array.isArray(facilitySelections) ? facilitySelections : [];
  if (!selections.length) {
    return {
      ...quote,
      facilitySelections: quote.facilitySelections || [],
      facilityTotal: quote.facilityTotal != null ? quote.facilityTotal : 0,
      facilityHoldCreated: false,
      facilityReservationCreated: false
    };
  }

  // Never call hold/acquire/confirm/release/expire from quote preparation.
  const withFacilities = await applyFacilitySelectionsToQuote(quote, selections, {
    ...deps,
    requireExactSlotGrid: true
  });

  return {
    ...withFacilities,
    facilityHoldCreated: false,
    facilityReservationCreated: false
  };
}

/**
 * Build a fixed-package quote and attach the RatePlan’s exact, legally approved
 * cancellation policy snapshot, then optional facility selections.
 * Server RatePlan + policy + facility loaders are authoritative;
 * client policy / refund / transfer / legal / facility price fields are ignored.
 *
 * @param {object} input — same shape as buildFixedPackageQuote (+ optional facilitySelections)
 * @param {object} deps — injectable loaders (rate plan, inventory, cancellation policy, facilities)
 * @returns {Promise<object>} immutable prepared quote (or buildFixedPackageQuote failure)
 */
async function prepareFixedPackageQuoteForCheckout(input = {}, deps = {}) {
  // Client may not supply or override cancellation / legal / refund authority.
  void input.cancellationPolicySnapshot;
  void input.cancellationPolicyOverride;
  void input.clientRefundTiers;
  void input.clientRefundPercent;
  void input.refundPercentOverride;
  void input.dateTransferRules;
  void input.nameTransferRules;
  void input.legalReviewStatus;
  void input.legalApprovalMetadata;
  void input.cancellationPolicyCode;
  void input.cancellationPolicyVersion;

  const facilitySelections = Array.isArray(input.facilitySelections)
    ? input.facilitySelections
    : [];

  const quoteInput = { ...input };
  delete quoteInput.facilitySelections;

  const quote = await buildFixedPackageQuote(quoteInput, deps);
  if (!quote || quote.ok === false) {
    return quote;
  }

  const expectedCode =
    quote.packageSnapshot?.cancellationPolicyCode ||
    quote.ratePlan?.cancellationPolicyCode ||
    null;
  const expectedVersion =
    quote.packageSnapshot?.cancellationPolicyVersion != null
      ? quote.packageSnapshot.cancellationPolicyVersion
      : quote.ratePlan?.cancellationPolicyVersion != null
        ? quote.ratePlan.cancellationPolicyVersion
        : null;

  if (!expectedCode || expectedVersion == null) {
    throw new FixedPackageCheckoutPreparationError(
      'CANCELLATION_POLICY_REF_MISSING',
      'Fixed-package RatePlan is missing cancellationPolicyCode/version'
    );
  }

  let withPolicy;
  try {
    withPolicy = await applyCancellationPolicyToQuote(quote, {
      ...deps,
      // Force RatePlan reference — never client-supplied code/version.
      cancellationPolicyCode: expectedCode,
      cancellationPolicyVersion: expectedVersion
    });
  } catch (err) {
    if (err instanceof CancellationPolicyError) {
      throw err;
    }
    throw new FixedPackageCheckoutPreparationError(
      'CANCELLATION_POLICY_LOOKUP_FAILED',
      'Unable to attach cancellation policy to package quote',
      err && err.message ? err.message : null
    );
  }

  assertHostedPackageLegalGate(
    withPolicy.cancellationPolicySnapshot,
    expectedCode,
    expectedVersion
  );

  const withFacilities = await attachFacilitySelectionsForCheckout(
    withPolicy,
    facilitySelections,
    deps
  );

  const prepared = {
    ...withFacilities,
    preparedForCheckout: true,
    checkoutSessionCreated: false,
    holdCreated: false,
    paymentIntentCreated: false,
    bookingCreated: false,
    refundCreated: false,
    transferCreated: false,
    stripeRefundCreated: false,
    bookingMutated: false,
    facilityHoldCreated: false,
    facilityReservationCreated: false
  };

  return freezeDeep(prepared);
}

/**
 * B8E — Generic internal composition for normal / seasonal quotes + facilities.
 * Does not create CheckoutSession or holds. Not wired to public routes.
 *
 * @param {object} quote — already-built server quote (e.g. buildQuoteForResolvedEntity)
 * @param {object[]} facilitySelections
 * @param {object} deps
 */
async function prepareQuoteWithFacilitiesForCheckout(
  quote,
  facilitySelections = [],
  deps = {}
) {
  if (!quote || typeof quote !== 'object') {
    throw new FixedPackageCheckoutPreparationError(
      'QUOTE_REQUIRED',
      'A base quote is required'
    );
  }
  if (quote.ok === false) {
    return quote;
  }

  const withFacilities = await attachFacilitySelectionsForCheckout(
    quote,
    facilitySelections,
    deps
  );

  const prepared = {
    ...withFacilities,
    preparedForCheckout: true,
    checkoutSessionCreated: false,
    holdCreated: false,
    paymentIntentCreated: false,
    bookingCreated: false,
    refundCreated: false,
    transferCreated: false,
    facilityHoldCreated: false,
    facilityReservationCreated: false
  };

  return freezeDeep(prepared);
}

module.exports = {
  FixedPackageCheckoutPreparationError,
  prepareFixedPackageQuoteForCheckout,
  prepareQuoteWithFacilitiesForCheckout,
  attachFacilitySelectionsForCheckout,
  assertHostedPackageLegalGate
};
