# P1 B2 — Production Read-Only Preflight (2026-12-20)

**Accepted/frozen implementation SHA:** `920fde80df6f2089c95abca67c6eac0a195ad50a`
**Merged:** PR #107 merged at head `2a2db90f5339c04ea53439f046c9554fb654bef9`; master merge commit `0b8c1b1278a70181476f534dfa27122a2e0ae7f8`.
**Release artifact:** `driftdwells-0b8c1b1278a70181476f534dfa27122a2e0ae7f8.tar.gz`, 1108 files, all git-blob hashes and modes verified, SHA-256 `1cb062490b4b6e1fbb54705f1080a6ea22c00c8d3df2ed5acd6b86735e0d9e87`. Packaged, **not deployed**.
**Production state observed:** API `290b38cf0b15…` (B1 deployed), payments enabled.
**Mode:** read-only for production. No index created, no document written, no flag changed, no deploy, no Stripe mutation.

This document is the evidence of record for the merge, artifact publication, and pre-activation preflight. It does not authorize any production mutation beyond the merge that was explicitly authorized.

---

## 1. Index preflight — 23 required, duplicate blockers

Read-only inspection of the three resource-lease collections with `autoIndex:false`, `autoCreate:false`, `readPreference:primary`. Comparison used the authoritative `REQUIRED_INDEX_SPECS` from the accepted SHA (name + key order + `unique`/`sparse`/`expireAfterSeconds`/`partialFilterExpression`/`collation`/`hidden`).

**Collections present:**

| Collection | Present | Estimated docs |
|---|---|---|
| `accommodationcheckoutleases` | yes | 22 |
| `checkoutresourceattempts` | yes | 22 |
| `facilityreservations` | yes | 0 |

**Classification: 22 MATCH / 1 ABSENT / 0 conflicts**

| Required index | Severity | Result |
|---|---|---|
| `leaseId_1` | critical | MATCH |
| `accommodationCheckoutLease_checkoutId_generation_unique` | critical | MATCH |
| `accommodationCheckoutLease_checkoutId_live_unique` | critical | MATCH |
| `accommodationCheckoutLease_expiresAt` | performance | MATCH |
| `accommodationCheckoutLease_conversionBookingId` | performance | MATCH |
| `accommodationCheckoutLease_released_cleanup_v2` | cleanup | MATCH |
| `attemptId_1` | critical | MATCH |
| `checkoutResourceAttempt_checkoutId_generation_unique` | critical | MATCH |
| `checkoutResourceAttempt_checkoutId_live_unique` | critical | MATCH |
| `checkoutResourceAttempt_status_bundleValidUntil` | performance | MATCH |
| `checkoutResourceAttempt_checkoutId_generation_desc` | performance | MATCH |
| **`checkoutResourceAttempt_commercialStay_live_unique`** | **critical** | **ABSENT (B2; eligible to create)** |
| `facilityCode_1` | performance | MATCH |
| `status_1` | performance | MATCH |
| `checkoutSessionId_1` | performance | MATCH |
| `facilityReservation_slot_lane_unique` | critical | MATCH |
| `facilityReservation_code_start_end_status` | performance | MATCH |
| `facilityReservation_holdExpiresAt_sparse` | performance | MATCH |
| `facilityReservation_checkoutSessionId_status` | performance | MATCH |
| `facilityReservation_status_holdExpiresAt` | performance | MATCH |
| `facilityReservation_bookingId` | performance | MATCH |
| `facilityReservation_code_slot_status` | performance | MATCH |
| `facilityReservation_acquisitionAttemptId_sparse` | performance | MATCH |

**Duplicate blockers (8 unique probes, all zero):**

| Probe | Groups |
|---|---|
| `leaseId` | 0 |
| `checkoutId + generation` (lease) | 0 |
| `checkoutId` (lease live) | 0 |
| `attemptId` | 0 |
| `checkoutId + generation` (attempt) | 0 |
| `checkoutId` (attempt live) | 0 |
| `commercialStayKey` (live, non-empty) | **0** |
| facility slot/lane | 0 |

