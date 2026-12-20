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

## Safe restart for affected unpaid sessions

The fixed refresh heals a retried legacy session by writing a consistent
snapshot/hash pair. For stranded sessions, use the dry-run-first script:

```bash
cd server
node scripts/retireSnapshotHashMismatchSessions.cjs
node scripts/retireSnapshotHashMismatchSessions.cjs --checkout-id=<checkoutId>
node scripts/retireSnapshotHashMismatchSessions.cjs --checkout-id=<checkoutId> --apply --confirm
```

It retires only sessions that are:

- unpaid, open, without a canonical PaymentIntent,
- without a protected resource lease or live resource attempt,
- without a blocking Booking or paid/refunded/disputed Payment,
- actually mismatched.

It sets `status: superseded`, records
`metadata.snapshotHashMismatchRecovery`, increments the session version, and
keeps the original snapshot/hash as evidence. Paid, finalized, leased and
PI-bearing sessions are never eligible.

## Tests

`server/scripts/checkoutSnapshotHashHotfix.p1b2.test.cjs` — 5/5, real MongoDB:

1. Canonical hash normalizes Dates, drops empty properties, preserves array empties.
2. Persisted snapshot/hash survives a MongoDB round-trip.
3. Full gate-on payment preparation succeeds with a Date-bearing policy.
4. A legacy mismatched unpaid session heals through the gate-on refresh.
5. Safe restart retires only eligible unpaid orphans; paid/leased/PI sessions are preserved.

Focused regressions: 84/84. Legacy resource suites match `d76af8ff`'s
pre-existing failures exactly (no new failing names).

## Deployment

Not deployed. Publish the release artifact only after independent review and an
authorized cutover.
