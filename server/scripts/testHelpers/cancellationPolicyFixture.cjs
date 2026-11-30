'use strict';

const CancellationPolicy = require('../../models/CancellationPolicy');
const {
  buildCancellationPolicySnapshot
} = require('../../services/cancellationPolicyService');

function policyDocument({
  code = 'normal-stay-standard',
  version = 2,
  status = 'active',
  policyType = 'normal_stay'
} = {}) {
  return {
    code,
    internalName: `${code} v${version}`,
    version,
    status,
    policyType,
    correctionWindowHours: 48,
    correctionWindowMinDaysBeforeArrival: 14,
    refundTiers: [
      { minDaysBeforeArrival: 30, maxDaysBeforeArrival: null, refundPercent: 100 },
      { minDaysBeforeArrival: 14, maxDaysBeforeArrival: 29, refundPercent: 50 },
      { minDaysBeforeArrival: 0, maxDaysBeforeArrival: 13, refundPercent: 0 }
    ],
    cashRefundAdminFeeCents: 0,
    bookingCreditRules: {
      enabled: true,
      minDaysBeforeArrival: 0,
      creditPercent: 100,
      requiresExplicitChoice: true,
      subjectToAvailability: true
    },
    noShowRefundPercent: 0,
    earlyDepartureRefundPercent: 0,
    dateTransferRules: {
      enabled: true,
      maxTransfers: 1,
      minDaysBeforeArrival: 14,
      compatibleRatePlanCodes: [],
      subjectToAvailability: true,
      higherPriceDifferencePayable: true,
      replacementBecomesNonRefundable: true
    },
    nameTransferRules: {
      enabled: true,
      maxTransfers: 1,
      minDaysBeforeArrival: 14,
      free: true,
      identityOnly: true
    },
    organizerCancellationRule: {
      allowFullRefundOrReplacement: true,
      requiresManualExecution: true,
      ordinaryWeatherNotAutomatic: true,
      statutoryExceptionManualReview: true
    },
    nonQualifyingCancellationReasons: [],
    travelInsuranceRecommendation: 'Travel insurance is recommended.',
    legalReviewStatus: 'approved',
    legalApprovalMetadata: { reviewedAt: new Date(), reviewedBy: 'test', notes: null }
  };
}

async function seedCancellationPolicy(overrides = {}) {
  return CancellationPolicy.create(policyDocument(overrides));
}

async function seedDefaultCancellationPolicies() {
  return Promise.all([
    seedCancellationPolicy({ version: 1 }),
    seedCancellationPolicy({ version: 2 })
  ]);
}

function policySnapshotFixture(code = 'normal-stay-standard', version = 2) {
  return buildCancellationPolicySnapshot(policyDocument({ code, version }));
}

module.exports = {
  policyDocument,
  policySnapshotFixture,
  seedCancellationPolicy,
  seedDefaultCancellationPolicies
};
