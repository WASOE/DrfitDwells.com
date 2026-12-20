# P1 B2 — Production Execution Record (sanitized)

**Status:** COMPLETE. B2 cutover executed under owner authorization `8c96d4984469cc4b30015678543daef21ec5667f`.
**Accepted implementation:** `920fde80df6f2089c95abca67c6eac0a195ad50a`
**Deployed release:** `d76af8ff69c109b02ffc6b7428b36a7882391fbb`
**Payment contract:** `checkout-payment-v2-recovery-2`
**Mode:** this record contains counts, timings, statuses and configuration only. It contains no PaymentIntent, charge, refund, customer, booking, or session identifiers and no credential values.
**Machine-readable evidence:** `rehearsal/production-execution-evidence.json` — SHA-256 `5a6b8cf70de7c75c179163370e589be724b6613fd82fc68c29e75cd6301b648f`

---

## 1. Timeline and interruption

| Item | Result |
|---|---|
| Containment start (UTC) | `2026-12-20T07:00:12Z` |
| Cutover verified (UTC) | `2026-12-20T07:06:24Z` |
| New-payment preparation unavailable | **373 s (6 min 13 s)** — ceiling 45 min |
| API request gap during replacement | **2 s** — ceiling 140 s |
| PIs created after the drain boundary | **0** |

Payment availability was restored before verification; the public prep route is reachable and returns validation (not containment) for invalid input.

## 2. Barrier

- External access to API port `5000` blocked with an `INPUT ! -i lo tcp dport 5000 DROP` rule.
- Scoped Apache `503` fence applied to public payment-preparation routes, admitted requests drained, then the fence was removed after activation.
- Direct origin probe from outside failed; loopback and public site remained healthy.
- Persistence: `driftdwells-api-port-fence.service` is **enabled and active**, ordered `Before=pm2-illoc.service`, idempotently applying the rule at boot.

## 3. Cleanup (exact authorized scope)

| Action | Count |
|---|---|
| Chargeable PIs cancelled and re-retrieved `canceled` | **163 / 163** |
| A sessions retired `superseded` under exact CAS | **150** |
| B lease generations released | **15** |
| No-PI stale leases released after proof | **3** |
| Blocked / unresolved rows | **0** |

No-PI proof: session lifetimes below 100 ms, no create key or unresolved reference, no financial artifacts, and zero matches in a full account-wide PaymentIntent scan including time-window and unbound cases.

Captured and terminal exclusions were untouched: one captured payment with an existing confirmed Booking, one fully refunded duplicate, and the original refunded duplicate's Booking/Payment/charge.

## 4. Index

Created exactly:

```
collection: checkoutresourceattempts
key:        { commercialStayKey: 1 }
name:       checkoutResourceAttempt_commercialStay_live_unique
options:    unique, partialFilterExpression
            { isLive: true, commercialStayKey: { $type: 'string', $gt: '' } }
```

Preflight after creation: **23/23 MATCH**, 0 conflicts, 0 duplicate blockers. Collection counts `22 / 22 / 0` unchanged.

## 5. Release, workers and activation

- API replaced with the verified `d76af8ff…` artifact; health, database, capabilities, availability and contract checks passed.
- All required workers repointed to the same release. Worker provenance reported **0 issues**.
- Hold-expiry worker runs B2 code with `ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE=1`.
- `CHECKOUT_RESOURCE_LEASE_ENABLED=1` on the API.
- Runtime guards verified: authoritative attempt index and commercial-stay index both pass.

## 6. Final invariants

- Manifest PaymentIntents: **163 canceled**.
- Leases: **18 released, 3 paid**, no `active`, `cancel_pending` or `needs_review`.
- Unprotected **chargeable** canonical sessions: **0**.
- PaymentIntents created after the barrier: **0**.
- Account PaymentIntent count unchanged at **525**.
- Health and read availability: **200**.

## 7. Credential and network closure

- The exposed JWT signing secret was rotated; `ADMIN_TOKEN_VERSION` advanced to **3**, invalidating all prior admin/ops tokens.
- The stale env token and its file were removed.
- A fresh legacy-admin OPS token was issued and stored at mode `0600`; `/api/ops/session` and `/api/ops/readiness/summary` both return **200**.
- The external `:5000` block is persisted via the systemd unit above.

## 8. Residual notes

1. The API still binds `0.0.0.0`; the persisted firewall unit is the external boundary. Binding to loopback remains a defense-in-depth follow-up.
2. A manual single-process replacement was used because production ran one API process; the guarded helper requires three. The replacement reproduced the helper's start environment and HTTP gates.
3. No live-money checkout was executed for verification.
4. The issued OPS token is admin-scoped and long-lived; rotate by incrementing `ADMIN_TOKEN_VERSION`.

## 9. Independent verification

```bash
git show --stat 8c96d4984469cc4b30015678543daef21ec5667f
sha256sum docs/checkout-payment-architecture/rehearsal/production-execution-evidence.json

systemctl is-enabled driftdwells-api-port-fence.service
iptables -S INPUT | grep -- '--dport 5000'

curl -s https://driftdwells.com/api/health
curl -s https://driftdwells.com/api/bookings/checkout-capabilities
```
