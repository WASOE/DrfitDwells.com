# REBOOK API write gate

The production API accepts REBOOK writes only when `REBOOK_ENABLED` is the
exact string `true`. Missing, empty, malformed or any other value keeps the
gate closed. The HTTP route and both exported REBOOK service entry points check
the gate before database access. REALLOCATE and other reservation/payment
operations do not use this setting.

## Deployment order

1. Deploy this gate-only change from its reviewed release. Keep
   `REBOOK_ENABLED` unset or explicitly set it to `false` in the production API
   environment. Restart only through the guarded API deployment procedure.
2. Before cutover, explicitly set `REBOOK_ENABLED=false` in both isolated
   candidate and rollback environments. Confirm the old live PM2 environment
   does not contain `REBOOK_ENABLED=true`; the guarded launcher overlays
   non-empty current PM2 values on the candidate `.env`. Probe the candidate
   directly on `127.0.0.1:5001` using an authenticated request with a valid,
   non-existent source ID to `POST /api/ops/reservations/:id/actions/rebook`.
   It must return HTTP 503 with `details.code = REBOOK_DISABLED`.
3. After cutover, repeat that authenticated request directly on
   `127.0.0.1:5000` and through public ingress. Verify the production PM2
   environment has no true REBOOK flag. The service-level checks protect
   internal callers as well as HTTP.
4. Deploy the separately reviewed durable source-ownership release with the
   gate still closed. Do not resume an old API process or allow any old-version
   REBOOK writer to run after the ownership release.
5. Before enabling REBOOK, verify all active API executors use the ownership
   protocol, inspect historical REBOOK operations for ambiguous target/claim
   ownership, and reconcile any ambiguity. Enable only by setting the exact
   value `REBOOK_ENABLED=true` for every API process and restarting through the
   guarded process procedure. Recheck the effective value on every process.

For the first production enablement, use the guarded deployment runner with a
private plan containing `"enableRebookOnCutover": true`. The guard only accepts
this mode when current and candidate are the same ownership release, all
current/candidate/rollback environments explicitly have the gate closed, the
candidate source contains the Booking ownership CAS, and read-only Mongo
counts find zero REBOOK StayChanges and zero source-owner fences. It then
restarts only the specified API from that exact release with the flag enabled,
verifies the effective PM2 value, health/Ops endpoints and worker stability,
and saves only after verification. On failure it restores the gate-capable
rollback release with REBOOK disabled. Never enable by an unguarded PM2
environment update.

## Keeping REBOOK enabled across deploys (owner-approved 2026-12-30)

The private deployment plan states the REBOOK gate explicitly. At most one of
these booleans may be `true`:

| Plan field | Use | Preconditions (preflight) |
|---|---|---|
| `enableRebookOnCutover` | First enablement only | Same release for current and candidate; current, candidate and rollback gate-disabled; candidate has the ownership protocol; zero `rebook` StayChanges and zero source-owner fences |
| `keepRebookEnabled` | Every routine deploy while Reassign is live | Current API runs with `REBOOK_ENABLED=true`; candidate and rollback probes gate-disabled; **both** candidate and rollback releases contain the ownership protocol (`verifyOwnershipRelease`) and the cross-type settlement rules of PR #119 (`verifyRebookSettlementRelease`). A newer candidate release is allowed |
| `disableRebook` | Explicitly turn Reassign off | None |
| none | Gate stays off | Refused if the current API is enabled (effective value: PM2 env over `.env`). An enabled gate is never turned off silently |

Rollback is started with `REBOOK_ENABLED=false`, except in keep mode: there the
rollback release has been verified to contain the ownership protocol and is
restored enabled, so a failed deploy returns to the previous state instead of
closing the gate permanently (first enablement still rolls back disabled). After
cutover the guard verifies that the new API's effective PM2 value matches the
mode (`true` for enable/keep, `false` otherwise). Never enable or keep REBOOK by
editing the PM2 environment outside the guard.

Owner-reconciled history (approved 2026-12-30): if REBOOK records already exist,
first enablement additionally requires `reconciledRebookStayChangeIds` listing
them. The guard then requires the production REBOOK StayChanges to be exactly
that list, each `completed` with a matching source fence, cancelled
`rebooked_or_moved` source linked to its replacement, replacement
`settledByStayChangeId` link, no other source fences and no open REBOOK review
items. Production's only historical record: `6ad1f2398905434e135a3973`
(2026-10-16, The Cabin -> Stone House, complimentary upgrade).

First production rollout of PR #119: (1) deploy the PR #119 release with no
gate field (REBOOK stays off); (2) run a second guarded cutover of that same
release with `enableRebookOnCutover: true` (requires zero REBOOK history);
(3) every later deploy uses `keepRebookEnabled: true` with PR #119-or-newer
candidate and rollback releases.

## Rollback

Keep REBOOK disabled before and throughout rollback. The pre-gate API ignores
`REBOOK_ENABLED`; therefore restoring it while REBOOK is enabled can reopen the
old unsafe writer. Do not resume the pre-ownership writer against any source
booking consumed or fenced by the new protocol. Preserve source ownership and
inventory claims for explicit reconciliation.

No migration or index creation is required for the gate. Do not use a
production booking as a gate test.
