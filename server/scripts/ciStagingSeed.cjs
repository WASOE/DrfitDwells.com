/**
 * Synthetic inventory for the ephemeral CI database only.
 * Refuses any URI that is not the loopback CI database.
 */
const mongoose = require('mongoose');
const { assertReleaseCiStagingEnv, DATABASE_NAME } = require('../config/assertReleaseCiStaging');

async function main() {
  assertReleaseCiStagingEnv();
  const uri = process.env.MONGODB_URI;
  let connected = false;
  for (let attempt = 1; attempt <= 20 && !connected; attempt += 1) {
    try {
      await mongoose.connect(uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 2000 });
      connected = true;
    } catch (error) {
      await mongoose.disconnect().catch(() => {});
      if (attempt === 20) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  if (mongoose.connection.name !== DATABASE_NAME) {
    throw new Error(`Connected to ${mongoose.connection.name}, not ${DATABASE_NAME}.`);
  }
  if (process.argv.includes('--drop')) {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    return;
  }

  const Cabin = require('../models/Cabin');
  const GiftVoucher = require('../models/GiftVoucher');
  const CreatorPartner = require('../models/CreatorPartner');
  const CancellationPolicy = require('../models/CancellationPolicy');
  const RatePlan = require('../models/RatePlan');

  await Cabin.deleteMany({ slug: 'ci-staging-cabin' });
  await Cabin.create({
    name: 'CI Staging Cabin',
    slug: 'ci-staging-cabin',
    description: 'Synthetic cabin used only by the isolated release-safety database.',
    capacity: 4,
    pricePerNight: 100,
    minNights: 1,
    imageUrl: '/uploads/ci-staging/cabin.jpg',
    location: 'Isolated CI staging',
    isActive: true,
    archivedAt: null,
    inventoryMode: 'single'
  });

  // Synthetic active cancellation policy required by quote-to-booking snapshots.
  await CancellationPolicy.updateOne(
    { code: 'normal-stay-standard', version: 2 },
    {
      $set: {
        internalName: 'CI staging normal stay policy v2',
        status: 'active',
        policyType: 'normal_stay',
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
        legalReviewStatus: 'approved'
      }
    },
    { upsert: true }
  );

  await RatePlan.deleteMany({ code: 'ci-staging-winter', version: 1 });
  await RatePlan.create({
    code: 'ci-staging-winter',
    internalName: 'CI staging winter seasonal rate',
    version: 1,
    status: 'active',
    type: 'seasonal_stay',
    currency: 'EUR',
    arrivalWindowStart: new Date('2020-01-01T00:00:00.000Z'),
    arrivalWindowEnd: new Date('2100-12-31T00:00:00.000Z'),
    minNights: 1,
    inventoryMode: 'shared',
    requiresFullPayment: true,
    cancellationPolicyCode: 'normal-stay-standard',
    cancellationPolicyVersion: 2,
    inclusions: [],
    accommodations: [
      {
        accommodationKey: 'ci-staging-cabin',
        entityType: 'cabin',
        pricingMethod: 'nightly_per_unit',
        nightlyPerUnitAmount: 150
      }
    ]
  });

  await GiftVoucher.collection.createIndex(
    { purchaseRequestId: 1 },
    {
      unique: true,
      name: 'gift_voucher_purchase_request_unique',
      partialFilterExpression: { purchaseRequestId: { $type: 'string' } }
    }
  );
  await CreatorPartner.collection.createIndex(
    { 'referral.ownedCodes': 1 },
    { unique: true, name: 'referral_ownedCodes_1' }
  );
  await mongoose.connection.db.collection('cistagingruns').updateOne(
    { _id: 'current' },
    { $set: { runId: String(process.env.CI_STAGING_RUN_ID || ''), createdAt: new Date() } },
    { upsert: true }
  );
  await mongoose.disconnect();
}

main().catch((error) => {
  console.error(String(error.message || error).replace(/mongodb(\+srv)?:\/\/\S+/gi, 'mongodb://[redacted]'));
  process.exit(1);
});
