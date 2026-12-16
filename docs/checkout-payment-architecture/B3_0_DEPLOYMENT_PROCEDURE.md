# B3.0 — Production Deployment, Rollback, Refund and Ledger Reconciliation

**Status:** FOR APPROVAL. No command below has been executed. No merge/deploy/refund without explicit approval.

## 0. Preconditions (verified)

- Production MongoDB is a **replica set** (`replSetGetStatus` → `ok: 1`), so the terminalization Mongo transaction is supported.
- B3.0 is additive (fields default `open`/`none`); standalone from `cb1b11e3` (no B1 dependency).
- Merging a PR to `master` triggers **release-safety tests only** (`release-safety.yml`, `release-safety-arrival.yml`) and a build-only `production-artifact.yml` (manual `workflow_dispatch`). **No automatic deployment.**

## 1. Deploy (B3.0 only, after merge of PR #102)

```bash
# On the production API host, as the deploy user, pin the exact merged master SHA:
SHA=<merged-master-sha>
cd /home/illoc
node ops/driftdwells-production/deploy-api-guarded.cjs \
  --sha "$SHA" \
  --contract-version checkout-payment-v2-recovery-2 \
  --dry-run   # inspect; then re-run without --dry-run after approval
```

The deploy guard enforces `paymentContractVersion === 'checkout-payment-v2-recovery-2'`, `checkoutSessionV2 === true`, `finalizeIntentPersist === true`, `finalizeIntentRequiredForPi === true`.

## 2. Terminalize the Daniela duplicate (read-only → execute)

```bash
# Verify financial evidence first (no mutation):
node server/scripts/terminalizeDuplicateCheckout.cjs \
  --payment-intent-id pi_3UmrjYITK7w1tlgb0fBODIpN \
  --env-file /home/illoc/releases/api-cb1b11e3-arrival/server/.env \
  --dry-run

# Apply atomically (Mongo transaction):
node server/scripts/terminalizeDuplicateCheckout.cjs \
  --payment-intent-id pi_3UmrjYITK7w1tlgb0fBODIpN \
  --env-file /home/illoc/releases/api-cb1b11e3-arrival/server/.env \
  --execute

# Confirm the loop stopped (occurrenceCount must freeze):
#   db.paymentresolutionissues.findOne({paymentIntentId:/^pi_3UmrjY/}).occurrenceCount
```

The script verifies: PI `succeeded`, exact amount (15000) + currency (eur), charge `captured`/`succeeded`/not-refunded, and payment ownership (`charge.payment_intent === pi`). It refuses any session with a `bookingId` (the linked original).

## 3. Controlled exact-target refund (manual, idempotent — no auto-refund)

```bash
# Persist the deterministic idempotency key BEFORE the Stripe call, then refund:
IDEMPOTENCY_KEY=$(printf '%s' \
  'daniela-duplicate:pi_3UmrjYITK7w1tlgb0fBODIpN:ch_3UmrjYITK7w1tlgb0mC01fus:15000:eur' \
  | sha256sum | cut -d' ' -f1)

# Via an authenticated OPS action (not this snippet), call Stripe:
#   stripe.refunds.create({
#     charge: 'ch_3UmrjYITK7w1tlgb0mC01fus',
#     amount: 15000,
#     reason: 'duplicate',
#     metadata: { issueId, actor, reason }
#   }, { idempotencyKey: IDEMPOTENCY_KEY })
```

Reuse the **same** idempotency key on any crash/retry (never a second refund). On success: Payment `6b2103d1…` → `refunded`; issue `6b2103f9…` → `refunded`; session/job stay terminal. **Original booking `6b210386f4e382b4714c62d0` / charge `ch_3UmrcK…` untouched.**

## 4. Final ledger reconciliation (read-only verification)

```bash
# Confirm invariant I10 after the refund:
node server/scripts/reportUnfinalizedCheckoutPayments.js   # read-only
# Verify:
#   - original charge ch_3UmrcK… : refunded=false, amount_refunded=0  (untouched)
#   - duplicate charge ch_3UmrjY… : refunded=true, amount_refunded=15000
#   - duplicate Payment 6b2103d1… : status=refunded, reservationId=null
#   - duplicate issue 6b2103f9…   : status=refunded, occurrenceCount frozen
#   - original booking 6b210386…  : status=confirmed, totalPrice=150 (unchanged)
```

## 5. Rollback (if required before the refund completes)

B3.0 is additive and rollback-safe: re-point the API to the prior release SHA (before B3.0) — old code ignores `resolutionStatus`/`paymentDisposition`. No flag change. The refund, once issued, is irreversible and must not be reverted by code rollback.
