'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildWinterPolicyV3Document,
  DESTINATION_CONTENT,
  WINTER_POLICY_VERSION
} = require('../services/winter/winterPolicyContent');
const {
  draftDocument
} = require('./configureWinterOperationsConfig.cjs');

test('winter policy v3 retains v2 ordinary cancellation mechanics', () => {
  const policy = buildWinterPolicyV3Document();

  assert.equal(policy.code, 'normal-stay-standard');
  assert.equal(policy.version, 3);
  assert.equal(policy.correctionWindowHours, 0);
  assert.equal(policy.correctionWindowMinDaysBeforeArrival, 0);
  assert.deepEqual(policy.refundTiers, [
    { minDaysBeforeArrival: 30, maxDaysBeforeArrival: null, refundPercent: 100 },
    { minDaysBeforeArrival: 14, maxDaysBeforeArrival: 29, refundPercent: 50 },
    { minDaysBeforeArrival: 0, maxDaysBeforeArrival: 13, refundPercent: 0 }
  ]);
  assert.equal(policy.cashRefundAdminFeeCents, 1500);
  assert.equal(policy.noShowRefundPercent, 0);
  assert.equal(policy.earlyDepartureRefundPercent, 0);
  assert.deepEqual(policy.dateTransferRules, {
    enabled: false,
    maxTransfers: 0,
    minDaysBeforeArrival: null,
    compatibleRatePlanCodes: [],
    subjectToAvailability: true,
    higherPriceDifferencePayable: true,
    replacementBecomesNonRefundable: true
  });
  assert.deepEqual(policy.nameTransferRules, {
    enabled: false,
    maxTransfers: 0,
    minDaysBeforeArrival: null,
    free: true,
    identityOnly: true
  });
});

test('winter policy v3 changes only voluntary credit timing and fee', () => {
  const policy = buildWinterPolicyV3Document();

  assert.deepEqual(policy.bookingCreditRules, {
    enabled: true,
    minDaysBeforeArrival: 0,
    creditPercent: 100,
    requiresExplicitChoice: true,
    subjectToAvailability: true
  });
  assert.match(policy.winterConditions.shared.credit, /100% of eligible settled payments/);
  assert.equal(policy.winterConditions.version, WINTER_POLICY_VERSION);
  assert.equal(policy.weatherPostponementRule.mandatoryRightsUnaffected, true);
});

test('both approved destination drafts enable requests with exact shipped disclosures', () => {
  for (const destinationKey of ['cabin', 'valley']) {
    const draft = draftDocument(destinationKey);
    assert.equal(draft.policyCode, 'normal-stay-standard');
    assert.equal(draft.policyVersion, 3);
    assert.equal(draft.startsOn, '2026-12-01');
    assert.equal(draft.endsOn, '2027-04-01');
    assert.equal(draft.creditRequestsEnabled, true);
    assert.deepEqual(draft.disclosure, DESTINATION_CONTENT[destinationKey].disclosure);
    assert.deepEqual(draft.conditions, DESTINATION_CONTENT[destinationKey].conditions);
  }
});
