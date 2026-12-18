# Real Stripe test-mode E2E verification (V2 checkout)

Recovered from the successful B1 verification run on 2026-12-16 and re-run against the
current B1 candidate on 2026-12-18. This is the **only** procedure in the repository that
exercises the checkout against the real Stripe API in test mode. Do not replace it with a
new harness; reuse the script documented here.

- Script: `server/scripts/verifyRealStripeTestModeE2E.cjs`
- Historical recovered copy: `/tmp/opencode/verify-b1-seasonal-mismatch.2026-12-16.cjs`
- Historical evidence: `/tmp/opencode/verify-b1-seasonal-mismatch.evidence.2026-12-16.json`

## Safety rules (non-negotiable)

1. **Test mode only.** The script refuses to run unless the key starts with `sk_test_`.
   Never point `B1_STRIPE_TEST_ENV_FILE` at a file that contains a live key. Never paste
   a key into this document, a command line, a log, or a commit.
2. **No production database.** The script starts its own `MongoMemoryServer` (system
   `/usr/bin/mongod`) and never connects to staging or production MongoDB.
3. **No production services.** It mounts the booking routes in an in-process Express app
   through `supertest`. It does not call a deployed API.
4. **No live Stripe transactions.** It creates one test-mode PaymentIntent, confirms it
   with Stripe's `pm_card_visa` test payment method, and refunds the test charge before
   exiting. Test-mode money only; never use a live key or a real card.
5. Do not add these test-mode Stripe objects to any production report or reconciliation.

## Isolated environment

| Component | Configuration |
|---|---|
| Database | `MongoMemoryServer` with `binary.systemBinary = /usr/bin/mongod` |
| API | `server/routes/bookingRoutes` mounted at `/api/bookings` in a local Express app (`supertest`) |
| Stripe | Real `api.stripe.com`, test-mode secret key only (prefix `sk_test_`) |
| Key source | `STRIPE_SECRET_KEY` in `server/.env` by default, or the file named by `B1_STRIPE_TEST_ENV_FILE` |
| Network | Outbound HTTPS to Stripe test mode; no `STRIPE_API_BASE` override (the script deletes it) |
| Dependencies | `server/node_modules`: express, supertest, mongoose, mongodb-memory-server |

The script sets this environment itself:

```text
NODE_ENV=test
STRIPE_SECRET_KEY=<test-mode key, never printed>
STRIPE_CURRENCY=eur
# STRIPE_API_BASE is deleted so a staging mock cannot intercept the call
CHECKOUT_SESSION_V2=1
FINALIZE_INTENT_PERSIST=1
FINALIZE_INTENT_REQUIRED_FOR_PI=1
MULTI_UNIT_ENABLED=true
MULTI_UNIT_TYPES=a-frame
WINTER_OPERATIONS_ENABLED=0
EMAIL_DELIVERY_REQUIRED=0
```

## Fixture and expected amounts

The script seeds the current models directly:

- Cabin type `a-frame` at €60/night, one parent cabin and one unit.
- Active `normal-stay-standard` cancellation policy v2.
- Active seasonal RatePlan `winter-cabin-stay-2026-27` v3 at €75/night per unit.
- Stay dates are generated at run time: check-in is **today (UTC) + 60 days**, check-out
  **+ 2 nights**, and the RatePlan arrival window is check-in − 30 days to check-out
  + 30 days. Never reintroduce fixed calendar dates; they rot.
- 2 adults.

Expected: public quote **€150**, legacy helper quote **€150**, Stripe amount
**15000 EUR cents**. (Before the B1 fix the legacy helper produced €120 while Stripe
charged €150; the script asserts both now agree with the Stripe amount.)

## Procedure

From the repository root:

```bash
B1_STRIPE_TEST_ENV_FILE=/path/to/server/.env \
B1_STRIPE_EVIDENCE_PATH=/tmp/b1-real-stripe-test-mode-e2e.evidence.json \
node server/scripts/verifyRealStripeTestModeE2E.cjs \
  > /tmp/b1-real-stripe-test-mode-e2e.stdout.log \
  2> /tmp/b1-real-stripe-test-mode-e2e.stderr.log
```

