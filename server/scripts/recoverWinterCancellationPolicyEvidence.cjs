#!/usr/bin/env node
/* eslint-disable no-console */
'use strict';

/**
 * Historical winter cancellation-policy evidence recovery (audit-first).
 *
 * The 2026 winter release skew left some confirmed reservations without a
 * frozen cancellation-policy snapshot or legal-acceptance identity. This tool
 * reconstructs the EXACT identity the guest accepted at checkout from
 * authoritative persisted evidence:
 *
 *   1. booking frozen snapshots (already protected → no action),
 *   2. booking.legalAcceptance identity (already present → no action),
 *   3. CheckoutSession.finalizeIntent.legalAcceptance (hash-verified),
 *   4. CheckoutSession.quoteSnapshot.cancellationPolicySnapshot,
 *   5. optional Stripe PaymentIntent metadata (exact key match only).
 *
 * It never invents a policy, never substitutes the current/latest version and
 * never rewrites contractual terms. Apply mode only copies the exact recorded
 * identity into an absent booking.legalAcceptance field and records provenance
 * in booking.policyEvidenceRecovery.
 *
 * Dry-run by default:
 *   node server/scripts/recoverWinterCancellationPolicyEvidence.cjs
 *   node server/scripts/recoverWinterCancellationPolicyEvidence.cjs --apply \
 *     --confirm-evidence-recovery
 */

const { loadServerEnv } = require('../config/loadServerEnv');

loadServerEnv();

const mongoose = require('mongoose');
const crypto = require('node:crypto');
const Booking = require('../models/Booking');
const CheckoutSession = require('../models/CheckoutSession');
const CancellationPolicy = require('../models/CancellationPolicy');
const { DEFAULT_MONGO_URI } = require('../config/dbDefaults');
const { hashFinalizeIntent } = require('../services/checkout/finalizeIntentService');
const { frozenPolicy } = require('../services/cancellationPolicyEvidenceService');

const DEFAULT_FROM = '2026-10-01';
const DEFAULT_TO = '2027-03-31';
const RECOVERED_BY = 'recoverWinterCancellationPolicyEvidence';

function normalizeIdentity(raw) {
  if (!raw) return null;
  const code = raw.code != null ? String(raw.code).trim().toLowerCase() : '';
  const version = raw.version != null ? Number(raw.version) : NaN;
  if (!code || !Number.isInteger(version) || version < 1) return null;
  return { code, version };
}

function identityKey(identity) {
  return identity ? `${identity.code}@${identity.version}` : null;
}

function digestEvidence(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value || null)).digest('hex');
}

function legalAcceptanceIdentity(booking) {
  const legal = booking?.legalAcceptance || {};
  return normalizeIdentity({
    code: legal.cancellationPolicyCode,
    version: legal.cancellationPolicyVersion
  });
}

function sessionFinalizeIdentity(session) {
  const legal = session?.finalizeIntent?.legalAcceptance || {};
  const identity = normalizeIdentity({
    code: legal.cancellationPolicyCode,
    version: legal.cancellationPolicyVersion
  });
  if (!identity) return null;
  return {
    identity,
    url: legal.cancellationPolicyUrl || null,
    evidence: {
      source: 'checkout_session_finalize_intent',
      finalizeIntentHash: session.finalizeIntentHash || null,
      quoteSnapshotHash: session.quoteSnapshotHash || null,
      sessionId: String(session._id),
      legalAcceptance: legal
    }
  };
}

function sessionQuoteIdentity(session) {
  const snapshot =
    session?.quoteSnapshot?.cancellationPolicySnapshot ||
    session?.quoteSnapshot?.cancellationPolicy ||
    null;
  const identity = normalizeIdentity({
    code: snapshot?.code,
    version: snapshot?.version
  });
  if (!identity) return null;
  return {
    identity,
    url: snapshot?.url || null,
    evidence: {
      source: 'checkout_session_quote_snapshot',
      quoteSnapshotHash: session.quoteSnapshotHash || null,
      sessionId: String(session._id)
    }
  };
}