**Overall:** `ABSENT_ELIGIBLE` (preflight exit 2). The only missing index is the B2 commercial-stay live unique index. There are no name, key, or option conflicts, and no duplicate blockers. Creation of that one index is therefore eligible under a separate DB authorization.

**Exact index to create (not created):**
```
collection: checkoutresourceattempts
key:        { commercialStayKey: 1 }
options:    { unique: true,
              partialFilterExpression: { isLive: true, commercialStayKey: { $type: 'string', $gt: '' } },
              name: 'checkoutResourceAttempt_commercialStay_live_unique' }
```

**Behavioral duplicate check (blocking bookings, not an index):** 153 blocking bookings (`pending` 4, `confirmed` 149), 132 with a stored `commercialStayFingerprint`, **2 duplicate fingerprint groups**. These are pre-existing duplicate stays. After activation, a new checkout for those two stays will be refused (`DUPLICATE_STAY_CONFLICT`) — correct prevention, but disclosed because it is a customer-visible change for those stays.

## 2. Cabin slug audit

Read-only inspection of `cabins` (6 documents, 4 active). `slug_1` unique sparse index present.

| Cabin | Active | Inventory | Stored slug | Resolves | Canonical |
|---|---|---|---|---|---|
| The Cabin | yes | single | `the-cabin` | yes | yes |
| Stone House | yes | single | `stone-house` | yes | yes |
| Lux Cabin | yes | single | `lux-cabin` | yes | yes |
| A-Frame | yes | multi | `a-frame` | yes | yes |
| SyncValidation Cabin (fixture) | no | single | none | `the-cabin` (name fallback) | n/a |
| test | no | single | none | none | n/a |

- Active cabins missing a resolvable slug: **0**
- Active cabins with an invalid stored slug: **0**
- Active cabins not on a canonical stay slug: **0**
- Duplicate *stored* slugs: **0** (the single name-fallback collision is an inactive fixture with no stored slug, so no unique-index conflict)
- Active single-unit cabins missing a stored slug: **0**

**Result:** cabin slug remediation is complete for every active cabin; no prerequisite remains.

## 3. Outstanding B1 PaymentIntents requiring transition protection

Read-only inspection of `checkoutsessions` (347 total; 291 with a canonical PaymentIntent; all `flowVersion: v2`).

**B1-era sessions with a canonical PI but no durable resource lease (the transition boundary):**

| Metric | Value |
|---|---|
| Unfinalized, canonical PI, `resourceLease` null/absent | **152** |
| … unexpired (still reusable by a guest) | **1** (expires `2026-12-20T13:25:59Z`) |
| … expired | 151 |
| … `paymentStatus: paid` | 1 |
| … updated in last 24h | 0 |
| … updated in last 7d | 3 |
| Newest / oldest `updatedAt` | 2026-12-18 / 2026-05-20 |

Monthly distribution of the 152: 2026-05: 4, 06: 8, 07: 30, 08: 9, 09: 27, 10: 39, 11: 28, 12: 7.

**Why this is the transition boundary.** These sessions have a Stripe PaymentIntent created by B1, but no commercial-stay claim and no durable lease. With the B2 gate on, `ensureCanonicalPaymentIntent` refuses to reuse a canonical PI that has no verified lease and returns `PAYMENT_INTENT_OUTCOME_AMBIGUOUS` (409) instead of returning the old client secret. That is the correct safe behavior (never reuse a PI whose inventory was never claimed), but it is a behavior change for those sessions: they cannot continue on the old PI.

- 151 are already expired — the guest must start a new checkout anyway; no action needed.
- **1 is unexpired and expires today (`2026-12-20T13:25:59Z`).** Recommended: activate the gate only after that timestamp so there is zero live exposure. Alternatives (both require separate write authorization and are not part of this preflight): pre-adopt a lease+claim for the live session, or accept the 409 and restart.
- Captured payments on those sessions must remain finalizable by the existing B1 paid path. They finalize through `finalizePaidCheckout` with an explicit `paymentIntentId` (webhook/reconciler), which is not gated, so B1 recovery is preserved. They must not be cancelled or refunded.

