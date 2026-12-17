# B3.0 — Production Deployment, Worker Sync, Rollback, Refund and Ledger Reconciliation

**Status:** FOR APPROVAL. No command below has been executed. No merge/deploy/worker-sync/refund without explicit approval.

## 0. Preconditions (verified)

- Production MongoDB is a **replica set** (`replSetGetStatus` → `ok: 1`), so the terminalization Mongo transaction is supported.
- B3.0 is additive (fields default `open`/`none`); standalone from `cb1b11e3` (no B1 dependency).
- Merging a PR to `master` triggers **release-safety tests only** (`release-safety.yml`, `release-safety-arrival.yml`) and a build-only `production-artifact.yml` (manual `workflow_dispatch`). **No automatic deployment.**

## 1. Package the release and prepare the three release roots

The guarded cutover operates on three isolated release directories (current / candidate / rollback). Package the merged `master` SHA into a candidate release first, and re-use the existing current release as the rollback.

```bash
# On the production API host, as the deploy user, pin the exact merged master SHA:
SHA=<merged-master-sha>
cd /home/illoc

# Package the candidate release (manifest + tarball):
node ops/driftdwells-production/package-api-release.cjs "$SHA" /home/illoc/releases/api-"$SHA"
# → driftdwells-$SHA.tar.gz + driftdwells-$SHA.tar.gz.manifest.json

# Unpack into the isolated release dir, then copy the shared .env + node_modules
# + uploads symlink (same steps as every prior cutover), and write the SHA marker:
echo "$SHA" > /home/illoc/releases/api-"$SHA"/DEPLOYED_GIT_SHA
```

The plan file (private, `0600`) references the three roots and their PM2 ids:

```json
{
  "current":  { "id": 182, "root": "/home/illoc/releases/api-cb1b11e3-arrival",
                "sha": "cb1b11e3ad7d35e4190c148217fa1f520041894d",
                "manifest": "/home/illoc/releases/api-cb1b11e3-arrival/release.manifest.json",
                "attestation": "cb1b11e3-arrival-hotfix" },
  "candidate": { "id": 0, "root": "/home/illoc/releases/api-<SHA>", "sha": "<SHA>",
                "manifest": "/home/illoc/releases/api-<SHA>/<manifest>.manifest.json" },
  "rollback":  { "id": 0, "root": "/home/illoc/releases/api-cb1b11e3-arrival",
                "sha": "cb1b11e3ad7d35e4190c148217fa1f520041894d",
                "manifest": "/home/illoc/releases/api-cb1b11e3-arrival/release.manifest.json",
                "attestation": "cb1b11e3-arrival-hotfix" },
  "enableRebookOnCutover": false,
  "deferSave": false
}
```

> `attestation` is set only for the historical hotfixed release (`cb1b11e3-arrival-hotfix`) that serves as both current and rollback; the freshly packaged candidate is pure and carries no attestation.

## 2. Guarded API cutover (probes → preflight → cutover)

The deploy guard's only supported interface is a **plan file plus one optional action flag**. There is no `--sha` / `--contract-version` / `--dry-run` flag.

```bash
# 2a. Isolated probes (read-only; verify the candidate/rollback releases + topology):
node ops/driftdwells-production/deploy-api-guarded.cjs /home/illoc/.pm2/deploy-plan-b3-08506e28/plan.json --candidate
node ops/driftdwells-production/deploy-api-guarded.cjs /home/illoc/.pm2/deploy-plan-b3-08506e28/plan.json --rollback

# 2b. Preflight (no flag = dry-run; no mutation):
node ops/driftdwells-production/deploy-api-guarded.cjs /home/illoc/.pm2/deploy-plan-b3-08506e28/plan.json

# 2c. Cutover (the only mutating command; worker set is preserved, never restarted):
node ops/driftdwells-production/deploy-api-guarded.cjs /home/illoc/.pm2/deploy-plan-b3-08506e28/plan.json --cutover
```

