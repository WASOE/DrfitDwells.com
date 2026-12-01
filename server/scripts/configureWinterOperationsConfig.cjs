#!/usr/bin/env node
'use strict';

/**
 * Create/activate winter configuration per destination.
 * Dry-run by default. --apply creates drafts for both destinations.
 * --activate <destinationKey> <version> activates only a legally approved draft.
 */
const mongoose = require('mongoose');
const { DEFAULT_MONGO_URI } = require('../config/dbDefaults');
const WinterOperationsConfig = require('../models/WinterOperationsConfig');
const {
  WINTER_POLICY_VERSION,
  DESTINATION_CONTENT
} = require('../services/winter/winterPolicyContent');

const DESTINATIONS = ['cabin', 'valley'];

function draftDocument(destinationKey) {
  const content = DESTINATION_CONTENT[destinationKey];
  return {
    key: 'winter-operations',
    destinationKey,
    version: 1,
    status: 'draft',
    startsOn: '2026-12-01',
    endsOn: '2027-04-01',
    propertyKind: destinationKey,
    accommodationKeys: destinationKey === 'cabin' ? ['the-cabin'] : ['a-frame', 'lux-cabin', 'stone-house'],
    conditionsVersion: `${destinationKey}-winter-2026-12-01-v1`,
    disclosureVersion: `${destinationKey}-winter-2026-12-01-v1`,
    disclosure: { ...content.disclosure },
    conditions: content.conditions,
    policyCode: 'normal-stay-standard',
    policyVersion: 3,
    creditRequestsEnabled: false,
    legalReviewStatus: 'pending'
  };
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const activateIdx = args.indexOf('--activate');

  if (!apply) {
    console.log(JSON.stringify({
      status: 'dry_run',
      drafts: DESTINATIONS.map((d) => ({ destinationKey: d, version: 1 }))
    }));
    return;
  }

  const uri = process.env.MONGODB_URI || process.env.MONGO_URI || DEFAULT_MONGO_URI;
  await mongoose.connect(uri);

  if (activateIdx >= 0) {
    const destinationKey = String(args[activateIdx + 1] || '').trim();
    const version = Number(args[activateIdx + 2]);
    if (!DESTINATIONS.includes(destinationKey) || !Number.isInteger(version)) {
      throw new Error('Usage: --activate <cabin|valley> <version>');
    }
    const target = await WinterOperationsConfig.findOne({
      key: 'winter-operations',
      destinationKey,
      version
    });
    if (!target) throw new Error('Configuration version not found');
    if (target.legalReviewStatus !== 'approved') {
      throw new Error('Configuration requires legal approval before activation');
    }
    await WinterOperationsConfig.updateMany(
      { key: 'winter-operations', destinationKey, status: 'active', _id: { $ne: target._id } },
      { $set: { status: 'retired' } }
    );
    target.status = 'active';
    await target.save();
    console.log(JSON.stringify({ status: 'activated', destinationKey, version }));
    await mongoose.disconnect();
    return;
  }

  for (const destinationKey of DESTINATIONS) {
    const existing = await WinterOperationsConfig.findOne({
      key: 'winter-operations',
      destinationKey,
      version: 1
    }).lean();
    if (existing) {
      console.log(JSON.stringify({ status: 'already_exists', destinationKey, version: 1 }));
    } else {
      await WinterOperationsConfig.create(draftDocument(destinationKey));
      console.log(JSON.stringify({ status: 'created_draft', destinationKey, version: 1 }));
    }
  }
  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error(error?.message || error);
  try { await mongoose.disconnect(); } catch {}
  process.exit(1);
});
