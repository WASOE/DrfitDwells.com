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

The API cutover (§2) preserves the worker set, so B3.0's terminal-suppression logic in `reconcilePaidCheckoutFinalization.js` is inert until the reconciler worker is re-pinned. `sync-worker-releases.cjs` re-pins the authorized worker set to the live API's release.

### Authorized worker scope

Exactly these roles (matched by PM2 name + executable basename), and nothing else:

| # | Required | Role | Executable |
|---|---|---|---|
| 1 | yes | `finalize` | `runCheckoutFinalizationWorker.js` |
| 2 | yes | `arrival` | `runArrivalAutomationWorker.js` |
| 3 | yes | `confirmation` | `runBookingConfirmationDeliveryWorker.js` |
| 4 | yes | `paid-checkout-reconciler` | `runPaidCheckoutReconciler.js` |
| 5 | yes | `hold-expiry` | `runAccommodationCheckoutHoldExpiryWorker.js` |
| 6 | yes | `split-payment-collection` | `runSplitPaymentCollectionWorker.js` |
| 7 | no | `build-enquiry` | `runBuildEnquiryEmailWorker.js` |
| 8 | no | `cabin-priority` | `runCabinPriorityEmailWorker.js` |
| 9 | no | `corporate-gift` | `runCorporateGiftLeadWorker.js` |
| 10 | no | `ops-push` | `runOpsPushWorker.js` |

`driftdwells-arrival-coverage-monitor` and any other process are **not** in scope and are never touched. The live PM2 names are preserved (production names may carry a suffix, e.g. `driftdwells-paid-checkout-reconciler-9731d3e`).

```bash
# Read-only plan (validates SHA, release marker, API already cut over, role flags):
node ops/driftdwells-production/sync-worker-releases.cjs --sha "$SHA" --release-root /home/illoc/releases/api-"$SHA"

# Read-only provenance drift check (never mutates):
node ops/driftdwells-production/verify-worker-provenance.cjs

# Apply (guarded: requires the explicit confirmation flag):
node ops/driftdwells-production/sync-worker-releases.cjs --sha "$SHA" --release-root /home/illoc/releases/api-"$SHA" --apply --confirm-worker-sync
```