The guard enforces `paymentContractVersion === 'checkout-payment-v2-finalize-1'`, `checkoutSessionV2 === true`, `finalizeIntentPersist === true`, `finalizeIntentRequiredForPi === true`.

> **Important:** the API cutover deliberately **preserves the existing worker set**. Every dedicated worker (including the paid-checkout reconciler) keeps running its old executable. The B3.0 terminal-suppression logic lives in `reconcilePaidCheckoutFinalization.js`, which is only exercised by the reconciler worker — so the API cutover alone does **not** activate B3.0 reconciliation. See §3.

## 3. Guarded worker release sync (activates B3.0 reconciliation)

Re-pin the dedicated workers (finalize, arrival, confirmation, reconciler, …) to the same versioned release as the live API. The reconciler must run the B3.0 `reconcilePaidCheckoutFinalization.js` for terminalization to stop the occurrenceCount loop.

```bash
# Read-only plan (validates SHA, release marker, API already cut over, role flags):
node ops/driftdwells-production/sync-worker-releases.cjs --sha "$SHA" --release-root /home/illoc/releases/api-"$SHA"

# Read-only provenance drift check (never mutates):
node ops/driftdwells-production/verify-worker-provenance.cjs

# Apply (guarded: requires the explicit confirmation flag; rolls a role back on failure):
node ops/driftdwells-production/sync-worker-releases.cjs --sha "$SHA" --release-root /home/illoc/releases/api-"$SHA" --apply --confirm-worker-sync
```

Order is deliberate (finalize first, then arrival, confirmation, reconciler, hold-expiry, split-payment, and the non-required roles). If a repoint fails, `sync-worker-releases` restores the previous executable/env for that role before surfacing the error — it never leaves a required role down.

## 4. Terminalize the Daniela duplicate (read-only → execute)

```bash
# Verify financial evidence first (no mutation):
node server/scripts/terminalizeDuplicateCheckout.cjs \
  --payment-intent-id pi_3UmrjYITK7w1tlgb0fBODIpN \
  --env-file /home/illoc/releases/api-"$SHA"/server/.env \
  --dry-run

# Apply atomically (Mongo transaction; aborts if orphan/paid state changes mid-write):
node server/scripts/terminalizeDuplicateCheckout.cjs \
  --payment-intent-id pi_3UmrjYITK7w1tlgb0fBODIpN \
  --env-file /home/illoc/releases/api-"$SHA"/server/.env \
  --execute

# Confirm the loop stopped (occurrenceCount must freeze):
#   db.paymentresolutionissues.findOne({paymentIntentId:/^pi_3UmrjY/}).occurrenceCount
```

The script verifies: PI `succeeded`, exact amount (15000) + currency (eur), charge `captured`/`succeeded`/not-refunded, and payment ownership (`charge.payment_intent === pi`). It refuses any session with a `bookingId` (the linked original). The transactional write re-asserts `bookingId: null` and `paymentStatus: 'paid'` at write time and aborts the whole transaction if the ownership/orphan state no longer matches.

## 5. Controlled exact-target refund (manual, idempotent — no auto-refund)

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

## 6. Final ledger reconciliation (read-only verification)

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

## 7. Rollback (if required before the refund completes)

**Worker rollback:** if the reconciler (or any worker) must be reverted, re-pin it to the prior release the same guarded way — the tool validates the SHA marker and API release and restores a role on failure:

```bash
node ops/driftdwells-production/sync-worker-releases.cjs --sha cb1b11e3ad7d35e4190c148217fa1f520041894d \
  --release-root /home/illoc/releases/api-cb1b11e3-arrival --apply --confirm-worker-sync
```

**API rollback:** B3.0 is additive and rollback-safe — re-point the API to the prior release via the guarded cutover (rollback root). Old code ignores `resolutionStatus`/`paymentDisposition`. No flag change. The refund, once issued, is irreversible and must not be reverted by code rollback.
