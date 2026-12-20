# P1 B2 — Isolated Cutover Rehearsal, Interruption Ceiling, and Final Authorization

**Accepted/frozen implementation:** `920fde80df6f2089c95abca67c6eac0a195ad50a` (via verified master `d76af8ff69c109b02ffc6b7428b36a7882391fbb`).
**Status:** Rehearsal complete in isolation. **No production action is authorized by this document.** The single final authorization request is §7.
**Production execution:** COMPLETE — sanitized record in `12_P1_B2_PRODUCTION_EXECUTION.md`.
**Rehearsal result:** **70 / 70 checks passed**, 0 failures.
**Rehearsal artifacts (committed, sanitized):**
- `docs/checkout-payment-architecture/rehearsal/rehearse.cjs` — SHA-256 `c250c99502cf396df7edf39fefaa67f5f77ac86bfb8be188444f7429620c19a3`
- `docs/checkout-payment-architecture/rehearsal/evidence.json` — SHA-256 `835b4a71e0fb035db10c87e605367f568d8b5a5b97780aabc9ac85cfaae11850`
- `docs/checkout-payment-architecture/rehearsal/SHA256SUMS.txt`

**Sanitization:** the committed harness and evidence contain synthetic identifiers only (for example `pi_rehearsal_###` and locally generated checkout IDs). No production PaymentIntent, charge, refund, customer, booking, or credential identifiers are committed. The exact production manifest remains private and is referenced only by SHA-256.

---

## 1. Method and isolation

The rehearsal loads the **real frozen services** from an isolated checkout of the accepted artifact. It does **not** copy or modify implementation code.

| Component | Rehearsal | Production |
|---|---|---|
| Application code | frozen `920fde80` tree, real services | same artifact, once authorized |
| MongoDB | `mongodb-memory-server`, system `/usr/bin/mongod` | production cluster |
| Stripe | in-process double, no network | live Stripe |
| Edge fence | in-process HTTP server on ephemeral loopback port | reverse proxy / edge rule (to be mapped) |
| PM2 / processes | in-memory generation registry | PM2 numeric IDs |
| Production access | **none** | none in this work |

The harness exercises the following real modules, unmodified:

- `checkoutCanonicalPaymentIntentService` (legacy and gate-on preparation)
- `checkoutResourceLeaseService` (`claimLeaseCancellationPending`, `releaseExactResourceLeaseGeneration`, `protectedLeaseOwnsResource`)
- `checkoutResourceLeaseReconciliationService` (`reconcileOneResourceLease`)
- `accommodationCheckoutHoldService` (`expireAccommodationCheckoutHolds`, `releaseDueHeaderThenCleanupClaims`)
- `checkoutSessionService`, `checkoutResourceAttemptFenceService`, unit/cabin night-claim services, gift-voucher/facility index helpers

The only simulated pieces are external I/O (Stripe, Mongo) and the edge admission layer that production must map to its actual proxy. The rehearsal therefore proves **control logic and invariants**, not production latency or production topology.

---

## 2. What was proven — 70/70

### 2.1 Admission fence and drain (13 checks)

| Claim | Rehearsal result |
|---|---|
| Requests admitted before containment complete | 13 / 13 succeeded |
| Requests arriving after containment are refused | HTTP 503 `CHECKOUT_CUTOVER_CONTAINMENT` |
| Drain reaches zero in-flight | observed, then settled in ~1 ms |
| Every Stripe create finished before Tb | 0 creates after drain |
| One PI per admitted request | 13 creates / 13 admissions |
| Post-Tb probe traffic cannot create | 25 / 25 refused 503, 0 creates |

**Critical negative control:** invoking the legacy creator **directly, bypassing the edge**, still creates a PI. The fence alone is not the barrier. The rehearsal therefore also proves:

| Claim | Result |
|---|---|
| Activation policy refuses while the legacy creator is alive | `LEGACY_CREATOR_ALIVE` raised |
| Retired generation cannot be admitted even if containment is lifted | HTTP 503 `GENERATION_RETIRED` |
| No PI created after retirement | 0 |