Defaults when the variables are omitted:

- `B1_STRIPE_TEST_ENV_FILE` → `<repo>/server/.env`
- `B1_STRIPE_EVIDENCE_PATH` → `$TMPDIR/b1-real-stripe-test-mode-e2e.evidence.json`

The script prints logged confirmation emails to stdout (`EMAIL_DELIVERY_REQUIRED=0`), so
read the result from the evidence JSON, not the stdout log.

The run performs, in order:

1. Reads the key and aborts unless it starts with `sk_test_`.
2. Starts the in-memory MongoDB, connects, and syncs the checkout/booking/claim/issue indexes.
3. Seeds the fixture and gets `POST /api/bookings/quote` → 200, €150.
4. Computes the legacy helper quote → €150.
5. Calls `POST /api/bookings/create-payment-intent` **without** a client checkout id:
   expects 200, `flowVersion: "v2"`, server-issued `checkoutId`, one-time `recoveryToken`,
   `stripeAmountCents: 15000`, and a canonical `pi_...` id.
6. Confirms that real test-mode PaymentIntent with `pm_card_visa`; expects
   `succeeded`, amount and amount received 15000.
7. Replaces `bookingQuoteService.computeQuoteFromEntity` with a throwing spy, then calls
   `POST /api/bookings`; expects 201 and proves the legacy pricing helper was **never**
   called during B1 V2 finalization.
8. Asserts the Booking and CheckoutSession: total €150, `stripePaidAmountCents` 15000,
   snapshot 15000, `paymentStatus: paid`, `finalizeStatus: finalized`, exactly one Booking
   per checkout id and per PaymentIntent, zero open PaymentResolutionIssues.
9. Replays the same finalize → 200 `idempotentReplay: true`, still one Booking.
10. Recovery status without the token → 404 and no `bookingId`; with
    `X-Checkout-Recovery-Token` → 200 `confirmed`, no `bookingId` or `bookingReference`.
11. Refunds the test charge with idempotency key
    `local-b1-test-mode-cleanup:<paymentIntentId>:v1`, then asserts the refund is
    `succeeded` for the full 15000 EUR and that the charge is `refunded: true` with
    `amount_refunded: 15000`.
12. Disconnects and stops the in-memory MongoDB.

If any assertion fails after the PaymentIntent is confirmed, a `finally` block creates
the same idempotent cleanup refund and asserts the full refund before rethrowing the
original error. A failure before confirmation has no charge to clean up.

## SHA binding and secret handling

- Evidence includes `gitSha` (exact `HEAD`) and `gitDirty`. The script refuses to run
  outside a Git checkout. Run it from a clean tree when the evidence is for review.
- The recovery token, Stripe client secret, and secret key are registered at run time.
  Error output and assertion messages are redacted; response bodies are never printed
  raw (only status/success/code/message). Evidence is scanned for registered secrets and
  known secret patterns before it is written.

## Successful evidence

All runs below used the real Stripe test API and the same fixture. Each test charge was
refunded in full.

| Date | Candidate | PaymentIntent | Charge | Cleanup refund | Booking | Result |
|---|---|---|---|---|---|---|
| 2026-12-16 | B1 original | `pi_3UnB4TITK7w1tlgb2xVXA1RN` | `ch_3UnB4TITK7w1tlgb2Fk9jnEu` | `re_3UnB4TITK7w1tlgb2lH54PM4` | `6b22261fe1603857fb9be4ed` | ok, all invariants true |
| 2026-12-18 | B1 candidate `b3ba42b4` (recovered exact script) | `pi_3UnxL8ITK7w1tlgb2PCYn9B5` | `ch_3UnxL8ITK7w1tlgb2ncJXL6r` | `re_3UnxL8ITK7w1tlgb2fRpJEnD` | `6b24fae8c5329bc07a8f1d83` | ok, all invariants true |
| 2026-12-18 | B1 candidate `b3ba42b4` (repo script) | `pi_3UnxMhITK7w1tlgb2SYcNsKF` | `ch_3UnxMhITK7w1tlgb2OUWFGoz` | `re_3UnxMhITK7w1tlgb2ym0j97L` | `6b24fb48abdb833fcb9b67f0` | ok, all invariants true |
| 2026-12-18 | B1 candidate `b16d3b15` + hardening (dirty tree) | `pi_3Unxc6ITK7w1tlgb1bqcEYgl` | `ch_3Unxc6ITK7w1tlgb1OW3hm7o` | `re_3Unxc6ITK7w1tlgb1jIrAxtF` | `6b24ff04844d05f4b499ffa3` | ok, full refund asserted |