### 3.1 Verified PaymentIntent chargeability (read-only Stripe retrieve, 2026-12-20)

Session expiry is **not** proof that a PaymentIntent is unchargeable: `requires_payment_method` remains confirmable by the guest, and a PI has no expiry of its own. Every outstanding PaymentIntent was therefore retrieved read-only and classified by actual Stripe status. 167 PIs retrieved, all `livemode: true`. **No create, cancel, update, capture, or refund was performed.**

**Set A — 152 unfinalized B1 sessions with a canonical PI and no resource lease:**

| Stripe status | Count | Chargeable? |
|---|---|---|
| `requires_payment_method` | 149 | **yes** — still confirmable by the guest |
| `succeeded` | 2 | already captured |
| `canceled` | 1 | no |

Proven unchargeable: **1 / 152**. Unproven: **151 / 152**.

**Set B — 15 stale-lease records (`active`/`cancel_pending`) with a PI:**

| Stripe status | Count | Chargeable? |
|---|---|---|
| `requires_payment_method` | 14 | **yes** |
| `canceled` | 1 | no |

Proven unchargeable: **1 / 15**. Unproven: **14 / 15**.

**The 2 `succeeded` PIs (captured, unfinalized, no lease):**

| Amount | Session | Booking ID | Note |
|---|---|---|---|
| €120.00 | `pi_active` / `unpaid` / `open` (2026-07-03) | none | captured payment needing B1 paid recovery/review; not cleanup |
| €150.00 | `paid` / `paid` / `open` (2026-12-18) | none | consistent with the B3.0-refunded duplicate (same prefix/amount/date); the authorized procedure must confirm the full ID and refund record and take **no** action |

**Consequences for activation:**
- Outstanding PIs must be cancelled (or otherwise terminalized) **per PI**, under explicit authorization, and each cancellation must be verified by re-retrieval. Bulk cleanup "because the session expired" is unsafe for 165 of 167 PIs.
- The 2 captured PIs are recovery cases, not cleanup: route the €120.00 one to B1 paid review and leave the €150.00 duplicate exactly as refunded.
- Until every outstanding PI is verified terminal, `ensureCanonicalPaymentIntent` will correctly refuse to reuse it (409), so no second PI is created.

**Pre-existing lease-aware artifacts from an earlier gated experiment (Sep 2026):** 21 sessions carry a `resourceLease`:

| Lease status | Count | Note |
|---|---|---|
| `active` | 16 | all `validUntil` in Sep 2026 (expired) |
| `cancel_pending` | 2 | expired claim |
| `paid` | 3 | finalized; retain |
| released | 0 | — |

`paymentCreateKey` present: **0**. No B2 in-flight ambiguity exists.

**Activation caution (must be an explicit decision):** the B2 expiry reconciler processes `active`/`cancel_pending` leases whose `validUntil <= now`. On its first run it would therefore pick up those 16 + 2 stale leases and, for each, retrieve the PaymentIntent and cancel it if cancellable — a real Stripe mutation. That cleanup must be authorised and scheduled (e.g., a maintenance window with the reconciler run observed), not triggered incidentally by turning on the worker. The 3 paid leases are excluded from release by design.

## 4. Expiry-worker readiness

| Check | Observed |
|---|---|
| Process `driftdwells-accommodation-hold-expiry-worker` | online |
| Worker cwd | `/home/illoc/releases/api-290b38cf/server` (B1 artifact) |
| `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE` | **`1`** (worker is executing) |
| `CHECKOUT_RESOURCE_LEASE_ENABLED` (API + all workers) | **unset** (gate off) |
| `CHECKOUT_SESSION_V2` (API) | `1` (public payments enabled) |
| Required cleanup index `accommodationCheckoutLease_released_cleanup_v2` | present / MATCH |
| Deployed worker calls `reconcileDueResourceLeases` | **no** |
| Deployed worker calls `expireCheckoutResourceAttemptFences` | **no** |
| Deployed worker has `protectedLeaseOwnsResource` guard | **no** |
| Deployed preflight contains `commercialStayKey` | **no** (B1, 22-entry) |

