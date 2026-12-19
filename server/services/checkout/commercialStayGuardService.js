'use strict';

const mongoose = require('mongoose');
const Booking = require('../../models/Booking');
const CheckoutSession = require('../../models/CheckoutSession');
const {
  CHECKOUT_SESSION_ERROR_CODES,
  CheckoutSessionError
} = require('./checkoutSessionErrors');
const {
  getMultiUnitPaidOrphanRecoveryContext,
  assertMultiUnitPaidOrphanRecoveryContext
} = require('./multiUnitPaidOrphanRecoveryCapability');

const BLOCKING_COMMERCIAL_STAY_BOOKING_STATUSES = ['pending', 'confirmed', 'in_house'];

const BLOCKING_COMMERCIAL_STAY_SESSION_FINALIZE_STATUSES = ['in_progress', 'finalized'];

function normalizeFingerprint(commercialStayFingerprint) {
  return String(commercialStayFingerprint || '').trim();
}

/**
 * B2 — normalized cross-checkout commercial-stay coordination key.
 * `guest email + entity type + entity id + Sofia date-only stay`. Exempts OPS/manual/
 * group reservations and multi-unit quantity products (caller passes null to skip the
 * claim while still running the read-only conflict check).
 */
function deriveCommercialStayKey({
  guestEmail,
  entityType,
  entityId,
  checkInDateOnly,
  checkOutDateOnly
} = {}) {
  const email = String(guestEmail || '').trim().toLowerCase();
  const type = String(entityType || '').trim().toLowerCase();
  const id = String(entityId || '').trim();
  const checkIn = String(checkInDateOnly || '').trim();
  const checkOut = String(checkOutDateOnly || '').trim();
  if (!email || !type || !id || !checkIn || !checkOut) return null;
  return `commercial|${type}|${id}|${email}|${checkIn}|${checkOut}`;
}

function requireCommercialStayFingerprint(commercialStayFingerprint) {
  const fp = normalizeFingerprint(commercialStayFingerprint);
  if (!fp) {
    throw new CheckoutSessionError(
      CHECKOUT_SESSION_ERROR_CODES.COMMERCIAL_STAY_FINGERPRINT_REQUIRED,
      'commercialStayFingerprint is required'
    );
  }
  return fp;
}

function toObjectId(value) {
  if (value == null || value === '') {
    return null;
  }
  if (value instanceof mongoose.Types.ObjectId) {
    return value;
  }
  return new mongoose.Types.ObjectId(String(value));
}

/**
 * Mongo filter for blocking Booking rows with the same commercial stay fingerprint.
 */
function buildCommercialStayConflictQuery({
  commercialStayFingerprint,
  excludeCheckoutId,
  excludeBookingId
}) {
  const fp = requireCommercialStayFingerprint(commercialStayFingerprint);

  const query = {
    commercialStayFingerprint: fp,
    status: { $in: BLOCKING_COMMERCIAL_STAY_BOOKING_STATUSES },
    $or: [{ archivedAt: null }, { archivedAt: { $exists: false } }]
  };

  const exclusions = [];
  if (excludeCheckoutId) {
    exclusions.push({ checkoutId: { $ne: String(excludeCheckoutId).trim() } });
  }
  const excludeBookingObjectId = toObjectId(excludeBookingId);
  if (excludeBookingObjectId) {
    exclusions.push({ _id: { $ne: excludeBookingObjectId } });
  }

  if (exclusions.length === 0) {
    return query;
  }
  return { $and: [query, ...exclusions] };
}

function buildSessionConflictQuery(commercialStayFingerprint, excludeCheckoutId) {
  const fp = requireCommercialStayFingerprint(commercialStayFingerprint);
  const query = {
    stayFingerprint: fp,
    finalizeStatus: { $in: BLOCKING_COMMERCIAL_STAY_SESSION_FINALIZE_STATUSES }
  };
  if (excludeCheckoutId) {
    query.checkoutId = { $ne: String(excludeCheckoutId).trim() };
  }
  return query;
}

function mapBookingConflict(doc) {
  return {
    bookingId: String(doc._id),
    checkoutId: doc.checkoutId || null,
    status: doc.status,
    createdAt: doc.createdAt,
    commercialStayFingerprint: doc.commercialStayFingerprint
  };
}

function mapSessionConflict(doc) {
  return {
    checkoutId: doc.checkoutId,
    bookingId: doc.bookingId ? String(doc.bookingId) : null,
    finalizeStatus: doc.finalizeStatus,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt
  };
}

