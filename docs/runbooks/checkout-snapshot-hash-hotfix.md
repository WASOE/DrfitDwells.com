# B2 checkout snapshot hash hotfix

**Incident:** `POST /api/bookings/create-payment-intent` returned HTTP 409
`SNAPSHOT_HASH_MISMATCH` after B2 activation.

## Root cause

- A cancellation-policy `reviewedAt` value is a `Date`.
- `stableSortKeys` treated `Date` as a plain object with no enumerable keys,
  producing `{}`.
- The hash therefore included `legalApprovalMetadata.reviewedAt: {}`.
- Mongoose `minimize` removed that empty object when persisting the Mixed
  `quoteSnapshot`, so the stored snapshot no longer hashed to its stored hash.
- B2's `assertSnapshotAndHash` correctly rejected the inconsistent pair before
  any lease, attempt, or PaymentIntent was created.
- The client retry then hit `FINALIZE_INTENT_SESSION_VERSION_CONFLICT` because
  finalize-intent preparation had advanced the session version.

## Fix

- `stableSortKeys` now:
  - converts `Date` values to ISO strings,
  - converts BSON ObjectIds/Decimal128 to strings,
  - drops empty object **properties** (the same minimization Mongoose applies),
  - preserves empty objects inside arrays (Mongoose preserves them).
- `hashQuoteSnapshot` canonicalizes the whole snapshot before selecting the
  hash payload.
- The canonical representation is also the one persisted, so a MongoDB
  round-trip is hash-stable.

Integrity guards are unchanged. A genuinely inconsistent snapshot still fails
unless an unpaid orphan session is eligible for the controlled restart below.

## Affected unpaid sessions

The fixed refresh writes a consistent snapshot/hash pair on retry. Paid,
finalized, leased and PI-bearing sessions are not modified. No retirement
script is included.

## Compatibility

Read-only production audit of paid and PI-bearing sessions: old and new
canonicalization produced identical hashes for **276/276** sessions. The 135
stored mismatches were pre-existing under both algorithms and are not modified
by this hotfix. No production data was written.

## Tests

`server/scripts/checkoutSnapshotHashHotfix.p1b2.test.cjs` — 6/6, real MongoDB:

1. Canonical hash normalizes Dates, drops empty properties, preserves array empties.
2. Existing plain snapshots keep their legacy canonical hash.
3. Persisted snapshot/hash survives a MongoDB round-trip.
4. Full gate-on payment preparation succeeds with a Date-bearing policy.
5. A legacy mismatched unpaid session heals through the gate-on refresh.
6. The actual public HTTP checkout route completes gate-on prep and persists a stable hash.

Focused regressions: 84/84. Legacy resource suites match `d76af8ff`'s
pre-existing failures exactly (no new failing names).

## Deployment

Not deployed. Publish the release artifact only after independent review and an
authorized cutover.
