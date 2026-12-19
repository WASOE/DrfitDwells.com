# B3.0 — Emergency Terminal Reconciliation for the Daniela Duplicate Charge (no auto-refund)

**Status:** PROPOSAL — separately scoped emergency prerequisite for the Daniela controlled refund. NOT AUTHORIZED for execution by this document. No code, migration, refund, deployment, or production mutation is authorized here. **Execution completed under the separately approved B3.0 production closure on 2026-12-18 — see `05_P1_CHECKOUT_REMEDIATION_CONTROL.md` §0.3.1.**

**Owner:** OPS (canonical for review/refund decisions).  
**Parent control:** `docs/checkout-payment-architecture/05_P1_CHECKOUT_REMEDIATION_CONTROL.md` (§5 Batch B3).  
**Date:** 2026-12-16

---

## 1. Purpose and scope

B3.0 is a **minimal, additive, no-auto-refund** correction that stops the paid-checkout reconciler from endlessly re-bumping the Daniela duplicate-charge issue. It is the emergency subset of Batch B3 (terminal reconciliation) needed **before** any controlled refund of the duplicate charge. It does **not** implement the full B3 refund service, the B4 read models, or any automatic refund.

In scope:

1. Make the Daniela duplicate/orphan case **terminally discoverable and suppressed** so the reconciler stops re-selecting it and stops calling `open_manual_review` (which `$inc` bumps `occurrenceCount` every tick).
2. Persist a durable terminal disposition on the job, session, and issue for that case.
3. Establish, with a concrete conclusion, whether the exact-target refund of the duplicate charge can proceed independently of this suppression (it cannot — see §5).

Out of scope (unchanged by B3.0): automatic refunds, refund lifecycle service, OPS read models, monitoring rewrite, and any change to the original linked booking/payment.

## 2. Problem statement

Production at `cb1b11e3`:

- The guest’s original stay is correctly booked and paid: booking `6b210386f4e382b4714c62d0`, charge `ch_3UmrcKITK7w1tlgb1ESHNbs7` / PI `pi_3UmrcKITK7w1tlgb15vYy3k3` (€150), linked Payment `6b21037b32c4ce52c5d9c9c3`, confirmation email sent `2026-12-15T09:08:50.021Z`. **Must be preserved untouched.**
- A second checkout for the same stay captured a **duplicate/orphan** charge: session `88e5d233-588c-4c80-9e80-f2537b73d476` (`_id` `6b2103a632c4ce52c5d9ca36`), PI `pi_3UmrjYITK7w1tlgb0fBODIpN` / charge `ch_3UmrjYITK7w1tlgb0mC01fus` (€150, captured, refunded 0), Payment `6b2103d132c4ce52c5d9cac7` (`reservationId: null`), job `6b2103d132c4ce52c5d9cad1` (`failed_permanent`, `DUPLICATE_STAY_CONFLICT`, `bookingId: null`).
- Issue `6b2103f9edda8302f72d89b0` / MRI `6b2103f9edda8302f72d89b3`, status `needs_review`, MRI `open`, `occurrenceCount` **542 at the 2026-12-15 snapshot and ~1082 and rising as of 2026-12-16**.
- `server/services/checkout/reconcilePaidCheckoutFinalization.js` re-selects the `failed_permanent` job every tick (its `resolutionStatus` is `open`, not terminal) and calls `open_manual_review`, which upserts the same issue and `$inc` bumps `occurrenceCount` without terminalizing. The production monitor keeps matching repeated `paid_booking_finalization_failure` logs.

The loop is not a duplicate-charge defect per se (the charge is a single, stable, captured €150); it is a **reconciliation terminalization defect**: the permanent-failure case has no durable terminal state, so it is re-processed forever.

## 3. Exact change required (minimal B3.0)

### 3.1 Terminal discovery / suppression

In `server/services/checkout/reconcilePaidCheckoutFinalization.js` (`inspectPaidCheckoutSubject` / `executeRepair` / candidate discovery):

- Before any repair, classify a subject as **terminal** when any of these holds:
  - `CheckoutFinalizationJob.resolutionStatus === 'terminal'` (or terminal `paymentDisposition` on the session),
  - `CheckoutSession.paymentDisposition` is terminal (`booking_created`, `refund_required`, `refund_pending`, `refunded`, `payment_retained`, `void`),
  - `PaymentResolutionIssue.status` is terminal (`resolved`, `refunded`, `booking_created`, `void`).
- Terminal subjects are excluded from candidate discovery and are **no-op** (no `open_manual_review`, no upsert, no `$inc`, no log). Failed-permanent remains durable evidence; no auto-retry of terminal jobs.