function buildConflictDetails(bookingConflicts, sessionConflicts) {
  return {
    bookingConflictCount: bookingConflicts.length,
    sessionConflictCount: sessionConflicts.length,
    bookingConflicts,
    sessionConflicts
  };
}

/**
 * Read-only lookup for blocking commercial stay conflicts (bookings + checkout sessions).
 */
async function findCommercialStayConflicts({
  commercialStayFingerprint,
  checkoutId,
  bookingId
}) {
  requireCommercialStayFingerprint(commercialStayFingerprint);

  const bookingQuery = buildCommercialStayConflictQuery({
    commercialStayFingerprint,
    excludeCheckoutId: checkoutId,
    excludeBookingId: bookingId
  });
  const sessionQuery = buildSessionConflictQuery(commercialStayFingerprint, checkoutId);

  const [bookingDocs, sessionDocs] = await Promise.all([
    Booking.find(bookingQuery)
      .select('_id checkoutId status createdAt commercialStayFingerprint')
      .lean(),
    CheckoutSession.find(sessionQuery)
      .select('checkoutId bookingId finalizeStatus createdAt updatedAt')
      .lean()
  ]);

  const bookingConflicts = bookingDocs.map(mapBookingConflict);
  const sessionConflicts = sessionDocs.map(mapSessionConflict);
  const hasConflict = bookingConflicts.length > 0 || sessionConflicts.length > 0;

  return {
    hasConflict,
    bookingConflicts,
    sessionConflicts
  };
}

/**
 * Throws when a blocking commercial stay conflict exists; otherwise returns { ok: true }.
 *
 * S0 recovery exclusivity bypass requires branded ALS + independently derived identities
 * from finalization data (NOT copied from the ALS store).
 */
async function assertNoCommercialStayConflict({
  commercialStayFingerprint,
  checkoutId,
  bookingId,
  checkoutSessionId = null,
  paymentIntentId = null,
  cabinTypeId = null,
  evidenceDigest = null
}) {
  requireCommercialStayFingerprint(commercialStayFingerprint);

  const store = getMultiUnitPaidOrphanRecoveryContext();
  if (store) {
    // Independently supplied identities only — never echo store fields into expectedScope.
    assertMultiUnitPaidOrphanRecoveryContext(
      {
        checkoutId: String(checkoutId || ''),
        checkoutSessionId,
        paymentIntentId,
        cabinTypeId,
        evidenceDigest
      },
      { operation: 'commercial_stay_bypass' }
    );
    return { ok: true, recoveryBypass: true };
  }

  const conflicts = await findCommercialStayConflicts({
    commercialStayFingerprint,
    checkoutId,
    bookingId
  });

  if (!conflicts.hasConflict) {
    return { ok: true };
  }

  const details = buildConflictDetails(conflicts.bookingConflicts, conflicts.sessionConflicts);

  const inProgressSession = conflicts.sessionConflicts.find(
    (row) => row.finalizeStatus === 'in_progress'
  );
  if (inProgressSession) {
    throw new CheckoutSessionError(
      CHECKOUT_SESSION_ERROR_CODES.FINALIZE_IN_PROGRESS,
      'Checkout finalization is already in progress for this commercial stay',
      details
    );
  }

  throw new CheckoutSessionError(
    CHECKOUT_SESSION_ERROR_CODES.DUPLICATE_STAY_CONFLICT,
    'A booking or checkout session already exists for this commercial stay',
    details
  );
}

/**
 * Atomically acquire (or prove already-held) the exclusive commercial-stay live claim.
 * The unique partial index on `{ commercialStayKey: 1 }` where `isLive: true` enforces at most
 * one live claim across all checkoutIds for the same commercial stay.
 *
 * When the same checkoutId already holds the live claim (idempotent retry) the existing document
 * is returned. When a different checkoutId holds it the create fails with E11000 → caller
 * interprets as DUPLICATE_STAY_CONFLICT.
 *
 * On success returns the created (or re-found) live CheckoutResourceAttempt.
 * On E11000 returns null — caller should interpret as a proven concurrent duplicate.
 */