**Conclusion:** the barrier is *edge admission + process/generation retirement*, not the 503 alone. Any plan that only blocks the edge without proving every legacy creator is stopped is not this procedure.

### 2.2 A-row cancellation and retirement (21 checks)

| Case | Result |
|---|---|
| Normal row | cancel → re-retrieve `canceled` → exact CAS `superseded`, version +1, canonical PI retained |
| Payment wins (`succeeded` before cancel) | not canceled; **refused by verified-cancel gate**; canonical PI/resources retained |
| Unknown cancel + unknown re-retrieve | stays protected; refused by verified-cancel gate; canonical retained |
| Concurrent CAS, same observed version | exactly one winner; version incremented exactly once |
| Stale version (concurrent drift) | refused; row untouched |
| Financial integrity | no Booking created; no Payment status change |

**Design finding:** the Mongo CAS filter does not encode Stripe state. The verified-cancel gate is mandatory; a CAS-only executor could retire a row whose PI later succeeded. The rehearsal enforces the gate and proves refusal.

### 2.3 B-lease cleanup with real helpers (17 checks)

| Case | Result |
|---|---|
| Claim `active → cancel_pending` then exact cancel | claim + verified cancellation |
| Release exact generation | session `released`, canonical cleared, PI appended to `supersededPaymentIntentIds`, hold non-live, attempt non-live, night claims removed |
| Partial resource release | `RESOURCE_LEASE_RELEASE_INCOMPLETE`, lease `needs_review`, canonical retained, commercial attempt retained |
| Paid PI lease | reconciles `marked_paid_pi_succeeded`, no cancellation, release refused (`CHECKOUT_RESOURCE_LEASE_MISMATCH`), hold still protected |

### 2.4 Activation exclusivity (4 checks)

| Claim | Result |
|---|---|
| Two concurrent preparations, same guest/stay | exactly one winner; loser `DUPLICATE_STAY_CONFLICT` |
| Exactly one PI | 1 create |
| B2 identity present in Stripe metadata | `resourceLeaseGeneration` present |
| Winner owns lease zone | accommodation lease attached |

### 2.5 Rollback protection (6 checks)

| Claim | Result |
|---|---|
| B2 guard on, expired protected lease | hold retained; 0 expired |
| Guard removed (B1 semantics) | **hold released — hazard demonstrated** (2 expired in the run) |
| Guard restored after simulation | verified |
| Protected lease predicate | true while `active` |
| Pre-activation rollback | `B1_ALLOWED` (no B2 lease ever created) |
| Post-activation rollback | `B2_CAPABLE_ONLY`, including when live leases reach 0 |
| Paid/needs_review leases | counted as protected, not drained |

**Conclusion:** restoring B1 API/workers after any B2 lease exists can release a hold that a payment-capable checkout still owns. Rollback must restore a lease-aware artifact, never B1.

---

## 3. Measured rehearsal timings (logic only)

| Measurement | Value | Meaning |
|---|---|---|
| Drain of 13 in-flight prep requests to zero | 111.8 ms | local, in-process Stripe |
| Settle after drain | 1.3 ms | admitted requests complete |
| Exact lease release | 24.3 ms | local Mongo + double |

These are **not** production latency estimates. They show the procedure introduces no sleeps, polling loops, or artificial delays. Production timing is dominated by Stripe round-trips and PM2 process replacement.

---

## 4. Maximum production interruption

All ceilings below are **policy limits derived from code constants and the rehearsed procedure**, not measurements of production. The owner authorizes these limits in §7.

### 4.1 Derivation