### 3.2 One-time terminal disposition of the Daniela case

Apply (via a controlled, reviewed, idempotent migration/script — **not** ad-hoc DB edits, per I9) the following for the Daniela duplicate only:

- Duplicate job `6b2103d132c4ce52c5d9cad1`: `resolutionStatus: 'terminal'`, `terminalAt` = now, `terminalReason: 'duplicate_stay_conflict_terminalized_for_controlled_refund'`.
- Duplicate session `88e5d233-588c-4c80-9e80-f2537b73d476`: `paymentDisposition: 'refund_required'` (terminal; no auto-refund).
- Duplicate issue `6b2103f9edda8302f72d89b0`: keep `needs_review` but stop further `occurrenceCount` bumps (see §3.1); the issue transitions to `refund_pending` → `refunded` only through the controlled manual refund in §4.
- The original booking/Payment/PI/session are **not** touched.

No `$inc` bump on any future reconciler tick for this case. Re-selection must be idempotent per state transition.

## 4. Controlled exact-target refund (separate, manual, after §3)

Once §3.1/§3.2 are applied, the duplicate charge is refundable via a **manual OPS action** (per I6/I9), not the full B3 service:

1. Target is fixed and unambiguous: charge `ch_3UmrjYITK7w1tlgb0mC01fus`, PI `pi_3UmrjYITK7w1tlgb0fBODIpN`, Payment `6b2103d132c4ce52c5d9cac7` (unlinked, `reservationId: null`), issue `6b2103f9edda8302f72d89b0`.
2. Persist refund intent + deterministic idempotency key (`sha256` over issue/PI/charge/amount/version) **before** the Stripe call; call `stripe.refunds.create({ charge, amount: 15000, reason: 'duplicate' }, { idempotencyKey })`. Crash/retry reuses the same key; never a second refund.
3. On success: Payment → `refunded`, issue → `refunded`, session/job remain terminal. Original booking/Payment/PI untouched; original booking’s paid amount unchanged (I10).
4. Definitive failure → issue `refund_failed` → `needs_review` only via controlled retry with the same key; never automatic.

## 5. Refund independence conclusion (answers the open question)

**Question:** Can the exact-target refund of the duplicate charge proceed independently while the reconciliation issue stays open?

**Conclusion: No — the refund must be sequenced after B3.0 terminal suppression. It cannot safely reach a closed terminal outcome while the reconciler keeps the issue open.**

Rationale:

1. **Moving target.** While the duplicate job remains `failed_permanent`/`resolutionStatus: open`, the reconciler re-selects it every tick and `$inc` bumps `occurrenceCount` (542 → ~1082 and rising). The issue state is therefore not stable; any refund bookkeeping recorded against it can be overwritten/re-bumped by the next tick.
2. **Re-open risk.** The refund lifecycle is `needs_review → refund_pending → refunded`. If the case is not terminally suppressed first, the reconciler will keep re-opening/re-bumping the issue after (or during) the refund, defeating the terminal `refunded` outcome and re-triggering monitor alerts.
3. **Idempotency/audit safety.** A refund idempotency key must be persisted before the Stripe call. Recording that intent against an issue the reconciler is still mutating is not crash-safe and violates the "durable, queryable, actor/reason-evidenced" requirement of I9.

The refund **target** is stable and identifiable today (the duplicate charge/PI/Payment are distinct and unchanged), which is why a refund is *technically possible* right now; but the refund **outcome** cannot be durably closed until the case is terminal. Therefore the correct order is:

> **B3.0 terminal suppression (this spec) → controlled exact-target refund (§4).**

The refund does **not** require the full Batch B3 refund service or a B3 release — only the minimal terminal suppression in §3 plus a manual, idempotent, exact-target OPS refund action. No automatic refund path is introduced, and no change is made to the original booking/payment.

## 6. Acceptance criteria

- Reconciler candidate discovery excludes the terminalized Daniela case; `occurrenceCount` stops increasing; no repeated `paid_booking_finalization_failure` log lines or new `ManualReviewItem`s for this case.
- Terminal state (`job.resolutionStatus=terminal`, `session.paymentDisposition=refund_required`, issue path to `refunded`) is durable and queryable.
- The duplicate refund produces exactly one Stripe refund, updates only the duplicate Payment/issue/session, and leaves the original booking `6b210386f4e382b4714c62d0`, Payment `6b21037b32c4ce52c5d9c9c3`, and PI/charge `pi_3UmrcKITK7w1tlgb15vYy3k3`/`ch_3UmrcKITK7w1tlgb1ESHNbs7` untouched.
- No automatic refund path exists; flags remain default-off.