function stripeIdentity(pi) {
  const metadata = pi?.metadata || {};
  const identity = normalizeIdentity({
    code: metadata.cancellationPolicyCode || metadata.cancellation_policy_code,
    version:
      metadata.cancellationPolicyVersion || metadata.cancellation_policy_version
  });
  return identity ? { identity, url: metadata.cancellationPolicyUrl || null } : null;
}

/**
 * Pure decision for one booking, given its session and already-validated
 * policy existence. Never falls back to "latest".
 */
function classifyBookingPolicyEvidence({
  booking,
  session = null,
  stripePi = null,
  policyExists = () => true,
  verifyFinalizeHash = true
}) {
  const frozen = frozenPolicy(booking);
  if (frozen) {
    return { status: 'already_protected', source: 'frozen_snapshot' };
  }
  const accepted = legalAcceptanceIdentity(booking);
  if (accepted) {
    return {
      status: 'already_accepted',
      identity: accepted,
      source: 'legal_acceptance'
    };
  }

  const candidates = [];
  let integrityFailure = null;
  if (session) {
    if (
      verifyFinalizeHash &&
      session.finalizeIntent &&
      session.finalizeIntentHash &&
      hashFinalizeIntent(session.finalizeIntent) !== session.finalizeIntentHash
    ) {
      integrityFailure = {
        status: 'integrity_failed',
        source: 'checkout_session_finalize_intent',
        reason: 'finalize_intent_hash_mismatch',
        sessionId: String(session._id)
      };
    } else {
      const finalize = sessionFinalizeIdentity(session);
      if (finalize) candidates.push(finalize);
      const quote = sessionQuoteIdentity(session);
      if (quote) candidates.push(quote);
    }
  }
  if (stripePi) {
    const stripe = stripeIdentity(stripePi);
    if (stripe) candidates.push({ ...stripe, evidence: { source: 'stripe_payment_intent' } });
  }

  if (integrityFailure) return integrityFailure;

  const unique = new Map();
  for (const candidate of candidates) {
    // First authoritative source wins (finalize intent > quote snapshot >
    // Stripe metadata) when the identity is identical.
    if (!unique.has(identityKey(candidate.identity))) {
      unique.set(identityKey(candidate.identity), candidate);
    }
  }
  if (unique.size > 1) {
    return {
      status: 'conflict',
      reason: 'multiple_authoritative_identities',
      candidates: candidates.map((candidate) => ({
        identity: candidate.identity,
        source: candidate.evidence?.source || null
      }))
    };
  }
  if (unique.size === 1) {
    const [candidate] = unique.values();
    if (!policyExists(candidate.identity)) {
      return {
        status: 'policy_not_found',
        identity: candidate.identity,
        source: candidate.evidence?.source || null
      };
    }
    return {
      status: 'recoverable',
      identity: candidate.identity,
      url: candidate.url || null,
      source: candidate.evidence?.source || null,
      evidence: candidate.evidence
    };
  }

  return {
    status: 'missing',
    reason: session
      ? 'session_has_no_policy_identity'
      : 'no_checkout_session_linked',
    checkoutId: booking?.checkoutId || null,
    checkoutSessionId: booking?.checkoutSessionId
      ? String(booking.checkoutSessionId)
      : null
  };
}

function parseArgs(argv) {
  const out = {
    from: DEFAULT_FROM,
    to: DEFAULT_TO,
    apply: false,
    confirmed: false,
    strict: false,
    limit: null,
    bookingId: null,
    includeCancelled: false,
    openReview: false
  };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--from') out.from = argv[++i];
    else if (arg === '--to') out.to = argv[++i];
    else if (arg === '--limit') out.limit = Number.parseInt(argv[++i], 10);
    else if (arg === '--booking') out.bookingId = argv[++i];
    else if (arg === '--include-cancelled') out.includeCancelled = true;
    else if (arg === '--open-review') out.openReview = true;
    else if (arg === '--strict') out.strict = true;
    else if (arg === '--apply') out.apply = true;
    else if (arg === '--confirm-evidence-recovery') out.confirmed = true;
  }
  return out;
}

