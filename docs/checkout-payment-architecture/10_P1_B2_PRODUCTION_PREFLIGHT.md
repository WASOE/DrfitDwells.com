# P1 B2 — Production Read-Only Preflight (2026-12-20)

**Accepted/frozen implementation SHA:** `920fde80df6f2089c95abca67c6eac0a195ad50a`
**Merged:** PR #107 merged at head `2a2db90f5339c04ea53439f046c9554fb654bef9`; master merge commit `0b8c1b1278a70181476f534dfa27122a2e0ae7f8`.
**Verified master / deployment candidate:** `d76af8ff69c109b02ffc6b7428b36a7882391fbb` (PR #108 merge); exact-master CI 5/5 success. Application/ops code unchanged from the frozen implementation.
**Release artifact:** `driftdwells-d76af8ff69c109b02ffc6b7428b36a7882391fbb.tar.gz`, 26,389,289 bytes, 1108 files, zero git-blob hash/mode mismatches, SHA-256 `e32169cf139585ec70fd4cea7d4700bd25d69b1789052c958336f75470d43470`. Packaged locally, **not externally published, deployed, or activated**.
**Production state observed:** API `290b38cf0b15…` (B1 deployed), payments enabled.
**Mode:** read-only for production. No index created, no document written, no flag changed, no deploy, no Stripe mutation.
**Rehearsal:** barrier, drain, cleanup and rollback control logic proven in isolation (70/70) — `11_P1_B2_CUTOVER_REHEARSAL_AND_AUTHORIZATION.md`. **The single final authorization request is §7 of that document**; §7.2 below is now only a pointer.

This document records merges, local packaging, read-only evidence, and a proposed transition. It grants no production authorization. Sections 3–7 supersede the earlier expiry-based transition and three-part request: **activation is blocked while continuous payment availability is required and no authorized, proven cutover barrier exists**.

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

### 3.1 Exact, private read-only scope (2026-12-20)

Fresh primary Mongo reads and Stripe retrieves ran **05:46:39.572–05:47:05.803 UTC**. A paginated Stripe history scan finished **05:48:09.511 UTC**. Neither is an atomic snapshot or permission to mutate.

- 347 sessions; 323 distinct canonical/lease/unresolved/superseded PI references retrieved: **163 `requires_payment_method`, 126 `succeeded`, 34 `canceled`**.
- **A: 152 unfinalized no-lease sessions:** 149 `requires_payment_method`, two `succeeded`, one `canceled`.
- **B: 15 stale-lease PIs:** 14 `requires_payment_method`, one `canceled`.
- **A + B cancellation candidates: exactly 163 distinct live PIs (149 + 14).** All observed `unpaid`/`open`, zero Stripe amount received, matching metadata checkoutId, no linked Booking. Six have existing **failed**, unlinked Payment rows; preserve that history.
- Three additional stale leases have no stored PI; three `paid` leases must be retained. The 18 stale leases comprise 16 `active` and two `cancel_pending`.
- All 525 Stripe PIs were listed across six pages. Two additional application PIs without stored references were found, both `canceled`; no chargeable **metadata-identifiable** unbound PI was found. No PI matched the three no-PI lease checkoutIds. This does **not** prove absence of an in-flight create or an orphan lacking identifying metadata.

The private directory `/tmp/opencode/b2-transition-authorization/` is mode `0700`; its files are mode `0600`. `owner-scope-manifest.json` contains exact PI/session IDs, versions, quote hashes, lease generations/resource IDs, exclusions, source hashes and proposed actions. `cancellation-review.tsv` contains the exact 163 cancellation rows. No credentials, client secrets, recovery tokens, or guest names/emails are included; do not commit these operational identifiers or full resource records.

**Owner-review manifest SHA-256:** `4dad743958e0c6090d427239e5740fa2ac8bdac309490c8b49dbcd4d5242ae91`.

This is a baseline allowlist, not a forever-current list. Revalidate each row and produce a linked delta manifest at the cutover barrier (§5). Retain the private originals securely; local `/tmp/opencode` storage is not external publication or a durable off-host backup.

### 3.2 Expiry and refusal do not revoke client secrets

Of the 152 no-lease sessions, 151 were expired and one expires `2026-12-20T13:25:58.898Z`. **Neither waiting past that timestamp nor returning 409 revokes a Stripe PI.** All 163 `requires_payment_method` PIs remain confirmable using previously issued client secrets.

The gate-on path refuses a no-lease session carrying a canonical PI (`ensureCanonicalPaymentIntentWithResourceLease`, existing-lease branch). It does not adopt it and does not make it safe to allocate the same inventory elsewhere. Repeated scans, a one-process B2 canary beside B1 writers, or a gate-off B2 deploy do not close this race.

### 3.3 Captured-payment exclusions, corrected by exact identity

- **€120:** the exact PI in the private manifest is `succeeded`, captured €120, refunded €0. It already has one **confirmed Booking** and a linked **paid Payment**, despite the session showing `pi_active`/`unpaid`/`open`. The earlier “no Booking” conclusion was incorrect. Preserve the PI, charge, Booking and Payment. Do not cancel, refund, supersede, rebook, or manually replay recovery as cleanup. Session consistency repair is separate OPS review, not authorized here.
- **€150 duplicate:** full-ID match to the previously refunded duplicate; Stripe charge shows €150 refunded, Payment is `refunded`, session disposition is `refunded`. Preserve the terminal issue/job/refund evidence and exclude it from recovery/rebooking.
- **Original €150 booking:** independently reverified a confirmed Booking (identifier withheld; recorded in the private authorization manifest), linked paid Payment, original PI `succeeded`, refunded €0. No mutation.
- Retain all other succeeded PIs, existing Bookings, ledger records and the three paid leases. Recovery eligibility remains controlled by existing B1 semantics: a succeeded canonical PI may finalize through `finalizePaidCheckout` using persisted snapshot/intent, including expiry override; terminal dispositions remain suppressed. “Keep B1 recovery” does not mean keep running lease-unaware B1 binaries.

### 3.4 Per-PI cancellation and retirement procedure — proposed, not executed

Run only after §7 authorization and a proven legacy-writer barrier. Do not use a blanket due-lease sweep as the scoped cleanup executor.

**Common preconditions for each candidate**

1. Select the exact manifest PI + checkoutId. Reload the session, Booking/Payment links and terminal disposition. Require the authorized version, snapshot hash, canonical identity, unpaid/open state and, for B, exact lease generation/attempt/resource identities. A changed row is a stop/review, not an update to a broader filter.
2. Retrieve that exact PI from the correct live Stripe account. Require matching ID, live mode, checkout metadata, currency and authorized amount. Cancellation permission here covers only `requires_payment_method`, `requires_confirmation`, or `requires_action` with zero amount received, no linked Booking, and no paid/partial/refunded/disputed Payment; existing failed unlinked Payment history is retained. **`requires_capture`, `processing`, `succeeded`, unexpected statuses, amount drift or identity mismatch are not authorized cancellation targets.**
3. If already `canceled`, record a no-op. Otherwise cancel the exact PI with a stable per-PI operational idempotency key and record request ID, status and time without secrets. Re-retrieve after the cancel, including after any timeout/error. Only an authoritative matching `canceled` response permits subsequent retirement/release.
4. If payment wins the race (`processing`/`succeeded`), do not cancel again, release, supersede or replace. Preserve its identity/resources; use existing paid recovery/OPS review, and do not activate until its Booking-owned inventory or another authorized safe disposition is verified. For an A PI there was no lease to “retain”: the barrier, not a fabricated lease, must prevent fresh conflicting allocation.
5. Unknown retrieval/cancel outcomes retain the existing protection and canonical reference; no replacement PI. Halt activation. A cancel API return alone, a missing Mongo PI, or a local timeout is not terminal proof.

**A — 149 unprotected B1 PIs (plus the one already-canceled A PI)**

After verified cancellation, retire each old session with a single exact **compare-and-set** `updateOne`: filter on `_id`, checkoutId, canonical PI, original `sessionVersion`, `quoteSnapshotHash`, exact prior status, `paymentStatus: unpaid`, `finalizeStatus: open`, null/absent lease and no disposition other than null/absent/`none`. Set only `status: superseded` and increment `sessionVersion` by one. Keep the canonical PI reference, quote, intent, expiry and financial history intact as evidence; record cancellation evidence in the protected operational ledger. Require one matched/modified row; on retry accept only the exact already-retired row and its recorded cancellation proof.

This is an explicitly requested operational document mutation, **not** a migration/adoption API in the frozen implementation. Do not use `supersedeCanonicalPaymentIntent` as an unsafe concurrent bulk migration. Retiring is necessary: the B2 commercial guard treats a canonical PI on any non-`superseded` session as a conflict even when Stripe has canceled it. Leaving all rows untouched would strand replacement checkouts. A superseded old session cannot resume; a new server-issued session must acquire B2 claims before any new PI. No customer communication or automatic retry/recharge is included.

**B — 14 stale-lease PIs (plus the one already-canceled B PI)**

Use the accepted exact-lease helpers from the verified artifact, not raw resource deletion:

1. For `active`, call `claimLeaseCancellationPending` with checkoutId, exact generation/hash/PI/sessionVersion and `allowNotDue: false`; require the claim to succeed before cancel. For an existing `cancel_pending` claim, freshly verify its full identity before continuing. No forced generation, snapshot rewrite or `needs_review` override.
2. Apply the common cancellation procedure. Immediately before release, independently re-retrieve `canceled` and reload the exact unpaid session/generation/PI. Keep the barrier in place.
3. Call `releaseExactResourceLeaseGeneration` for only that checkoutId/generation. It releases voucher, facility holds and accommodation by stored identity, releases the commercial owner, then uses `finalizeReleasedLeaseAndClearCanonical` to mark released, clear canonical identity, append the superseded PI and increment version.
4. Verify each backing resource and commercial attempt is released, no pending claim cleanup remains, and no paid/Booking-owned resource changed. A partial release is `needs_review`; keep the barrier, never manually clear flags to force success.

The helper itself does not prove Stripe cancellation: the executor must enforce the independent Stripe checks. Do not invoke broad `reconcileDueResourceLeases` before verifying its whole due set is authorized.

**Three stale no-PI leases**

Explicitly include their exact checkoutId/generation/resource identities in authorization. After all legacy create requests have drained, recheck canonical/lease/unresolved/superseded references, Stripe history and available create-request/idempotency evidence. Absent stored `paymentCreateKey` on these historical rows is **not** proof that Stripe create never occurred. If no-create evidence cannot be established, retain protection and stop; metadata scan alone is insufficient. Only proven no-create cases may use exact `active → cancel_pending → releaseExactResourceLeaseGeneration`; verify resources as for B. No speculative “empty lease” deletion.

### 3.5 Safe adoption is not available in the accepted transition

No candidate is approved for adoption. Accepted B2 has no legacy-PI migration entrypoint: it rejects a canonical PI without a lease before acquisition. Hand-inserting a lease, changing PI metadata, or calling acquisition/bind helpers around a live legacy PI cannot retroactively guarantee inventory protection or exclusive ownership.

Adoption would need separately implemented/reviewed migration, a writer barrier, atomic commercial/inventory ownership, complete quote/intent/voucher/split identity verification, and proof the old client secret remains bound to that owner throughout. That is outside the frozen implementation and this authorization. If cancellation/restart is unacceptable, **defer activation**, not improvise adoption.

## 4. Worker readiness and all resource writers

Observed production: API B1 `290b38cf…`, contract `checkout-payment-v2-recovery-2`; `CHECKOUT_SESSION_V2=1`, split enabled, resource gate unset. The expiry worker is already online at `/home/illoc/releases/api-290b38cf/server`, with `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE=1`. Its cleanup index matches, but its code lacks B2 reconciliation/protected-resource guards.

**Obtain cleanup authorization before any worker replacement.** The accepted replacement reconciles due leases on its first scheduled tick regardless of the resource gate. An unreviewed replacement can cancel PIs and mutate resources even with the API gate off. Perform scoped cleanup first, then compare the entire remaining due set to authorized scope before allowing the replacement to execute. The historical paid leases mean “gate off” is not a blanket proof that B1 writers are harmless.

Keeping only the B2 expiry worker is insufficient. Before any new B2 lease is possible, verify artifact hashes, cwd, effective flags and routing for **every** process that can touch:

- Accommodation expiry/release and lazy expired-header reclaim (`accommodationCheckoutHoldService`).
- Unit/cabin night-claim takeover (`inventory/checkoutNightLeaseClaimEngine`).
- Facility reserve/takeover/expiry (`facilityBookingService`).
- Voucher expiry/maintenance and booking-voucher release (`giftVoucherLedgerService` and callers).
- Session quote/intent/payment preparation, zero-due/voucher finalize, paid finalize/reconciler jobs, OPS/manual/group routes, scripts, cron and standby API processes.

Classify each actual production entrypoint as B2-capable, read-only, or stopped/unroutable under the authorized barrier. Unknown topology blocks activation. Unrelated delivery workers may stay unchanged only after proving they cannot reach these resource writers. Preserve paid recovery execution, using the B2 artifact where it touches resources.

## 5. Cutover protocol and availability conflict

### 5.1 Why a barrier is mandatory

Let **T0** be the fresh inventory start; **Tb** the proven end of every legacy PI-create/resource-mutating request; **Ta** the first admitted B2 preparation. A safe cutover requires:

- No gate-off/B1 PI creator or lease-unaware resource writer can execute after Tb.
- All legacy PIs created or discovered through Tb, including unbound Stripe outcomes, are reconciled before Ta.
- Every unprotected chargeable legacy PI is verified canceled, or a payment-wins case has verified Booking inventory/authorized disposition. No unresolved case is silently discarded.
- Every payment preparation admitted at/after Ta reaches only verified gate-on B2 processes.

A snapshot while B1 remains writable cannot establish these properties. Gate-off B2 also runs the legacy creator. Session-expiry waiting, repeated “zero delta” reads, or rolling one B2 process into a mixed pool do not substitute for Tb.

**No no-gap path exists.** `deploy-api-guarded.cjs` stops the current API then starts a new process on port 5000; it neither provides this PI barrier nor a blue/green handoff. Its automatic rollback may restart B1. `CHECKOUT_SESSION_V2=0` also does not fence preparation on existing V2 sessions. The isolated rehearsal (`11_…`, 70/70) proves the fence, drain, exact-cleanup and lease-safe rollback **logic**; it does not measure production latency or the real edge mapping.

Therefore the default remains **defer all production actions; payments stay enabled on B1**. The following conditional procedure requires an explicit owner exception for temporary new-preparation containment and the API restart gap. Flags staying enabled is not the same as uninterrupted ability to pay. Authorized ceilings: **45 min** containment, **140 s** API gap, **47 min 20 s** total (derivation in `11_…` §4). No edge block, worker stop, deploy or gate change has been performed.

### 5.2 Ordered conditional procedure (not executable without §7 decision)

1. **Approve the single final request** in `11_P1_B2_CUTOVER_REHEARSAL_AND_AUTHORIZATION.md` §7, including all §3 actions, bounded delta rules, worker replacements, index, artifact, gate, rollback constraints, and the **45 min / 140 s** availability ceilings. Map the rehearsed fence/drain to the actual production edge and record the owner-approved window before starting. If the owner retains strict continuous availability, stop here; no partial cleanup/index/deploy is implied.
2. **Revalidate and stage, gate off.** Refresh PI/session/Booking/Payment evidence and exact exclusions; attest the artifact and 5/5 exact-master checks. Securely transfer/verify the private manifest and prepare per-action evidence. Staging an API probe is production work requiring authorization; keep it private, without mutation-capable traffic or unintended schedulers.
3. **Create only the missing index (§1).** Freshly require 22 MATCH/one ABSENT/no conflicts and all eight duplicate probes zero. Record all three collection counts; create the single commercial index; require 23/23 MATCH, exit 0 and unchanged counts. Drift means stop/reinvestigate, not data deletion or index replacement. All pre-existing indexes remain.
4. **Establish the authorized boundary.** Fence every legacy entrypoint that can create/reuse/supersede PIs or mutate checkout resources, including existing-session prep and zero-due/voucher paths, direct/private/standby routes and retries. Keep reads, Stripe webhooks, recovery and paid finalization reachable wherever safely possible; explicitly disclose any API restart gap. Drain admitted requests; retire gate-off creator processes and unsafe resource writers. A PM2 stop, elapsed timeout or lost HTTP connection alone is not proof of no outstanding Stripe create. Require correlated request/Stripe evidence; unresolved remote work blocks Tb.
5. **Freeze the legacy producer set at Tb and enumerate the delta.** Record retired PID/cwd/flags/routes and the last admitted legacy request. Re-read all session references and paginate Stripe creates since T0 with overlap, including creates whose Mongo bind failed. Resolve every discovered PI to its checkout and creator. Produce a hashed, private delta manifest linked to the baseline. Repeated reads are a cross-check **after** the barrier, not its proof.
6. **Execute scoped cleanup under the barrier.** Apply §3.4 to the baseline 149 A + 14 B and two already-canceled records; prove the three no-PI leases safe or stop. Apply the same rules to eligible delta rows only. Run exact release helpers from the frozen artifact with `autoIndex:false`/`autoCreate:false`; do not launch the broad expiry worker as a substitute. Retain all excluded money/Booking records.
7. **Deploy B2-capable writers before new B2 leases.** With intake still fenced, replace API and every identified resource-writing worker/entrypoint with the verified candidate, initially gate off. Keep paid recovery covered through controlled handover; don't leave a lease-unaware B1 recovery process writing alongside B2 leases. Replace the executing expiry worker only after authorized scoped cleanup is verified. Verify its remaining due set, then permit its normal operation; do not change execute to `0`/`1` without the scoped approval.
8. **Final closed-boundary validation.** Require 23/23 index match, duplicate probes zero, exact canceled evidence for every canceled candidate, no unprotected chargeable legacy/delta PI, no unresolved create/retrieval, complete exact-resource cleanup and preserved captured/refunded/paid-lease evidence. Newly succeeded legacy PIs must have completed safe recovery/review before reopening; new PIs outside delta eligibility stop activation. Any post-Tb legacy PI creation invalidates the barrier.
9. **Activate only behind the fence, then open to B2 exclusively.** Set `CHECKOUT_RESOURCE_LEASE_ENABLED=1` on every API that will receive public preparation; verify effective PM2/file env, release and entrypoints. A one-process canary may run only with all other prep writers fenced. Read-only health/contract/resource invariants must pass. No unapproved live-money test. Open the boundary only after all conditions hold; do not leave gate-off API/standby routes serving any portion of prep traffic.
10. **Observe and retain evidence.** Verify first genuine B2 preparations have one indexed live commercial owner, exact resource/quote/PI binding and no second PI; verify paid recovery and terminal-refund suppression. Observe expiry and unknown-outcome retention. Save PM2/provenance only after verification, preserving private checkpoints. Any violation invokes §6 rather than blindly returning traffic to B1.

### 5.3 Bounded authorization for newly created B1 PIs

The consolidated request includes **only** direct public V2 accommodation PIs created by the identified retiring legacy creator set between T0 and Tb, or newly discovered references to those same requests. Each delta row must independently satisfy §3.4, have exact verified session/Stripe identity, no linked Booking or paid/partial/refunded/disputed Payment, no protected B2 lease, and be recorded before mutation in the linked delta manifest.

Cancel/retrieve/retire using A semantics; use B semantics only for a separately identified exact legacy lease generation within approved scope. `processing`/`succeeded` means payment-wins recovery, never cancellation. Exclude installment/invoice/off-session collection, other products/accounts, OPS/manual/group bookings, B2-created PIs and terminal dispositions. Unknown identity or a new stale lease outside the manifest is **not** covered by generic “cleanup all” permission: stop for an amended owner scope. If the owner does not approve this predicate-defined delta, obtain exact-ID delta approval before proceeding, within the same closed barrier.

### 5.4 Stop conditions and evidence

Stop on missing authorization or barrier proof; window overrun; incomplete writer topology; any index conflict/duplicate/count drift; changed per-row CAS identity; unknown Stripe status/outcome; processing/payment-wins without protected inventory disposition; partial release; altered captured/refunded/paid records; legacy creation after Tb; mixed gate traffic; or any second chargeable PI/oversold stay. Never relax a predicate, erase a marker, drop an index or refund to “unblock.”

Maintain a per-row append-only operational ledger: manifest/source/delta hashes, actor/approval/window, before/after exact IDs and versions, Stripe request/retrieval evidence, claim/release results, resource ownership checks, deployment provenance, route/barrier proof, index reports/counts, recovery status, and final go/no-go. Redact secrets and PII. An unresolved row remains unresolved even if it is old.

## 6. Rollback — protect all B2 resources, not just the expiry worker

**No automatic restoration of the B1 API or workers is authorized after B2 can create a lease.** Old API code can reclaim nights/facilities/vouchers lazily while serving ordinary traffic; retaining only the B2 expiry worker does not make that safe. Configure/test rollback policy before the first B2 admission; the deploy helper's B1 fallback is not an accepted post-activation rollback.

- Prefer verified **B2-capable** artifact/process restoration with lease guards and paid recovery intact; leave the gate on while serving new prep. If no healthy lease-aware path exists, retain/re-establish the explicitly authorized boundary and escalate. Do not silently disable the gate while payments continue through the legacy creator.
- Turning the gate off requires simultaneous effective containment of all new prep, including existing sessions; V2 bootstrap off alone is insufficient. This is an availability exception requiring owner authorization, not a claim of continuous payments.
- Preserve `active`, `cancel_pending`, `needs_review` and **`paid`** lease protection; wall-clock expiry is not drainage. A paid lease remains protected in the accepted code. Prove completed Booking conversion/ownership without releasing paid inventory. No paid-marker rewrite or forced lease deletion is a rollback shortcut.
- A later B1 restoration would require a separately approved full-writer compatibility/drain plan, exact no-chargeable-PI proof and safe Booking/resource ownership proof for every affected lease. It is not included here; simply waiting for TTL or counting zero `active` rows is inadequate.
- Keep all additive indexes, fields and audit evidence. Preserve Bookings/Payments/refunds and terminal dispositions; retain B1 snapshot-authoritative paid recovery semantics on lease-aware binaries. No cleanup cancellation outside §3/§5 scope, no refund, deletion or new PI to compensate for failure.
- The frontend is unchanged. Before reopening require health/contract, exact resource/PI ownership, no new duplicates, recovery coverage, 23/23 indexes and only safe routed writers.

## 7. Authorization record — final request is in `11_…` §7

### 7.1 Completed merges and release evidence

PR #107 merged head `2a2db90f5339c04ea53439f046c9554fb654bef9` as `0b8c1b1278a70181476f534dfa27122a2e0ae7f8`. Documentation correction PR #108 merged head `762b2a5899a462cf2ebf2bf9537993413a1f675a` as verified master `d76af8ff69c109b02ffc6b7428b36a7882391fbb`. Both exact-master CI sets passed 5/5; final-master runs `50585279232` and `50585279229`. Accepted implementation remains `920fde80df6f2089c95abca67c6eac0a195ad50a`. The local artifact in the header is verified, not published/deployed.

### 7.2 Final authorization — single request

The **only** authorization request for the cutover is `11_P1_B2_CUTOVER_REHEARSAL_AND_AUTHORIZATION.md` §7. It is indivisible: barrier/drain and availability exception, the exact 163-PI manifest plus bounded delta and three no-PI leases, one index, the verified artifact and all resource writers, gate activation, interruption ceilings (45 min containment / 140 s API gap), exclusions, stop conditions, rollback, and owner sign-off.

Nothing in this preflight is separately approvable, and the earlier three-part request is withdrawn.

Approval of merges, read-only audits, or this draft is **not** approval of this consolidated scope. No production action is inferred from silence. If the availability exception is declined, request a separately designed and accepted migration mechanism rather than modifying the frozen B2 code under this acceptance.

---

**Evidence:** prior read-only captures `/tmp/opencode/b2-prod-*.json`; current `/tmp/opencode/b2-transition-authorization/{production-inventory.json,stripe-discovery.json,owner-scope-manifest.json,cancellation-review.tsv,summary.json,MANIFEST.sha256}`; local artifact `/tmp/opencode/b2-release-artifact-d76/verification.json`; isolated rehearsal `docs/checkout-payment-architecture/rehearsal/{rehearse.cjs,evidence.json,SHA256SUMS.txt}`. Audit drivers `/tmp/opencode/b2-transition-{audit-readonly,stripe-discovery-readonly}.cjs` only read production; the local manifest builder and rehearsal never connect to production.

**Only previously authorized merges were performed. This transition work changed documentation and local private evidence only. No production deployment, index creation, document write, process stop/replacement, flag/routing change, or Stripe mutation was performed. Payments remain enabled.**
