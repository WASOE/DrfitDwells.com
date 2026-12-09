# Winter cancellation-policy evidence audit and recovery

Date: 9 December 2026
Status: audit tooling. No production mutation without authorization.
The script/tests ship in the winter policy-evidence PR; this document records
the audit evidence used by the arrival deployment report.

## Problem

The checkout finalization worker currently runs an older release (`2778b8bb`)
than the API (`1f62b132`). PR #90 added policy-evidence persistence to the API,
but the older worker does not write
`legalAcceptance.cancellationPolicy*` or
`resourceFinalizationSnapshot.cancellationPolicy` for paid webhook
finalizations. 23 of 28 winter reservations therefore have no policy identity;
none of them persists v3 evidence.

Policy-driven cancellation must fail closed. The wrong fix is to assume the
current policy. The correct fix is to recover the **exact identity the guest
accepted**, from records that already exist.

## Authoritative sources (strict precedence)

1. `booking.resourceFinalizationSnapshot.cancellationPolicy`
   (frozen; already authoritative).
2. `booking.cancellationPolicySnapshot` or
   `booking.chosenPaymentScheduleSnapshot.cancellationPolicy`.
3. `booking.legalAcceptance.cancellationPolicyCode/Version`
   (accepted at checkout).
4. `CheckoutSession.finalizeIntent.legalAcceptance`
   — only when `finalizeIntentHash` verifies.
5. `CheckoutSession.quoteSnapshot.cancellationPolicySnapshot`.
6. Stripe PaymentIntent metadata, exact key match only
   (`cancellationPolicyCode` + `cancellationPolicyVersion`).

The tool never falls back to the latest/current policy, never rewrites refund
tiers or terms, and never creates a frozen snapshot it cannot prove.

## Classifications

| Status | Meaning |
|---|---|
| `already_protected` | frozen policy snapshot exists |
| `already_accepted` | booking legal acceptance identity exists |
| `recoverable` | exactly one authoritative identity, policy exists |
| `conflict` | authoritative sources disagree; no write |
| `integrity_failed` | finalize-intent hash mismatch; no write |
| `policy_not_found` | exact code/version is not in `CancellationPolicy` |
| `missing` | no authoritative identity anywhere |

## Commands

```bash
# audit (default window 2026-10-01 .. 2027-03-31, dry-run)
node server/scripts/recoverWinterCancellationPolicyEvidence.cjs --strict

# narrow to one booking
node server/scripts/recoverWinterCancellationPolicyEvidence.cjs --booking <id>

# open Ops review for unresolved rows
node server/scripts/recoverWinterCancellationPolicyEvidence.cjs --open-review

# apply exact recovered identities only (authorized)
node server/scripts/recoverWinterCancellationPolicyEvidence.cjs --apply \
  --confirm-evidence-recovery
```

Apply mode only fills an **absent** `booking.legalAcceptance` identity and
records provenance in `booking.policyEvidenceRecovery` (source, session id,
finalize-intent hash, quote-snapshot hash, evidence digest). It does not touch
`resourceFinalizationSnapshot`, `CancellationPolicy` documents, prices or
refund tiers.

## Production audit result (read-only, 9 December 2026)

Window 2026-10-01 .. 2027-03-31, status confirmed/checked-in/completed,
test/archived and suppressed group children excluded.

| Status | Count |
|---|---|
| scanned individual reservations | 61 |
| excluded group child rows | 5 |
| already accepted (`legal_acceptance`) | 10 |
| recoverable from hash-verified finalize intent | 13 |
| missing — session has no policy identity | 28 |
| missing — no checkout session linked | 10 |
| conflict / integrity failure / unknown policy | 0 |
| frozen policy snapshot present | 0 |

All 13 recoverable rows resolve to the exact identity
`normal-stay-standard@2` from a hash-verified
`CheckoutSession.finalizeIntent`. This is materially better than the earlier
"23 of 28" estimate: the skew affected more rows, but the exact accepted
identity is still provable for 13 of them. The remaining 38 cannot be proven
from persisted checkout records and must not be defaulted to the current/v3
policy.

Apply mode was not run. When authorized, it will write only the absent
`legalAcceptance` identity plus provenance for the 13 rows; the other 38 remain
open for Ops identity review.

## Correct sequencing

1. Deploy the synchronized API + finalize worker release so no new booking can
   lose evidence.
2. Run the strict audit and review `recoverable` vs `conflict`/`missing`.
3. Apply only the exact recovered identities with authorization.
4. Open Ops review for `missing`/`conflict` rows; resolve them only with the
   guest's accepted legacy identity, never by assuming v3.
5. Keep `resourceFinalizationSnapshot` empty for recovered rows unless a
   future, separately authorized backfill can prove the full frozen policy.