async function runRecovery(args, deps = {}) {
  const BookingModel = deps.Booking || Booking;
  const SessionModel = deps.CheckoutSession || CheckoutSession;
  const PolicyModel = deps.CancellationPolicy || CancellationPolicy;
  const now = deps.now || new Date();

  if (args.apply && !args.confirmed) {
    throw new Error('Refusing --apply without --confirm-evidence-recovery');
  }

  const from = new Date(`${args.from}T00:00:00.000Z`);
  const to = new Date(`${args.to}T23:59:59.999Z`);
  const statuses = args.includeCancelled
    ? ['confirmed', 'checked_in', 'completed', 'cancelled']
    : ['confirmed', 'checked_in', 'completed'];
  const filter = {
    checkIn: { $gte: from, $lte: to },
    status: { $in: statuses },
    isTest: { $ne: true },
    archivedAt: null,
    // Group child rows are suppressed by design; their contract is the parent
    // LocationBooking. Auditing them individually would double-count.
    suppressGuestEmail: { $ne: true }
  };
  if (args.bookingId) filter._id = args.bookingId;

  let query = BookingModel.find(filter)
    .select(
      '_id status checkIn checkOut checkoutId checkoutSessionId legalAcceptance ' +
        'resourceFinalizationSnapshot cancellationPolicySnapshot chosenPaymentScheduleSnapshot totalPrice'
    )
    .sort({ checkIn: 1 });
  if (args.limit != null) query = query.limit(Math.max(1, args.limit));
  const bookings = await query.lean();

  const rows = [];
  for (const booking of bookings) {
    // eslint-disable-next-line no-await-in-loop
    const session = await loadSessionForBookingForModel(SessionModel, booking);
    let stripePi = null;
    if (deps.retrievePaymentIntent && booking.stripePaymentIntentId) {
      try {
        // eslint-disable-next-line no-await-in-loop
        stripePi = await deps.retrievePaymentIntent(booking.stripePaymentIntentId);
      } catch {
        stripePi = null;
      }
    }
    rows.push({
      bookingId: String(booking._id),
      checkIn: booking.checkIn,
      status: booking.status,
      totalPrice: booking.totalPrice ?? null,
      booking,
      session,
      stripePi
    });
  }

  // Validate exact policy existence in one pass.
  const identities = new Map();
  for (const row of rows) {
    const accepted = legalAcceptanceIdentity(row.booking);
    if (accepted) identities.set(identityKey(accepted), accepted);
    const finalize = row.session ? sessionFinalizeIdentity(row.session) : null;
    if (finalize) identities.set(identityKey(finalize.identity), finalize.identity);
    const quote = row.session ? sessionQuoteIdentity(row.session) : null;
    if (quote) identities.set(identityKey(quote.identity), quote.identity);
  }
  const policyKeys = await PolicyModel.find({
    $or: [...identities.values()].map((identity) => ({
      code: identity.code,
      version: identity.version
    }))
  })
    .select('code version')
    .lean();
  const existingPolicies = new Set(
    policyKeys.map((policy) => `${policy.code}@${policy.version}`)
  );

  const results = [];
  for (const row of rows) {
    const decision = classifyBookingPolicyEvidence({
      booking: row.booking,
      session: row.session,
      stripePi: row.stripePi,
      verifyFinalizeHash: deps.verifyFinalizeHash !== false,
      policyExists: (identity) => existingPolicies.has(identityKey(identity))
    });
    results.push({
      bookingId: row.bookingId,
      checkIn: row.checkIn,
      status: row.status,
      totalPrice: row.totalPrice,
      decision
    });
  }

  let applied = 0;
  let reviewsOpened = 0;
  if (args.apply) {
    for (const row of results) {
      if (row.decision.status !== 'recoverable') continue;
      const source = rows.find((item) => item.bookingId === row.bookingId);
      const identity = row.decision.identity;
      // eslint-disable-next-line no-await-in-loop
      const res = await BookingModel.updateOne(
        {
          _id: row.bookingId,
          $or: [
            { 'legalAcceptance.cancellationPolicyCode': { $exists: false } },
            { 'legalAcceptance.cancellationPolicyCode': null },
            { 'legalAcceptance.cancellationPolicyCode': '' }
          ]
        },
        {
          $set: {
            'legalAcceptance.cancellationPolicyCode': identity.code,
            'legalAcceptance.cancellationPolicyVersion': identity.version,
            ...(row.decision.url
              ? { 'legalAcceptance.cancellationPolicyUrl': row.decision.url }
              : {}),
            policyEvidenceRecovery: {
              source: row.decision.source,
              recoveredAt: now,
              recoveredBy: RECOVERED_BY,
              checkoutSessionId: source?.session ? String(source.session._id) : null,
              finalizeIntentHash: source?.session?.finalizeIntentHash || null,
              quoteSnapshotHash: source?.session?.quoteSnapshotHash || null,
              cancellationPolicyCode: identity.code,
              cancellationPolicyVersion: identity.version,
              cancellationPolicyUrl: row.decision.url || null,
              evidenceDigest: digestEvidence(row.decision.evidence || row.decision)
            }
          }
        }
      );
      applied += Number(res.modifiedCount || 0);
    }
  }

  if (args.openReview) {
    const { openManualReviewItem } = require('../services/ops/ingestion/manualReviewService');
    for (const row of results) {
      if (!['missing', 'conflict', 'integrity_failed', 'policy_not_found'].includes(row.decision.status)) {
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      const item = await openManualReviewItem({
        category: 'cancellation_policy_evidence_missing',
        severity: 'high',
        entityType: 'Booking',
        entityId: row.bookingId,
        title: 'Historical cancellation-policy evidence requires review',
        details:
          'No single authoritative policy identity could be proven from persisted evidence. ' +
          'Do not assume the current policy. Resolve only with the exact accepted legacy identity.',
        provenance: {
          source: RECOVERED_BY,
          sourceReference: 'winter_policy_evidence'
        },
        evidence: {
          decision: row.decision,
          checkIn: row.checkIn
        }
      });
      if (item) reviewsOpened += 1;
    }
  }

  const byStatus = {};
  const byReason = {};
  for (const row of results) {
    byStatus[row.decision.status] = (byStatus[row.decision.status] || 0) + 1;
    if (row.decision.reason) {
      byReason[row.decision.reason] = (byReason[row.decision.reason] || 0) + 1;
    }
  }
  const excludedGroupChildren = await BookingModel.countDocuments({
    checkIn: { $gte: from, $lte: to },
    status: { $in: statuses },
    isTest: { $ne: true },
    archivedAt: null,
    suppressGuestEmail: true
  });

  return {
    dryRun: !args.apply,
    at: now.toISOString(),
    window: { from: args.from, to: args.to },
    scanned: results.length,
    excludedGroupChildren,
    byStatus,
    byReason,
    applied,
    reviewsOpened,
    results
  };
}

async function loadSessionForBookingForModel(SessionModel, booking) {
  if (booking.checkoutSessionId) {
    const byId = await SessionModel.findById(booking.checkoutSessionId)
      .select('finalizeIntent finalizeIntentHash quoteSnapshot quoteSnapshotHash checkoutId paymentIntentId')
      .lean();
    if (byId) return byId;
  }
  if (booking.checkoutId) {
    return SessionModel.findOne({ checkoutId: booking.checkoutId })
      .select('finalizeIntent finalizeIntentHash quoteSnapshot quoteSnapshotHash checkoutId paymentIntentId')
      .lean();
  }
  return null;
}

async function main() {
  const args = parseArgs(process.argv);
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI || DEFAULT_MONGO_URI;
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
  try {
    const report = await runRecovery(args);
    console.log(JSON.stringify({ source: 'winter-policy-evidence-recovery', ...report }, null, 2));
    if (args.strict && (report.byStatus.missing || report.byStatus.conflict || report.byStatus.integrity_failed)) {
      process.exitCode = 2;
    }
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(
      JSON.stringify({
        source: 'winter-policy-evidence-recovery',
        status: 'error',
        error: err?.message || String(err)
      })
    );
    process.exitCode = 1;
  });
}

module.exports = {
  runRecovery,
  classifyBookingPolicyEvidence,
  parseArgs,
  normalizeIdentity,
  identityKey,
  sessionFinalizeIdentity,
  sessionQuoteIdentity
};
