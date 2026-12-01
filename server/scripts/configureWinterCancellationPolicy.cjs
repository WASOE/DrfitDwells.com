#!/usr/bin/env node
'use strict';

/**
 * Create the draft winter cancellation policy v3.
 * Dry-run by default; requires --apply. Never activates or edits v1/v2.
 */
const mongoose = require('mongoose');
const { DEFAULT_MONGO_URI } = require('../config/dbDefaults');
const CancellationPolicy = require('../models/CancellationPolicy');
const {
  validateAndNormalizeCancellationPolicy
} = require('../services/cancellationPolicyService');
const { buildWinterPolicyV3Document } = require('../services/winter/winterPolicyContent');

function contentSignature(policy) {
  return JSON.stringify({
    code: policy.code,
    version: policy.version,
    policyType: policy.policyType,
    correctionWindowHours: policy.correctionWindowHours,
    correctionWindowMinDaysBeforeArrival: policy.correctionWindowMinDaysBeforeArrival,
    refundTiers: policy.refundTiers,
    cashRefundAdminFeeCents: policy.cashRefundAdminFeeCents,
    bookingCreditRules: policy.bookingCreditRules,
    noShowRefundPercent: policy.noShowRefundPercent,
    earlyDepartureRefundPercent: policy.earlyDepartureRefundPercent,
    dateTransferRules: policy.dateTransferRules,
    nameTransferRules: policy.nameTransferRules,
    organizerCancellationRule: policy.organizerCancellationRule,
    nonQualifyingCancellationReasons: policy.nonQualifyingCancellationReasons,
    winterConditions: policy.winterConditions,
    weatherPostponementRule: policy.weatherPostponementRule,
    travelInsuranceRecommendation: policy.travelInsuranceRecommendation
  });
}

async function main() {
  const apply = process.argv.includes('--apply');
  const doc = buildWinterPolicyV3Document();
  const normalized = validateAndNormalizeCancellationPolicy(doc);
  if (!normalized.ok) throw new Error(`Invalid draft policy: ${normalized.errors.join('; ')}`);
  if (!apply) {
    console.log(JSON.stringify({ status: 'dry_run', policy: { code: doc.code, version: doc.version } }));
    return;
  }
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI || DEFAULT_MONGO_URI;
  await mongoose.connect(uri);
  const existing = await CancellationPolicy.findOne({ code: doc.code, version: doc.version }).lean();
  if (existing) {
    if (contentSignature(existing) === contentSignature(normalized.value)) {
      console.log(JSON.stringify({ status: 'already_exists', code: doc.code, version: doc.version }));
    } else {
      console.error(JSON.stringify({
        status: 'conflict',
        code: doc.code,
        version: doc.version,
        message: 'Refusing to overwrite conflicting existing policy content'
      }));
      process.exitCode = 2;
    }
  } else {
    await CancellationPolicy.create(normalized.value);
    console.log(JSON.stringify({ status: 'created_draft', code: doc.code, version: doc.version }));
  }
  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error(error?.message || error);
  try { await mongoose.disconnect(); } catch {}
  process.exit(1);
});
