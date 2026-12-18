# B3.0 — Terminal Reconciliation Implementation Note

**Status:** LOCAL IMPLEMENTATION — awaiting independent review. Not merged, deployed, or released. No automatic refunds.

**Worktree:** `fix/p1-b3.0-terminal-reconciliation` (baseline `cb1b11e3ad7d35e4190c148217fa1f520041894d`).

**Spec:** `docs/checkout-payment-architecture/07_B3_0_EMERGENCY_TERMINAL_RECONCILIATION.md` (shipped in the B1 PR). This worktree implements §3 of that spec only; it does **not** implement the full B3 refund service, and it does **not** introduce any B1 change.

## Changes

1. `server/models/CheckoutFinalizationJob.js` — additive `resolutionStatus` (`open` default / `terminal`), `terminalAt`, `terminalReason`.
2. `server/models/CheckoutSession.js` — additive `paymentDisposition` (`none` default; `booking_created`/`refund_required`/`refund_pending`/`refunded`/`payment_retained`/`void`).
3. `server/services/checkout/reconcilePaidCheckoutFinalization.js`:
   - `inspectPaidCheckoutSubject` returns `TERMINAL_RECONCILIATION_SUPPRESSED` + `repairAction: 'none'` when the job `resolutionStatus` is `terminal`, the session `paymentDisposition` is any non-`none` disposition, or the issue status is already `resolved`/`refunded`/`booking_created`/`void`.
   - `discoverReconcileCandidates` excludes terminal jobs and suppressed sessions.
4. `server/scripts/terminalizeDuplicateCheckout.cjs` — controlled terminalization CLI (dry-run by default; safety-refuses any session with a `bookingId`; sets `paymentDisposition: 'refund_required'` + `resolutionStatus: 'terminal'`). Does **not** refund.
5. `server/scripts/checkoutTerminalReconciliation.p1b3.0.test.cjs` — regression tests.

## Reconciliation-loop mechanism (verified in code)

The reconciler re-selects a `failed_permanent` job every tick and calls `open_manual_review` → `recordPaidBookingResolutionIssueSafe` → `$inc: { occurrenceCount: 1 }`, with no terminal state. B3.0 makes the terminalized case a no-op so `occurrenceCount` stops growing.

## Test evidence

- `checkoutTerminalReconciliation.p1b3.0.test.cjs` — **7/7**:
  1. `failed_permanent` duplicate → `open_manual_review` before terminalization.
  2. terminal job → `TERMINAL_RECONCILIATION_SUPPRESSED` + `none`.
  3. terminal session disposition → suppressed.
  4. resolved/refunded issue → suppressed.
  5. candidate discovery excludes a terminally-dispositioned duplicate.
  6. reconcile execute does **not** bump `occurrenceCount` after terminalization.
  7. terminalizing the duplicate preserves the original booking/payment/session (original stays `finalized`/`paid`/linked; duplicate payment stays unlinked).
- No regressions: `reconcilePaidCheckoutFinalization.batch7` 44/44, `checkoutFinalizationWorker.batch5` 18/18, `paidCheckoutWebhookSync.batch3` 31/31, `checkoutFinalizeSideEffects.batch6` 18/18, `paidBookingFinalizationObservability.batch1` unchanged at 17/19 (its 2 failures are the separate webhook event-dedupe workstream).

## Completion round — corrections applied

- `server/services/checkout/terminalizeDuplicateCheckoutService.js` (new) — `verifyDuplicateRefundTarget` (Stripe financial evidence: PI succeeded, exact amount + currency, charge captured/succeeded/not-refunded, payment ownership) + `terminalizeDuplicateCheckout` (atomic Mongo transaction, idempotent, ensures the `PaymentResolutionIssue` stays `needs_review` so a pending refund remains an actively-monitored OPS case).
- `server/scripts/terminalizeDuplicateCheckout.cjs` — rewired to the service; `--dry-run` always verifies financial evidence first.
- `server/scripts/checkoutTerminalizationService.p1b3.0.test.cjs` (new) — 7/7 (verification accept/rejections + atomic/idempotent + orphan refusal).
- Reconciler suppression tests remain 7/7; `reconcilePaidCheckoutFinalization.batch7` 44/44 (no regression).

## Daniela refund-safety conclusion

The duplicate is a clean orphan (session `bookingId: null`, Payment `reservationId: null`, distinct PI/charge), so it can be terminally dispositioned (`refund_required`) and then refunded as a controlled manual OPS action without touching the original booking `6b210386f4e382b4714c62d0` / charge `ch_3UmrcKITK7w1tlgb1ESHNbs7`. B3.0 stops the loop first; the refund remains a separate idempotent manual action (no automatic refunds).