The cleanup path was also exercised by injecting an assertion failure after charge
confirmation: the run exited 1, wrote no evidence, and the `finally` refund
`re_3UnxcgITK7w1tlgb13LgS3FN` succeeded for 15000. An injected error carrying the
recovery token and client secret printed `SECRET_A=[redacted] SECRET_B=[redacted]`.

For every run the evidence contains `ok: true`, `stripeMode: "test"`, and:

```json
{
  "publicQuote": { "status": 200, "totalPrice": 150 },
  "legacyHelperQuote": { "totalPrice": 150 },
  "createPaymentIntent": {
    "status": 200,
    "flowVersion": "v2",
    "serverIssuedCheckoutId": true,
    "recoveryTokenReturnedOnce": true,
    "stripeAmountCents": 15000
  },
  "paymentIntent": { "status": "succeeded", "amount": 15000, "amountReceived": 15000, "currency": "eur" },
  "bookingFinalize": {
    "status": 201,
    "legacyQuoteCalledDuringFinalize": false,
    "totalPrice": 150,
    "stripePaidAmountCents": 15000,
    "sessionQuoteSnapshotTotalCents": 15000,
    "sessionPaymentStatus": "paid",
    "sessionFinalizeStatus": "finalized",
    "bookingCountForCheckout": 1,
    "bookingCountForPaymentIntent": 1,
    "openResolutionIssues": 0
  },
  "replay": { "status": 200, "idempotentReplay": true, "bookingCountForCheckout": 1 },
  "recoveryAuth": {
    "noTokenStatus": 404,
    "noTokenLeaksBookingId": false,
    "authorizedStatus": 200,
    "authorizedState": "confirmed",
    "authorizedLeaksBookingId": false,
    "authorizedLeaksBookingReference": false
  },
  "financialInvariants": {
    "chargedCents": 15000,
    "snapshotCents": 15000,
    "bookingPaidCents": 15000,
    "oneBookingPerCheckout": true,
    "oneBookingPerPaymentIntent": true,
    "onePaymentIntentPerSession": true,
    "noPaidReviewIssue": true
  },
  "testModeCleanupRefund": { "status": "succeeded", "amount": 15000, "currency": "eur" }
}
```

(The example above shows only the stable fields; Stripe and booking ids vary per run.)

## If a run fails

- A failure before PaymentIntent confirmation creates no charge; fix the fixture and re-run.
- A failure after confirmation triggers the automatic idempotent cleanup refund in the
  `finally` block, and the original error is rethrown after the full refund is asserted.
  If confirmation succeeded but the response was lost or an assertion failed before
  `chargeId` was assigned, cleanup retrieves the known PaymentIntent, resolves its charge,
  and refunds it. If the reported error says the cleanup also failed, find the
  PaymentIntent in the Stripe test dashboard, refund its charge manually, and record the
  refund id. Never retry against a live key.
- Do not "fix" the script by weakening assertions or by switching to the loopback Stripe
  double. The loopback double is a separate, faster staging gate
  (`scripts/release-safety/ci-staging.mjs`) and cannot prove real Stripe behavior.

## What this procedure is not

- It is not the CI release-safety browser/staging gate (that uses the loopback Stripe test
  double and Apache).
- It is not a production smoke test and must never be pointed at production.
- It does not deploy, merge, or change any payment flag.
