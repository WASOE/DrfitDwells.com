#!/usr/bin/env node
/* eslint-disable no-console */
'use strict';

/**
 * P1 B2 hotfix — retire unpaid sessions stranded by a snapshot/hash mismatch.
 *
 * Dry-run by default. Mutations require:
 *   node retireSnapshotHashMismatchSessions.cjs --apply --confirm
 *
 * Never touches paid, finalized, leased or PI-bearing sessions. The original
 * quoteSnapshot/quoteSnapshotHash pair is retained as evidence.
 */

require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');
const CheckoutSession = require('../models/CheckoutSession');
const {
  PROTECTED_LEASE_STATUSES,
  assessSessionForSafeRestart,
  retireSessionForSafeRestart
} = require('../services/checkout/checkoutSnapshotMismatchRecoveryService');

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const confirmed = args.includes('--confirm');
const checkoutArg = args.find((a) => a.startsWith('--checkout-id='));
const limitArg = args.find((a) => a.startsWith('--limit='));
const checkoutId = checkoutArg ? checkoutArg.slice('--checkout-id='.length).trim() : null;
const limit = limitArg ? Math.max(1, Math.min(500, Number(limitArg.slice('--limit='.length)))) : 100;

if (apply && !confirmed) {
  console.error(JSON.stringify({
    ok: false,
    reason: '--apply requires --confirm'
  }));
  process.exit(2);
}

async function main() {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) throw new Error('MONGODB_URI is not configured');
  await mongoose.connect(uri, {
    autoIndex: false,
    autoCreate: false,
    readPreference: 'primary'
  });

  const filter = {
    status: { $in: ['pi_active', 'payment_required'] },
    paymentStatus: 'unpaid',
    finalizeStatus: 'open',
    canonicalPaymentIntentId: null,
    $and: [
      {
        $or: [
          { resourceLease: { $exists: false } },
          { resourceLease: null },
          { 'resourceLease.status': { $nin: PROTECTED_LEASE_STATUSES } }
        ]
      },
      {
        $or: [
          { paymentDisposition: { $exists: false } },
          { paymentDisposition: null },
          { paymentDisposition: 'none' }
        ]
      }
    ],
    ...(checkoutId ? { checkoutId } : {})
  };

  const sessions = await CheckoutSession.find(filter)
    .sort({ createdAt: 1 })
    .limit(limit)
    .lean();

  const results = [];
  for (const session of sessions) {
    const assessment = await assessSessionForSafeRestart(session);
    const row = {
      checkoutIdPrefix: `${String(session.checkoutId).slice(0, 8)}…`,
      createdAt: session.createdAt,
      eligible: assessment.eligible,
      reason: assessment.reason
    };
    if (assessment.eligible && apply) {
      const retired = await retireSessionForSafeRestart({
        checkoutId: session.checkoutId,
        expectedSessionVersion: session.sessionVersion
      });
      row.retired = retired.retired;
      row.reason = retired.reason || row.reason;
      if (retired.retired) row.newVersion = retired.session.sessionVersion;
    } else if (assessment.eligible) {
      row.retired = false;
      row.dryRun = true;
    }
    results.push(row);
  }

  const eligible = results.filter((r) => r.eligible);
  console.log(JSON.stringify({
    ok: true,
    mode: apply ? 'apply' : 'dry-run',
    scanned: sessions.length,
    eligible: eligible.length,
    retired: results.filter((r) => r.retired).length,
    results
  }, null, 2));
}

main()
  .catch((err) => {
    console.error(JSON.stringify({ ok: false, reason: err.message }));
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await mongoose.disconnect();
    } catch (_) {
      /* ignore */
    }
  });
