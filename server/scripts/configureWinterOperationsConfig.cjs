#!/usr/bin/env node
'use strict';

/**
 * Manage winter configuration per destination (property-independent).
 *
 *   (no args)                       dry-run: print planned drafts
 *   --apply                         create v1 drafts for both destinations
 *   --activate <cabin|valley> <v>   activate a validated, legally approved draft
 *
 * Draft creation is idempotent for identical content and refuses to overwrite
 * conflicting existing content. Activation is delegated to the activation
 * service (validation + safe replace). No production mutation happens unless
 * --apply / --activate are passed explicitly.
 */
const mongoose = require('mongoose');
const { DEFAULT_MONGO_URI } = require('../config/dbDefaults');
const WinterOperationsConfig = require('../models/WinterOperationsConfig');
const Cabin = require('../models/Cabin');
const CabinType = require('../models/CabinType');
const { DESTINATION_CONTENT } = require('../services/winter/winterPolicyContent');
const {
  WinterConfigActivationError,
  activateWinterConfig
} = require('../services/winter/winterConfigActivationService');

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
    creditRequestsEnabled: true,
    legalReviewStatus: 'pending'
  };
}

function contentSignature(doc) {
  return JSON.stringify({
    startsOn: doc.startsOn,
    endsOn: doc.endsOn,
    propertyKind: doc.propertyKind,
    accommodationKeys: [...(doc.accommodationKeys || [])].map((k) => String(k).toLowerCase()).sort(),
    conditionsVersion: doc.conditionsVersion,
    disclosureVersion: doc.disclosureVersion,
    disclosure: doc.disclosure,
    conditions: doc.conditions,
    policyCode: doc.policyCode,
    policyVersion: doc.policyVersion,
    creditRequestsEnabled: doc.creditRequestsEnabled
  });
}

async function resolveActiveAccommodation(slug, destinationKey) {
  const normalized = String(slug).trim().toLowerCase();
  const query = { slug: normalized, propertyKind: destinationKey, isActive: true };
  const cabin = await Cabin.findOne(query).select('_id').lean();
  if (cabin) return true;
  const cabinType = await CabinType.findOne(query).select('_id').lean();
  return Boolean(cabinType);
}

async function connect() {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI || DEFAULT_MONGO_URI;
  await mongoose.connect(uri);
  // Ensure declared indexes (including the active-config uniqueness guard) exist.
  await WinterOperationsConfig.syncIndexes();
}

async function createDrafts() {
  const results = [];
  for (const destinationKey of DESTINATIONS) {
    const draft = draftDocument(destinationKey);
    const existing = await WinterOperationsConfig.findOne({
      key: 'winter-operations',
      destinationKey,
      version: 1
    }).lean();
    if (existing) {
      if (contentSignature(existing) === contentSignature(draft)) {
        results.push({ status: 'already_exists', destinationKey, version: 1 });
      } else {
        results.push({ status: 'conflict', destinationKey, version: 1 });
      }
      continue;
    }
    await WinterOperationsConfig.create(draft);
    results.push({ status: 'created_draft', destinationKey, version: 1 });
  }
  return results;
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

  await connect();

  if (activateIdx >= 0) {
    const destinationKey = String(args[activateIdx + 1] || '').trim();
    const version = Number(args[activateIdx + 2]);
    if (!DESTINATIONS.includes(destinationKey) || !Number.isInteger(version)) {
      throw new Error('Usage: --apply --activate <cabin|valley> <version>');
    }
    try {
      const result = await activateWinterConfig(
        { destinationKey, version },
        { resolveAccommodation: resolveActiveAccommodation }
      );
      console.log(JSON.stringify({ status: 'activated', ...result }));
    } catch (error) {
      if (error instanceof WinterConfigActivationError) {
        console.error(JSON.stringify({ status: 'activation_refused', code: error.code, message: error.message, details: error.details || null }));
        process.exitCode = 2;
      } else {
        throw error;
      }
    }
    await mongoose.disconnect();
    return;
  }

  const results = await createDrafts();
  for (const result of results) {
    console.log(JSON.stringify(result));
  }
  if (results.some((r) => r.status === 'conflict')) {
    console.error('Refused to overwrite conflicting existing winter configuration content.');
    process.exitCode = 2;
  }
  await mongoose.disconnect();
}

if (require.main === module) {
  main().catch(async (error) => {
    console.error(error?.message || error);
    try { await mongoose.disconnect(); } catch {}
    process.exit(1);
  });
}

module.exports = {
  DESTINATIONS,
  draftDocument,
  contentSignature
};
