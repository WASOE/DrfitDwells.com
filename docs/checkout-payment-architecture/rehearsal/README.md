# B2 Cutover Rehearsal (isolated)

Sanitized record of the isolated rehearsal for the B2 production cutover.

## Provenance

- Accepted implementation: `920fde80df6f2089c95abca67c6eac0a195ad50a`
  (via verified master `d76af8ff69c109b02ffc6b7428b36a7882391fbb`)
- Harness: `rehearse.cjs` — SHA-256 `c250c99502cf396df7edf39fefaa67f5f77ac86bfb8be188444f7429620c19a3`
- Evidence: `evidence.json` — SHA-256 `835b4a71e0fb035db10c87e605367f568d8b5a5b97780aabc9ac85cfaae11850`
- Result: **70/70 checks passed, 0 failures**

## Isolation

| Component | Rehearsal |
|---|---|
| Application code | frozen artifact, real services, unmodified |
| MongoDB | `mongodb-memory-server` (`/usr/bin/mongod`) |
| Stripe | in-process double, no network |
| Edge fence | in-process HTTP server on loopback |
| Production access | none |

The harness exercises the real `checkoutCanonicalPaymentIntentService`,
`checkoutResourceLeaseService`, `checkoutResourceLeaseReconciliationService`,
`accommodationCheckoutHoldService`, session service, attempt fence, and
inventory claim services. Only external I/O and the edge layer are simulated.

## Reproduce

The harness expects the frozen artifact checked out at its constant `ROOT`
(`/tmp/opencode/p1-b1-authoritative-checkout/server`). Adjust that constant for
a different checkout; keep the artifact SHA.

```
NODE_PATH=<artifact-checkout>/server/node_modules \
  node docs/checkout-payment-architecture/rehearsal/rehearse.cjs
```

The harness writes `evidence.json` locally and never connects to production.
It does not mutate the repository or any remote system.

## Sanitization

Committed evidence contains synthetic identifiers only, such as
`pi_rehearsal_###` and locally generated checkout IDs. No production
PaymentIntent, charge, refund, customer, booking, or credential identifiers are
committed. The exact production manifest is referenced only by SHA-256 and
remains private.

## Scope of the proof

The rehearsal proves control logic and invariants: edge admission, drain,
generation retirement, exact-version retirement CAS, verified-cancel gating,
lease claim/release, partial-release handling, paid-lease protection,
activation exclusivity, and lease-aware rollback. It does not measure
production latency, the real edge mapping, PM2 stop/start timing, or real
Stripe error behavior. Those remain conditions of the authorization in
`../11_P1_B2_CUTOVER_REHEARSAL_AND_AUTHORIZATION.md`.