Order is deliberate (finalize first, then arrival, confirmation, reconciler, hold-expiry, split-payment, then the non-required roles). On **any** repoint failure the tool restores the failed role **and unwinds every role already repointed** back to its original executable (full rollback, best-effort), so a partial sync never strands the worker set in a mixed-release state. Existing role flags are preserved (`sanitizeEnv` keeps uppercase env keys, drops only the inert legacy `MESSAGE_DISPATCHER_ENABLED`/`MESSAGE_ORCHESTRATOR_ENABLED`, and re-asserts the arrival worker's explicit flags).

### Rollback sequence (API-first)

`sync-worker-releases.cjs` refuses to sync workers unless the API is already on the target release (`API_RELEASE_NOT_TARGET`). Rollback is therefore **API first, workers second** — see §7.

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

The script verifies: PI `succeeded`, exact amount (15000) + currency (eur), charge `captured`/`succeeded`/not-refunded, and payment ownership (`charge.payment_intent === pi`). It refuses any session with a `bookingId` (the linked original), refuses when a Booking exists for the PI/checkout, refuses when the Payment ledger row is linked or not `paid`, and requires a `failed_permanent` + `DUPLICATE_STAY_CONFLICT` finalization job for the session's **exact** canonical PaymentIntent that is **not** inside an active paid-orphan recovery. The transactional write re-asserts the Booking/Payment linkage (snapshot reads inside the transaction), then conditionally updates the session (`bookingId: null`, `paymentStatus: 'paid'`, `canonicalPaymentIntentId: pi`) and the job (checkout + PI + conflict state + no active recovery); any `matchedCount !== 1` aborts the entire transaction.

## 5. Controlled exact-target refund (manual, idempotent — no auto-refund)

The terminalization service never refunds. The refund is a **manual Stripe action** performed by an authenticated OPS operator against the duplicate charge only:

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

Reuse the **same** idempotency key on any crash/retry (never a second refund). The refund targets the duplicate charge `ch_3UmrjY…` only; the **original booking `6b210386f4e382b4714c62d0` / charge `ch_3UmrcK…` and its Payment are never touched.**

## 6. Refund convergence (five entities) and ledger verification

The refund itself is a single Stripe call, but the five records converge through **two distinct mechanisms** — the Stripe webhook ingestion (automatic, for Payment + PaymentFinalization) and the B3.0 refund-completion action (for CheckoutSession + PaymentResolutionIssue + ManualReviewItem). **Nothing advances the session disposition automatically**: only a verified full Stripe refund, confirmed via `completeDuplicateRefund`, advances it.

### Stripe webhook → Payment + PaymentFinalization (automatic, `stripeIngestionService.processStripeWebhookEvent`)

| Stripe event | Payment status | PaymentFinalization |
|---|---|---|
| `refund.created` (pending) | no change (stays `paid`) | `refund_pending` + `stripeRefundId` |
| `refund.created` / `refund.updated` (succeeded) | `partial` (conservative — a refund object cannot prove full) | `refunded` if full (`amount === amountCents`), else stays `refund_pending` |
| `charge.refunded` (full) | `refunded` | `refunded` |
| `charge.refunded` (partial) | `partial` | stays `refund_pending` (actionable) |
| `refund.updated` (failed) / `refund.failed` | no regression (guarded) | `refund_failed` + `refundError` (only from a pending state) |
| repeated / later-arriving / equal-timestamp event | no regression (`refunded` is terminal) | no-op / conditional no-op |

A pending `refund.created` never changes the Payment status; a succeeded refund-object event maps the Payment conservatively to `partial` and only a full `charge.refunded` (or a full-amount succeeded refund) advances it to `refunded`. A `refunded` Payment never regresses to `partial`/`paid` on any later or repeated event.

### Refund completion → CheckoutSession + PaymentResolutionIssue + ManualReviewItem (exact, authenticated, auditable)

After the refund is verified successful in Stripe, run the completion action — it advances the session disposition to `refunded` **only on verified financial success** and resolves the issue + its linked manual-review item with the operator identity and a note:

```bash
# Auth comes from the process environment (never a CLI arg or --env-file):
export ADMIN_JWT_SECRET='...'      # no default fallback
export ADMIN_TOKEN_VERSION='...'   # must match the token's `tv`
export OPS_AUTH_TOKEN='<admin-or-operator JWT>'

# Read-only verification (no mutation; still requires a valid token):
node server/scripts/completeDuplicateRefund.cjs \
  --payment-intent-id pi_3UmrjYITK7w1tlgb0fBODIpN \
  --env-file /home/illoc/releases/api-"$SHA"/server/.env \
  --dry-run

# Apply (authenticated admin/operator — actor identity is the verified JWT subject):
node server/scripts/completeDuplicateRefund.cjs \
  --payment-intent-id pi_3UmrjYITK7w1tlgb0fBODIpN \
  --env-file /home/illoc/releases/api-"$SHA"/server/.env \
  --note "verified full refund of duplicate pi_3UmrjY…" \
  --execute
```

`OPS_AUTH_TOKEN` is an Ops operator JWT restricted to `admin`/`operator` roles (a `cleaner` token is rejected); the actor identity is the verified token subject. The token is verified against the full OPS boundary (signature + `ADMIN_TOKEN_VERSION` +, for `ops_user` tokens, the active-user + per-user `tokenVersion`). The action verifies, before any write: the PaymentIntent is `succeeded` with the session's exact amount + currency, the charge belongs to the canonical PI and is **fully** refunded, a **succeeded full-amount Stripe Refund object** exists, the Payment ledger row has converged to `refunded`, and the finalization job is `terminal`. It then advances `CheckoutSession.paymentDisposition` → `refunded` (conditional on `refund_required` + canonical PI), `PaymentResolutionIssue.status` → `refunded` (+ `resolvedAt`, `resolutionNote`, `metadata.stripeRefundId`), and the linked `ManualReviewItem.status` → `resolved` (+ `resolution.resolvedBy = actor`), in one Mongo transaction — and **only reports success once both the issue and manual-review item have converged**. It is idempotent (re-run reports `alreadyCompleted`). It **aborts while a conflicting recovery resolution hold exists**, and throws (leaving the session at `refund_required`) if the charge is pending/partially refunded/failed.

### Final ledger verification (read-only)

```bash
node server/scripts/reportUnfinalizedCheckoutPayments.js   # read-only (rejects --execute)
# Verify:
#   - original charge ch_3UmrcK… : refunded=false, amount_refunded=0  (untouched)
#   - duplicate charge ch_3UmrjY… : refunded=true, amount_refunded=15000
#   - duplicate Payment 6b2103d1… : status=refunded, reservationId=null
#   - duplicate PaymentFinalization: status=refunded, stripeRefundId set
#   - duplicate session           : paymentDisposition=refunded
#   - duplicate job               : resolutionStatus=terminal
#   - duplicate issue 6b2103f9…   : status=refunded, occurrenceCount frozen
#   - original booking 6b210386…  : status=confirmed, totalPrice=150 (unchanged)
```

## 7. Rollback (if required before the refund completes)

**API rollback first, then worker rollback.** `sync-worker-releases.cjs` enforces `API_RELEASE_NOT_TARGET` (the API must already be on the target release), so the API must be rolled back before the workers can be re-pinned.

**Step 1 — API rollback:** B3.0 is additive and rollback-safe. Rollback is a **separate guarded cutover with a new plan**, not a re-run of the forward plan. `deploy-api-guarded.cjs` always promotes the plan's **candidate** role to production, and a composite attestation is only valid in its declared roles — `cb1b11e3-arrival-hotfix` is scoped `['current','rollback']`, so the hotfixed `api-cb1b11e3-arrival` release **cannot be the candidate**. Instead:

- **`candidate`** = a **reproducible rollback commit** — branch `fix/b3.0-rollback-cb1b11e3-hotfix`, commit `4a3afbf369ce5133acb7ccf7fe8db63fc286477e` — which is `cb1b11e3` + the legitimate arrival hotfix (`retireLegacyArrivalJobs.cjs` = `2179480b`) and **excludes B3.0**. Its packaged manifest is internally consistent (`sha 4a3afbf3…`, 1096 files, the hotfix blob present as a pure file), so it needs no composite attestation and may be promoted.
- **`rollback`** = the attested `api-cb1b11e3-arrival` (composite `cb1b11e3-arrival-hotfix`, scope `['current','rollback']`) — the restore-on-failure net.
- **`current`** = the live B3.0 release.

Three distinct PM2 IDs are required (current = live B3.0, candidate = prior-release probe, rollback = attested-release probe).

```json
{
  "current":   { "id": <live-b3.0-pm2-id>, "root": "/home/illoc/releases/api-<b3.0-sha>", "sha": "<b3.0-sha>", "manifest": "..." },
  "candidate": { "id": <prior-pure-pm2-id>, "root": "/home/illoc/releases/api-4a3afbf3-rollback",
                 "sha": "4a3afbf369ce5133acb7ccf7fe8db63fc286477e",
                 "manifest": "/home/illoc/releases/api-4a3afbf3-rollback/release.manifest.json" },
  "rollback":  { "id": <attested-pm2-id>, "root": "/home/illoc/releases/api-cb1b11e3-arrival",
                 "sha": "cb1b11e3ad7d35e4190c148217fa1f520041894d",
                 "manifest": "/home/illoc/releases/api-cb1b11e3-arrival/release.manifest.json",
                 "attestation": "cb1b11e3-arrival-hotfix" }
}
```

```bash
# Package the reproducible rollback candidate:
node ops/driftdwells-production/package-api-release.cjs 4a3afbf369ce5133acb7ccf7fe8db63fc286477e /home/illoc/releases/api-4a3afbf3-rollback

node ops/driftdwells-production/deploy-api-guarded.cjs /home/illoc/.pm2/deploy-plan-rollback-cb1b11e3/plan.json --candidate   # probe
node ops/driftdwells-production/deploy-api-guarded.cjs /home/illoc/.pm2/deploy-plan-rollback-cb1b11e3/plan.json --rollback    # probe
node ops/driftdwells-production/deploy-api-guarded.cjs /home/illoc/.pm2/deploy-plan-rollback-cb1b11e3/plan.json                # preflight
node ops/driftdwells-production/deploy-api-guarded.cjs /home/illoc/.pm2/deploy-plan-rollback-cb1b11e3/plan.json --cutover       # promote candidate (pure prior release)
```

**Step 2 — worker rollback:** with the API back on the prior release, re-pin the workers to the same prior release the same guarded way (the rollback commit's `ecosystem.config.cjs` and worker scripts are identical to `cb1b11e3`, so `sync-worker-releases` scope/flags match):

```bash
node ops/driftdwells-production/sync-worker-releases.cjs --sha 4a3afbf369ce5133acb7ccf7fe8db63fc286477e \
  --release-root /home/illoc/releases/api-4a3afbf3-rollback --apply --confirm-worker-sync
```

The refund, once issued, is irreversible and must not be reverted by code rollback.