| Component | Source | Ceiling |
|---|---|---|
| API stop grace (`kill_timeout`) | `deploy-api-guarded.cjs` | 30,000 ms |
| Listener bind retry | 20 × 1,000 ms | 20,000 ms |
| Post-start HTTP gates | 6 endpoints × 10,000 ms | 60,000 ms |
| **API request gap** | sum | **110,000 ms** |
| Safety margin | fixed | 30,000 ms |
| **API request gap with margin** | | **140,000 ms (2 min 20 s)** |
| Post-swap monitoring | 12 × 10,000 ms | 120,000 ms (inside containment; service already serving) |
| Per-row cleanup ceiling | retrieve + cancel + re-retrieve + CAS/release | 2,000 ms |
| 163 rows + 3 no-PI leases | 166 × 2,000 ms | 332,000 ms |
| Index creation | single index | 60,000 ms |
| Deploy + verify block | gap + monitor | 260,000 ms |
| **Expected containment** | owner planning value | **900,000 ms (15 min)** |
| **Hard containment ceiling** | abort threshold | **2,700,000 ms (45 min)** |
| **Total new-payment unavailability** | 45 min + 2 min 20 s | **2,840,000 ms (47 min 20 s)** |

### 4.2 Owner-facing interruption limits

| Surface | Expected | Maximum authorized |
|---|---|---|
| New payment preparation (public create-payment-intent) | ~15 min | **45 min**, then hard stop |
| All HTTP on the API port (reads, webhooks, finalize) | < 1 min | **2 min 20 s** |
| Webhook / paid finalization delivery | < 1 min | **2 min 20 s** (Stripe retries; durable) |
| Existing bookings, refunds, OPS tools | unaffected | unaffected |
| Total customer-visible new-payment unavailability | ~15 min | **47 min 20 s** |

**Rules attached to these numbers:**

1. The 45-minute containment clock starts at barrier engagement and is enforced by wall clock, not by “cleanup looks almost done.”
2. At 45:00 the operator **must not reopen traffic**; the recovery table (§5) applies.
3. An API gap over 140 s is a stop condition, even if the process later becomes healthy.
4. The 120 s monitor runs with intake still fenced; it adds no customer-visible time.

---

## 5. Exact recovery conditions

### 5.1 Stage-based recovery matrix

| Stage | State when aborted | Permitted recovery | Preconditions | Irreversible effects | Max time to recover |
|---|---|---|---|---|---|
| **S0** | Before barrier; nothing fenced | Continue B1 unchanged | none | none | immediate |
| **S1** | Contained; zero mutations | Reopen B1 | drain confirmed; barrier actually removed; legacy creators still healthy | none | ≤ 140 s |
| **S2** | Some PIs canceled / sessions retired; **no B2 lease ever created** | Restore B1 and reopen | no in-flight; no B2 lease ever created (verified by query); unknown/payment-wins rows remain protected; all other writers B1-compatible | Canceled PIs stay canceled; retired sessions stay `superseded`; affected guests must start a new checkout; counts reported | ≤ 140 s after decision |
| **S3** | **Any B2 lease has ever been created** | Restore **B2-capable** API/workers only; keep or re-engage barrier until healthy | B2 artifact provenance verified; lease guards active; paid recovery covered; no B1 writer routed | Cancellations remain canceled; no un-cancel | ≤ 140 s per restart; containment may extend to 45 min |
| **S4** | Activation verified complete | No rollback required | invariant checklist §5.3 | none | n/a |

**Hard rule:** S3 never authorizes B1 restoration, even if every lease currently reads released or paid. “Zero live leases” is not sufficient evidence; the accepted code protects `paid`, and historical paid leases exist in production.

### 5.2 Resume conditions after a transient failure

Resume the **same stage** only if all hold; otherwise escalate to the recovery matrix.

| Failure | May resume if | Must not |
|---|---|---|
| Cleanup request times out | row identity unchanged; barrier still closed; no post-Tb legacy create; window remaining | broaden the row filter or mark unverified rows terminal |
| Stripe cancel error | re-retrieval proves `canceled` | treat API timeout as cancellation |
| Release error | exact generation unchanged; partial release is `needs_review`; barrier held | clear flags, force `released`, or delete resources |
| Index creation error | preflight still 22/23; counts unchanged; no duplicate blocker | drop/replace indexes or delete documents |
| API start/verify failure | rollback artifact is B2-capable and proven; worker topology unchanged | start B1 artifact |
| Deployment helper failure | its automatic rollback target is B2-capable and verified | allow its B1 fallback |