**Assessment.** The worker is already enabled and running the B1-era code. B1-era expiry releases accommodation holds on wall-clock expiry with no awareness of a B2 protected lease. That is safe **only while the B2 gate is off**, because no new B2 leases exist. B2 worker semantics (lease reconciliation before resource release, plus a protected-resource guard) exist only in the accepted SHA and are covered by the passing `accommodationCheckoutHoldExpiryWorker` and B2 suites.

**Ordering hazard (corrected).** Because the worker is already enabled, replacing it with the B2 worker starts lease reconciliation on its first tick. That would immediately process the stale leases and may cancel their 14 still-chargeable PIs. Therefore **stale-lease cleanup authorization must be obtained before the worker is replaced**, not after. The API deploy and the worker replacement must be separable, or the worker must be stopped while the deploy completes.

**Conclusion:** expiry-worker readiness for B2 is **not** satisfied by the currently deployed artifact. Enabling B2 requires deploying the accepted B2 API+worker artifact first. The gate must stay off until that deploy, the commercial index, and the stale-lease decision are complete.

## 5. Guarded activation procedure (requires separate authorization; not executed)

Ordered, each step a separate gate. **Corrected order: cleanup authorization precedes worker replacement.**

1. **Merge** (done: PR #107 → master `0b8c1b12`) and confirm exact-master CI.
2. **Verify outstanding PaymentIntents per PI** (§3.1; done read-only). Session expiry is not evidence of unchargeability.
3. **Obtain stale-lease cleanup authorization *before* replacing the worker.** Authorize the exact set (15 PIs: 14 `requires_payment_method`, 1 `canceled`) and the exact action per PI (cancel → verify `canceled` → release exact lease). The 3 paid leases are excluded. The 2 captured PIs are recovery cases, not cleanup.
4. **Execute the authorized cleanup** (or run the B2 worker only after this authorization) and re-retrieve each PI to prove `canceled`. Do not release a lease whose PI is not proven terminal.
5. **Deploy the B2 API** with `CHECKOUT_RESOURCE_LEASE_ENABLED` unset, using guarded/atomic mechanisms and worker-provenance verification. Keep B1 recovery (finalize worker + paid reconciler) running. No index is created by deploy (`autoIndex:false`).
6. **Replace the expiry worker** only after step 4 is complete and verified, so its first tick cannot act on unauthorised stale PIs.
7. **Create exactly one index** under a DB authorization:
   `checkoutresourceattempts { commercialStayKey: 1 }` unique, partial `{ isLive: true, commercialStayKey: { $type:'string', $gt:'' } }`, name `checkoutResourceAttempt_commercialStay_live_unique`.
   Before/after: re-run the read-only preflight and the `commercialStayKey` duplicate probe; require all collection document counts unchanged.
8. **Re-run preflight** and require 23/23 MATCH, 0 conflicts, 0 duplicate blockers, and exit 0.
9. **Wait past the last live B1 session expiry** (`2026-12-20T13:25:59Z`) so no live pre-B2 PI is stranded.
10. **Enable the gate** on one API process first (`CHECKOUT_RESOURCE_LEASE_ENABLED=1`), allowed only after step 8 and step 2/3/4 verification. Verify a canary read-only invariant report and health.
11. **Soak and monitor** before enabling on all processes. Payments stay enabled throughout; no refund is automatic.

**Stop conditions:** any preflight conflict or duplicate blocker; any document-count drift during index creation; any paid lease excluded from release being touched; any second PI created for one stay; any outstanding PI not proven terminal being treated as unchargeable.

## 6. Rollback procedure (preserving B1 and protecting existing B2 leases)

**Critical constraint.** The B1 expiry worker has no `protectedLeaseOwnsResource` guard and does not reconcile leases. If B1 workers are restored while any B2 protected lease exists, wall-clock expiry can release accommodation/facility/voucher resources that a payment-capable B2 checkout still owns — a double-booking/oversell risk. Therefore:

- **Never restore the B1 expiry worker while any B2 protected lease exists.** Either (a) keep the B2 worker running (it is backward-compatible: with the gate off no new leases are created, and it will drain only existing leases), or (b) contain new payment prep and drain every B2 lease to a terminal state, verifying each, before restoring B1 workers.
- **Disable the B2 gate** (`CHECKOUT_RESOURCE_LEASE_ENABLED` unset) **with simultaneous new-payment-prep containment**, because turning the gate off loses concurrent protection. Containment = pause new payment preparation at the boundary (edge 503 on `POST /api/bookings/create-payment-intent`, or `CHECKOUT_SESSION_V2=0` for new sessions) for the window.
- **Restore the previous verified API artifact** (B1 `290b38cf…`) via the atomic release pointer; re-verify health and the payment contract.
- **Keep every index.** The commercial index is additive and must never be dropped on rollback. Keep additive fields.
- **Never** cancel/refund/delete bookings, payments, issues, leases, or evidence during rollback. In-flight paid work remains recoverable by the finalize worker / paid reconciler. Do not cancel outstanding PIs during rollback without a separate per-PI authorization.
- **Do not roll B1 back** while B2 relies on snapshot authority.
- Restore the frontend pointer only if the frontend changed (it does not for B2).
- Verify: health, read-only invariant report, no new duplicate cases, existing bookings/finalization unaffected, and zero live B2 leases before any B1 worker is restored.

## 7. Merge record and exact activation authorization request

### 7.1 Merge (completed under explicit owner authorization)

> **Merged:** PR #107 at head `2a2db90f5339c04ea53439f046c9554fb654bef9` into `master`.
> **Merge commit:** `0b8c1b1278a70181476f534dfa27122a2e0ae7f8`.
> **Frozen implementation:** `920fde80df6f2089c95abca67c6eac0a195ad50a` (ancestor of master).
> **Method:** merge commit; no force-push, no history rewrite.
> **Release artifact:** packaged and hash-verified for `0b8c1b12` (§ header); not deployed.

### 7.2 Activation authorization request (separate; not granted by this document)

> **Authorization requested:** the ordered activation of B2 in three separately-approved production actions.
>
> **A. Stale-lease cleanup (required first, before any worker replacement):**
> cancel the 14 still-chargeable stale-lease PaymentIntents (session/lease set in §3.1), verify each by re-retrieval, release only the exact leases whose PI is proven terminal, exclude the 3 paid leases, and take no action on the 2 captured PIs (route the €120.00 one to B1 paid review; leave the €150.00 refunded duplicate untouched).
>
> **B. Index creation (one index):**
> `checkoutresourceattempts { commercialStayKey: 1 }` unique, partial `{ isLive: true, commercialStayKey: { $type:'string', $gt:'' } }`, name `checkoutResourceAttempt_commercialStay_live_unique`, with pre/post preflight, duplicate probe, and unchanged document counts.
>
> **C. API/worker deploy and gate enablement:**
> deploy API `0b8c1b12` (artifact above) with `CHECKOUT_RESOURCE_LEASE_ENABLED` unset; replace the expiry worker only after A completes; re-run preflight to 23/23; wait past `2026-12-20T13:25:59Z`; enable the gate on one process, then soak, then all processes.
>
> **Explicitly out of scope until separately approved:** any refund, any customer communication, any change to `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE` beyond the worker replacement described, and any drop of the commercial index.
> **Rollback:** §6 — never restore the B1 expiry worker while a B2 protected lease exists; keep indexes; no cancellation/refund without separate per-PI authorization.

---

**Evidence files:** `/tmp/opencode/b2-prod-preflight.json`, `b2-prod-preflight-classification.txt`, `b2-prod-cabins.json`, `b2-prod-cabin-slug-audit.txt`, `b2-prod-b1-pi.json`, `b2-prod-b1-pi-detail.json`, `b2-prod-lease-detail.json`, `b2-prod-booking-dups.json`, `b2-prod-pi-verification.json`, `b2-prod-succeeded.json`, `/tmp/opencode/b2-release-artifact/verification.json` (local, read-only captures; no secrets).

**Merge was performed under explicit authorization. No deployment, index creation, document write, flag change, or Stripe mutation was performed. Payments remain enabled.**