async function acquireCommercialStayLiveClaim({
  checkoutId,
  guestEmail,
  entityType,
  entityId,
  checkInDateOnly,
  checkOutDateOnly,
  quoteSnapshotHash,
  generation,
  startedAt,
  bundleValidUntil,
  existingAttemptId = null
} = {}) {
  const CheckoutResourceAttempt = require('../../models/CheckoutResourceAttempt');
  const key = deriveCommercialStayKey({ guestEmail, entityType, entityId, checkInDateOnly, checkOutDateOnly });
  if (!key) {
    // Non-public-direct (OPS/manual/group, multi-unit quantity): no claim needed.
    return { ok: true, skipped: true, key: null };
  }

  // Idempotent retry: if the same checkout already holds the exact live claim, reuse it.
  if (existingAttemptId) {
    const existing = await CheckoutResourceAttempt.findOne({
      attemptId: existingAttemptId,
      checkoutId,
      commercialStayKey: key,
      isLive: true
    }).lean();
    if (existing) return { ok: true, claim: existing, key };
  }

  const attemptId = `commercial_${checkoutId}_${Date.now().toString(36)}`;
  try {
    const claim = await CheckoutResourceAttempt.create({
      attemptId,
      checkoutId,
      commercialStayKey: key,
      quoteSnapshotHash: String(quoteSnapshotHash || ''),
      generation: Number(generation) || 1,
      status: 'open',
      isLive: true,
      startedAt: startedAt || new Date(),
      bundleValidUntil: bundleValidUntil || new Date(Date.now() + 86_400_000)
    });
    // B2 defense-in-depth: after the unique index proves no concurrent claim,
    // also check for pre-existing blocking Bookings and CheckoutSessions
    // (prior-payment scenarios that the unique index cannot catch).
    // The derived key components are the same ones used for the claim; extract
    // the commercialStayFingerprint (backward-compat) from the key so the
    // read-only conflict check uses the same normalized identity.
    // S0 recovery bypass handles multi-unit paid orphan scenarios.
    try {
      await assertNoCommercialStayConflict({
        commercialStayFingerprint: key,
        checkoutId,
        bookingId: null,
        checkoutSessionId: null,
        paymentIntentId: null,
        cabinTypeId: null,
        evidenceDigest: null
      });
    } catch (conflictErr) {
      // A blocking booking or in-progress session exists. Release the claim
      // we just created so the key is not orphaned, then rethrow.
      try {
        await releaseCommercialStayLiveClaim({ checkoutId, reason: 'read_only_conflict' });
      } catch (_releaseErr) {
        // best-effort release; the unique index protects against concurrent reuse
      }
      throw conflictErr;
    }
    return { ok: true, claim, key };
  } catch (err) {
    if (err instanceof CheckoutSessionError) {
      throw err; // rethrow blocking-booking / active-session errors directly
    }
    if (err?.code === 11000 || /E11000|duplicate key/i.test(String(err))) {
      // A different checkout already holds the live claim. This is a proven concurrent duplicate.
      return { ok: false, key, conflict: 'duplicate_live_claim' };
    }
    throw err;
  }
}

/**
 * Release the live commercial-stay claim so a new checkout can acquire it.
 * Idempotent: returns { ok: true, released: false } when the claim does not exist or is not live.
 */
async function releaseCommercialStayLiveClaim({ claimId, checkoutId, reason = 'completed' } = {}) {
  const CheckoutResourceAttempt = require('../../models/CheckoutResourceAttempt');
  const query = checkoutId
    ? { checkoutId, isLive: true, commercialStayKey: { $type: 'string', $gt: '' } }
    : { _id: claimId, isLive: true };
  const update = { $set: { status: 'released', isLive: false, releasedAt: new Date() } };
  const result = await CheckoutResourceAttempt.updateOne(query, update);
  return { ok: true, released: result.modifiedCount > 0 };
}

async function expireCommercialStayLiveClaims(checkoutId) {
  const CheckoutResourceAttempt = require('../../models/CheckoutResourceAttempt');
  await CheckoutResourceAttempt.updateMany(
    { checkoutId, isLive: true },
    { $set: { status: 'expired', isLive: false, releasedAt: new Date() } }
  );
}

module.exports = {
  BLOCKING_COMMERCIAL_STAY_BOOKING_STATUSES,
  BLOCKING_COMMERCIAL_STAY_SESSION_FINALIZE_STATUSES,
  buildCommercialStayConflictQuery,
  findCommercialStayConflicts,
  assertNoCommercialStayConflict,
  deriveCommercialStayKey,
  acquireCommercialStayLiveClaim,
  releaseCommercialStayLiveClaim,
  expireCommercialStayLiveClaims
};