### 5.3 Reopen (go) invariants — all required

1. **Index:** 23/23 MATCH, 0 conflicts, all 8 duplicate probes 0, collection counts identical to pre-create.
2. **Stripe:** every authorized PI independently re-retrieved `canceled`; zero `requires_payment_method` in the authorized scope; zero unresolved retrieval; two captured PIs unchanged (IDs, amounts, refunded amount 0); refunded duplicate and original booking untouched.
3. **Mongo:** no Booking created or altered by cleanup; no Payment status change; retired sessions `superseded` with version +1 and canonical PI retained; B leases released (`released`, resources gone), or paid (Booking-owned inventory proven), or `needs_review` (canonical retained). Any `needs_review` **blocks reopening**.
4. **Writer topology:** every process that can create/reuse PIs or touch accommodation/facility/voucher resources runs the B2-capable artifact, verified by SHA/cwd/effective env/routes; no gate-off prep route remains.
5. **Traffic:** gate on for every process serving prep; a canary proves one indexed commercial owner and `resourceLeaseGeneration` on the PI; no mixed-generation admission in logs.
6. **Health:** `/api/health`, `/api/bookings/checkout-capabilities` (contract `checkout-payment-v2-recovery-2`, V2 on), availability, and OPS readiness pass.
7. **Evidence:** per-row ledger complete; manifest/delta hashes recorded; no row unresolved.

### 5.4 Data guarantees during any recovery

- No refund, capture, booking mutation, or PI re-creation as a recovery action.
- No index drop, no field repair, no marker deletion.
- Canceled PIs are terminal and irreversible; the procedure never claims otherwise.
- Paid recovery continues on lease-aware code; terminal dispositions remain suppressed.

---

## 6. What this rehearsal does **not** prove

Stated explicitly so the authorization is honest:

1. **Production latency.** Stripe and Mongo timings are simulated; the 2 s/row ceiling and 45 min window are policy, not measurement.
2. **Production edge mapping.** The rehearsal fence is an in-process HTTP server. Production must map it to the actual proxy/edge rule and prove it with a request-level test in the authorized window.
3. **Process replacement timing.** The 30/20/60 s constants are from the deploy script; actual PM2 stop/start behavior on the host is unmeasured.
4. **Webhook delivery during the gap.** Stripe retry behavior is assumed, not exercised; paid finalization resumes from durable state.
5. **Real Stripe error variety.** Only modeled outcomes (payment-wins, unknown cancel/retrieve, partial release) are exercised.
6. **Operator execution.** Human runbook adherence is not simulated.

These prevent any claim of a proven **no-gap** transition. The authorization therefore includes an explicit availability exception.

---

## 7. FINAL AUTHORIZATION REQUEST — one scope, entire cutover

