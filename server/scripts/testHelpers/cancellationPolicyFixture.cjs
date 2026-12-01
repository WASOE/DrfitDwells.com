'use strict';

const CancellationPolicy = require('../../models/CancellationPolicy');
const {
  validateAndNormalizeCancellationPolicy,
  buildCancellationPolicySnapshot
} = require('../../services/cancellationPolicyService');
const WinterOperationsConfig = require('../../models/WinterOperationsConfig');
const {
  buildWinterPolicyV3Document,
  DESTINATION_CONTENT
} = require('../../services/winter/winterPolicyContent');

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

async function seedWinterPolicyV3({ status = 'active', legalReviewStatus = 'approved' } = {}) {
  const normalized = validateAndNormalizeCancellationPolicy(
    buildWinterPolicyV3Document()
  );
  if (!normalized.ok) throw new Error(normalized.errors.join('; '));
  return CancellationPolicy.create({
    ...normalized.value,
    status,
    legalReviewStatus,
    legalApprovalMetadata: {
      reviewedAt: new Date('2026-11-20T00:00:00Z'),
      reviewedBy: 'legal@driftdwells.test',
      notes: null
    }
  });
}

async function seedWinterConfig({
  destinationKey = 'valley',
  status = 'active',
  version = 1,
  startsOn = '2026-12-01',
  endsOn = '2027-04-01',
  overrides = {}
} = {}) {
  const content = DESTINATION_CONTENT[destinationKey];
  return WinterOperationsConfig.create({
    key: 'winter-operations',
    destinationKey,
    version,
    status,
    startsOn,
    endsOn,
    propertyKind: destinationKey,
    accommodationKeys: destinationKey === 'cabin'
      ? ['the-cabin']
      : ['a-frame', 'lux-cabin', 'stone-house'],
    conditionsVersion: `${destinationKey}-winter-test`,
    disclosureVersion: `${destinationKey}-winter-test`,
    disclosure: { ...content.disclosure },
    conditions: content.conditions,
    policyCode: 'normal-stay-standard',
    policyVersion: 3,
    creditRequestsEnabled: false,
    legalReviewStatus: 'approved',
    legalApprovalMetadata: {
      reviewedAt: new Date('2026-11-20T00:00:00Z'),
      reviewedBy: 'legal@driftdwells.test',
      notes: null
    },
    ...overrides
  });
}

module.exports = {
  policyDocument,
  policySnapshotFixture,
  seedCancellationPolicy,
  seedDefaultCancellationPolicies,
  seedWinterPolicyV3,
  seedWinterConfig
};