> **This is the only authorization request for B2 production cutover. It supersedes the three-part request and any prior transition wording. Nothing outside this scope is approved. Silence, merge approval, audit approval, or approval of the rehearsal is not approval of this request.**
>
> ### 7.1 Decision required
>
> Choose exactly one:
>
> - **DEFER** — keep payments enabled and B1 unchanged; no production action. *(Default.)*
> - **APPROVE** — authorize the entire ordered cutover below, including the stated availability exception, within an owner-specified window.
>
> ### 7.2 Scope (indivisible)
>
> **A. Barrier and drain (availability exception).**
> Temporarily refuse new payment/resource preparation at the edge and retire every legacy PI-creating/resource-writing process, then drain admitted requests. Continuously available new-payment preparation is **not** provided. Webhooks, reads, and paid finalization remain available except during the API replacement gap.
>
> **B. Legacy cleanup — exact manifest.**
> Manifest SHA-256 `4dad743958e0c6090d427239e5740fa2ac8bdac309490c8b49dbcd4d5242ae91`:
> - Cancel and re-retrieve the **163** chargeable PIs (149 no-lease B1 + 14 stale-lease).
> - Retire the 149 A sessions with the exact `superseded` CAS; retire the one already-canceled A row.
> - Claim/cancel/verify/release the 15 exact B lease generations (14 proposed + 1 already canceled).
> - Include the **3 no-PI stale leases** only after no-create proof.
> - Include predicate-bounded pre-Tb new B1 PIs (§5.3 of the transition plan) in a linked delta manifest.
>
> **C. Index.**
> Create exactly `checkoutresourceattempts { commercialStayKey: 1 }`, name `checkoutResourceAttempt_commercialStay_live_unique`, unique, partial `{ isLive: true, commercialStayKey: { $type: 'string', $gt: '' } }`; pre/post probes; unchanged counts; 23/23 MATCH.
>
> **D. Release and workers.**
> Deploy the verified `d76af8ff…` artifact (SHA-256 `e32169cf139585ec70fd4cea7d4700bd25d69b1789052c958336f75470d43470`); replace the executing expiry worker and **every** identified resource-writing process after cleanup authorization and before expiry execution; keep `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE=1` on the approved replacement.
>
> **E. Activation.**
> Stage gate off, then set `CHECKOUT_RESOURCE_LEASE_ENABLED=1` on every process serving prep, exclusively behind the proven boundary. `CHECKOUT_SESSION_V2=1`, split payments, and recovery remain enabled.
>
> ### 7.3 Interruption limits authorized
>
> | Surface | Maximum |
> |---|---|
> | New payment preparation | **45 min** hard ceiling (expected 15 min) |
> | API HTTP (reads/webhooks/finalize) | **2 min 20 s** per replacement |
> | Total new-payment unavailability | **47 min 20 s** |
>
> At the hard ceiling, do not reopen; apply §5.
>
> ### 7.4 Exclusions (no approval implied)
>
> No action on the two captured PIs, the €120 confirmed Booking, the fully refunded €150 duplicate, or the original €150 Booking/Payment/PI. No adoption, capture, refund, rebooking, recharge, customer communication, index drop, unrelated flag change, or B1 restoration after any B2 lease exists.
>
> ### 7.5 Binding conditions
>
> - All §5.3 reopen invariants and all stop conditions bind this authorization.
> - Any stop condition invokes §5, not a workaround.
> - The per-row ledger and hashes in §8 must be complete before reopening.
> - Production execution additionally requires the concrete edge/drain/rollback rehearsal mapping described in §6 to be recorded for the actual production topology.
>
> ### 7.6 Owner sign-off (required fields)
>
> ```
> Decision:            [ ] APPROVE            [ ] DEFER
> Window start (UTC):  ______________________
> Window end (UTC):    ______________________   (containment ≤ 45 min)
> Max API gap:         140 s
> Approver:            ______________________
> Approved at (UTC):   ______________________
> Confirmation:        "I authorize the indivisible scope in §7.2, including the
>                       availability exception, and accept the interruption limits
>                       and recovery conditions in §4–§5."
> ```

---

## 8. Evidence and provenance

| Item | Value |
|---|---|
| Rehearsal harness SHA-256 | `c250c99502cf396df7edf39fefaa67f5f77ac86bfb8be188444f7429620c19a3` |
| Rehearsal evidence SHA-256 | `835b4a71e0fb035db10c87e605367f568d8b5a5b97780aabc9ac85cfaae11850` |
| Checks | 70 passed, 0 failed |
| Database end-state | 28 sessions, 4 live attempts, 3 live holds, 6 night claims |
| Production reads during rehearsal | none |
| Implementation files modified | none |

The rehearsal expects the frozen artifact checked out at the constant `ROOT` in the harness and is reproducible with:

```
NODE_PATH=<artifact-checkout>/server/node_modules \
  node docs/checkout-payment-architecture/rehearsal/rehearse.cjs
```

It writes its evidence locally; it never connects to production.

**No production deployment, index creation, document write, process stop/replacement, flag change, or Stripe mutation has been performed. Payments remain enabled. The accepted implementation remains frozen at `920fde80df6f2089c95abca67c6eac0a195ad50a`.**
