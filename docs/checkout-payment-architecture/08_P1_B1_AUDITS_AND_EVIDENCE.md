# P1 B1 — Independent Audits and Test Evidence

**Status:** CLOSED. B1 merged and deployed to production at master `290b38cf0b1570e19a5dbdb1cb0d9a52ba74d2bd`. Payments enabled on `checkout-payment-v2-recovery-2`. All evidence preserved. Prepared B2 starting point.
**Parent control:** `docs/checkout-payment-architecture/05_P1_CHECKOUT_REMEDIATION_CONTROL.md`  
**Branch:** `fix/p1-b1-authoritative-checkout` (original baseline `cb1b11e3ad7d35e4190c148217fa1f520041894d`; reconciled with `origin/master` `28aaf00651d7d365d538f0ddcea303748d20ff27` in merge `e37951cc`). **Production master SHA:** `290b38cf0b1570e19a5dbdb1cb0d9a52ba74d2bd` (`28aaf00651d7d365d538f0ddcea303748d20ff27` + accepted `b86431b50cb78fda6bbc351444520cf290911e5a`).

---

## 1. First independent audit — verdict: CORRECTIONS REQUIRED

The first audit reviewed the original (pre-correction) B1 implementation and returned **CORRECTIONS REQUIRED**. Its findings drove the correction round. Summarized (the full transcript was delivered in-session; this is the durable record):

| # | Severity | Finding | Correction delivered |
|---|---|---|---|
| 1 | P0 | Axios recovery-token interceptor wrapped the request body in `String(config.data)`, so object-payload requests never carried `X-Checkout-Recovery-Token`. | `client/src/services/api.js` attaches the header unconditionally on object payloads. |
| 2 | P0 | Checkout token storage was not isolated to the matching `checkoutId`; a stale token could carry across sessions. | `checkoutSessionV2Storage.js` preserves the token only when the stored `checkoutId` matches. |
| 3 | P1 | Payment contract version not incremented after behavior change; deployment verification gates still pinned to the old version. | Bumped to `checkout-payment-v2-recovery-2` and updated all 26 references. |
| 4 | P1 | No safe compatibility path for pre-B1 in-flight sessions / previously issued PaymentIntents; a returning guest risked a duplicate PI/charge. | Legacy `POST /checkout-sessions/:checkoutId/recovery-token` claim endpoint + client claim flow + "never blindly restart" blocking. |
| 5 | P1 | Recovery UX was gated behind a disabled flag (`CHECKOUT_RECOVERY_UX`/`VITE_CHECKOUT_RECOVERY_UX`), so the truthful post-payment safety was not live. | Recovery helpers made flag-independent; panel `confirmed` phase discloses no booking id. |
| 6 | P1 | Staging gate depended on an external stripe-mock (docker/`gh` binary) that hung; no compiled-browser checkout flow actually executed. | Deterministic loopback `stripe-mock-local.mjs` + async Playwright; 6 compiled-browser staging tests. |
| 7 | P2 | Baseline test failures not investigated/classified. | 13 server + 4 client pre-existing failures classified (fixture vs application defect); none are B1 regressions. |
| 8 | P2 | Production worker-config drift not documented. | `06_P1_OPS_WORKER_CONFIG_CORRECTION.md`. |
| 9 | P2 | No separate Daniela terminal-reconciliation spec. | `07_B3_0_EMERGENCY_TERMINAL_RECONCILIATION.md`. |

## 2. Second independent audit — verdict: ACCEPTED

Full read-only re-audit of the corrected implementation. Method: re-read every diff, re-ran the staging gate and all B1 suites, wrote and removed a throwaway cross-session security test, and re-verified the baseline failure counts against the clean baseline worktree.

### 2.1 Findings

1. **Prior P0/P1/P2 corrections** — all independently re-verified (interceptor, token isolation, contract version, V2-finalize-before-legacy-quote, legacy claim, truthful UX, staging gate).
2. **Legacy claim endpoint security** — unauthorized acquisition (wrong PI → uniform 404), cross-session (token bound per session, `timingSafeEqual` SHA-256), and replay (once-only atomic `findOneAndUpdate`) are all enforced. One non-blocking recommendation: add guest-email as a second factor.
3. **Token isolation/transmission** — verified at code level and via `api.test.js` + the compiled-browser staging test.
4. **Staging gate** — re-ran: 6/6 pass; webhook is real HMAC-SHA256-signed; the mock does not conceal B1 defects. Minor observation: the mock does not enforce Stripe's amount/currency/metadata constraints (mitigated by unit tests).
5. **Contract version / deployment / rollback / recovery** — version enforced in all gates; changes additive and rollback-safe; "never blindly restart" verified.
6. **47-file review** — all in-scope, no unnecessary complexity, no regressions; test diffs strengthen (not weaken) assertions.
7. **Baseline failures** — the 13 known server + 4 client suites were re-verified as pre-existing at baseline; later full-suite classification and B3.0 reconciliation are recorded in §3.5/§4. No B1 regressions, no waivers.
8. **Financial invariants + truthful recovery** — staging DB assertions confirm I1/I2/I4/I8/I10; recovery panel `confirmed` is identifier-free.

### 2.2 Verdicts

- **B1: ACCEPT** (2 non-blocking recommendations — see §5).
- **06 OPS worker-config correction: ACCEPT** (critical drift correctly identified).
- **07 B3.0 spec: ACCEPT** (reconciler-loop mechanism verified in code; refund-independence conclusion sound).

### 2.3 Third independent review (2026-12-18, `e14c2b62`) — verdict: RELEASE ACCEPTANCE REJECTED

The third review rejected release acceptance and raised eight findings. Corrections were applied on the same branch; the earlier acceptance does not transfer to the corrected commit.

| # | Finding | Correction | Evidence |
|---|---|---|---|
| 1 | Public V2 booking finalization and replay returned booking data without authorization. | `POST /api/bookings` now calls `assertPublicCheckoutSessionAccess` before V2 finalization and before any replay booking response. Sessions with a stored hash require `X-Checkout-Recovery-Token`; pre-B1 sessions with no hash are authorized only by exact canonical PaymentIntent proof (constant-time compare), never a bare checkoutId. Uniform 404 otherwise. | `checkoutQuoteAuthority.p1b1.test.cjs` 16/16, including token-required, uniform-404, and pre-B1 PI-proof tests. |
| 2 | A payment could be classified as received, or a permanent paid-review outcome recorded, without verified successful capture. | `finalizePaidCheckout` rejects non-`succeeded`, uncaptured, or zero/`amount_received` PaymentIntents as a **non-permanent** `PAYMENT_NOT_SUCCEEDED` (`paymentNotCaptured: true`, `needsReview: false`, `permanent: false`). Only a captured succeeded PI reaches permanent mismatch review. Recovery status no longer treats a `failed_permanent` job alone as payment received. | `finalizePaidCheckout.batch4.test.cjs` 14/14 (new uncaptured test); `checkoutRecoveryStatus.batch9.test.cjs` pass. |
| 3 | Coordinated frontend/API/worker deployment and rollback, including interrupted recovery, were incomplete; restoration did not test actual contract compatibility. | API probes read the contract of the release being probed. Rollback artifact verification takes its expected contract from that SHA's verified Release safety staging evidence (never from the artifact). Activation smokes the target against its contract and the restored frontend against its own contract. Interrupted recovery smokes the restored release's contract. | `deploy-api-guarded.test.cjs` 63/63; release-safety suites 79/79 (atomic-production recovery/restoration tests included). |
| 4 | Staging-evidence generation did not match the production artifact verifier. | The staging spec now writes `stripeApiHost`, `databaseName`, and exactly the `quote`/`finalize-intent`/`create-payment-intent` rows in `responses`; lifecycle rows moved to `lifecycleResponses`. | `release-gate.test.mjs` feeds the generated shape to `assertStagingEvidence` and proves the old shape (lifecycle rows inside `responses`) is rejected. |
| 5 | Recovery-token issuance used a process-wide plaintext token map. | The map was removed. Tokens live in an `AsyncLocalStorage` request context; the same request returns the token in its DTO or attaches it to its error details. Nothing is readable outside the request. | `checkoutRequestContext.test.cjs`: concurrent requests keep their own tokens; no token exists outside a request context. |
| 6 | V2 booking route could lose asynchronous errors. | `return await executeV2BookingFinalize(...)` restores rejection propagation to the route error handler; authorization errors are mapped to the uniform checkout 404 instead of a 500. | Source regression assertion in `checkoutQuoteAuthority.p1b1.test.cjs`. |
| 7 | Ambiguous Stripe confirmation outcomes could encourage another payment. | Processing/`requires_action`/`requires_capture` and uncaptured outcomes are non-permanent. The route returns `PAYMENT_PROCESSING` or `PAYMENT_NOT_CAPTURED` with `canRetryPayment: false`; the client enters the read-only recovery panel for ambiguous statuses and maps the new codes without retry copy. | `ConfirmBooking.v2.test.jsx` + handshake 60/60. |
| 8 | `FINALIZE_DOMAIN_SERVICE` rollout semantics conflicted with the locked control file. | The control file and flag comment now state the flag is not a V2 gate: V2 always uses snapshot-authoritative `finalizePaidCheckout` and can never fall back to legacy re-pricing, with the flag on or off. | `checkoutQuoteAuthority.p1b1.test.cjs` finalizes with the flag set to `1` and proves the legacy quote helper is never called. |

Test-count correction: the previously documented `68/68` for `production-artifact` + `production-smoke` + `atomic-production` was wrong; at `e14c2b62` it was **69/69**. After these corrections it is **70/70** (the combined release-safety run including `release-gate` is 79/79).

### 2.4 Fourth independent review (2026-12-18, `b2ed217e`) — verdict: RELEASE ACCEPTANCE REJECTED

Four findings remained. Status after correction: **corrected, pending independent review** (they are not marked accepted here).

| # | Finding | Correction | Targeted evidence |
|---|---|---|---|
| 1 | Recovery token not attached to actual browser `POST /bookings` finalization (redirect recovery, voucher-only), and token identity not verified. | The Axios interceptor attaches `X-Checkout-Recovery-Token` to `POST /bookings` and only when the stored token's `checkoutId` matches the request payload. Redirect recovery uses the same client path. | Compiled-browser staging tests 6 and 7 drive the real client to `POST /bookings` and assert the header equals the preparation token and the body `checkoutId` equals the session; staging **8/8**. Voucher-only shares `bookingAPI.create`; `api.test.js` proves the token is attached for a `noPaymentRequired` payload (a full voucher-only browser flow needs a redeemable voucher fixture not present in staging). |
| 2 | Stripe retrieval failures could establish capture or permanent paid review. | Network failure, missing PaymentIntent and unavailable Stripe client now throw non-permanent `STRIPE_RETRIEVE_FAILED` with `paymentNotCaptured`, `needsReview: false`, `permanent: false`; a missing PI is not marked ambiguous. | `finalizePaidCheckout.batch4.test.cjs` **17/17** (three new tests). |
| 3 | Coordinated frontend/API/worker restoration and interrupted recovery were not genuinely verified. | Rollback artifact contract comes from verified staging evidence. Tests now run the real `smokeProduction` and assert the exact release asset, contract and API release per phase, plus pointer identity after success, failed activation and interrupted recovery. The API rollback probe reads the probed release's contract and the restoration test asserts the exact rollback PM2 id/role and the worker gate before save. | Release-safety **79/79**; `deploy-api-guarded.test.cjs` **63/63**. |
| 4 | Ambiguous Stripe confirmation network failures, including errors without PaymentIntent status. | `isAmbiguousStripeConfirmation` treats processing/action/capture and errors without a definitive PI status as unresolved, while card/validation errors stay retryable. The client enters read-only recovery on those outcomes and does not render a pay-again action until the original outcome is established. | `checkoutRecoveryUx.batch9.test.jsx`, `ConfirmBooking.v2.test.jsx`, `api.test.js`, storage and handshake **91/91**. |

Publication gate: the generated `staging-evidence.json` (8/8 staging tests, `sha`/`workflowRunId` bound) passes the production `assertStagingEvidence` with zero errors; `responses` is exactly `quote, finalize-intent, create-payment-intent` and lifecycle rows stay in `lifecycleResponses`.

### 2.5 Fifth independent review (2026-12-18, `1bf490e3`) — verdict: B1 UNAPPROVED

The recovery-token and Stripe-retrieval findings were accepted. Coordinated restoration was **rejected**: the frontend activation script uses a single API SHA, does not cut over or restore the API/workers, and the controlled smoke fixtures are not independently observed release identities. Payment recovery was **partially accepted**: errors before `stripe.confirmPayment` could enter read-only recovery. The latter is corrected by tracking whether confirmation started, with mounted-client tests for pre-confirmation finalize-intent failure and post-confirmation network failure.

The new operator-invoked `scripts/release-safety/coordinated-rollback.mjs` stages the verified historical frontend artifact, checks the live API/worker/frontend identities, invokes the existing guarded API cutover, re-pins workers only after observing the target API, and activates the historical frontend only after observing matching API contract and workers. A private journal remains until the final pair is observed. On failure or `recover`, it promotes an independently candidate-attested prior API release with a fresh reverse guard plan, re-pins workers, restores the frontend and re-observes the pair. The existing frontend-only rollback is **not** represented as coordinated. This is code/test evidence, **not** an operational rehearsal or independent acceptance; no deployment was performed.

Operator inputs are a private (0600) JSON configuration and a **unique private (0700) state directory per attempt**. `api.current`, `api.target`, `api.restoreCandidate`, `api.restoreRollback` each contain `{sha,root,manifest}` (and `attestation` where the guard requires it); `api.forwardPlan` names the already-probed guarded plan (its rollback role must point to the original API release). `restoreCandidate` must be a **separate candidate-attested, index-safe prior API release**, not an assumption that a historical rollback-role attestation can be promoted. `frontend.current` and `frontend.target` contain `{commit,runId}`; `frontend` may also specify the standard `releases`, `state`, `pointer`, `sharedAssets` and `stableTest` paths. `workers` supplies `currentRoot`, `targetRoot` and `restoreRoot`. With `OPS_VERIFY_TOKEN`, `DRIFT_ORIGIN_IP` and `VITE_STRIPE_PUBLISHABLE_KEY` in the protected environment: `node scripts/release-safety/coordinated-rollback.mjs rollback <config> <state-dir>`; if interrupted, use `recover` with the same arguments. A stale `coordinator.lock` requires an operator to inspect PM2 and the journal before clearing the lock/retrying recovery. Interrupted reverse probe creation can reattach only independently verified identities; a changed active API PM2 ID requires fresh listener/HTTP observation and guarded preflight. Any drift or inability to restore retains the journal; never rerun `rollback` over a pending journal.

### 2.6 Sixth independent review (2026-12-18, `b9ccdc49`) — verdict: CORRECTIONS REQUIRED

Payment recovery was **accepted**; it is unchanged. The five rollback findings are addressed for another independent review, **not independently accepted**:

1. The forward guard's read-only three-API preflight establishes the exact production/candidate/rollback IDs, listeners and workers. Only those two identified loopback probes are excluded when calling the one-API worker planner; unrecognized or drifted processes fail closed. No guard topology rule was relaxed.
2. Before forward cutover, the existing API guard's new read-only `--verify-candidate` and `--verify-rollback` paths check the reverse-plan releases' manifests, candidate/rollback attestation roles, critical arrival sources/configuration, startup index regression and payment contracts. The separately packaged reverse candidate must match the current contract and the reverse rollback must match the independently verified staged historical frontend contract. Actual probes and three-process guard preflight still run during restoration.
3. Interrupted recovery recognizes the exact prior SHA **at the separately packaged restored-candidate root**, skips a redundant reverse cutover, resumes worker/frontend restoration and supports a read-only repeated recovery after the journal is cleared.
4. Final checks bind the observed API to the explicitly configured current/target/restored candidate SHA **and root**, workers to the explicitly configured release and frontend pointer to the configured commit. A wrong SHA retains the journal even if contracts happen to match.
5. `coordinated-rollback.rehearsal.test.mjs` invokes the real guarded `verifyPlannedRelease`/`cutover`/`validateTopology`, worker planner/`applyPlan`, and atomic frontend activation against an isolated PM2/process/filesystem model. It covers successful rollback, failed frontend activation, interruption after reverse cutover, repeated recovery, tampered reverse manifest and candidate-role attestation rejection. The release-root override exists only on the exported read-only verifier for the isolated fixture; the CLI remains pinned to `/home/illoc/releases`. This is **not** a production deployment or a full subprocess/PM2/Apache operational rehearsal; protected production plans, live process ownership and network readiness still require operator verification. No payment configuration was changed.

### 2.7 Seventh independent review (2026-12-18, `d9a86e84`) — verdict: CORRECTIONS REQUIRED

1. Worker planning and final topology verification now require the exact role executable and server cwd, an online PM2 ID and PID, and matching independently read `/proc/<pid>/cwd` and command line. Missing or divergent process evidence is never `up_to_date`. Regression tests reject unrelated same-directory scripts, wrong cwd and absent process evidence.
2. Recovery re-observes the live listener/HTTP API before reconciling a changed target PM2 ID; reverse probes are reattached only after independent `/proc`/PM2 executable, cwd, SHA and port checks. The guarded read-only preflight still precedes cutover. Interrupted read-only reverse validation may be reused only when its private plan is unchanged.
3. Version-2 journals bind the entire private configuration, canonical release roots, forward-plan bytes and all four release manifest bytes to a SHA-256 digest. Recovery refuses drift before any restoration action. Legacy unbound journals require operator inspection, not silent migration.
4. Regression evidence: `node --test scripts/release-safety/coordinated-rollback.test.mjs ops/driftdwells-production/sync-worker-releases.test.cjs scripts/release-safety/coordinated-rollback.rehearsal.test.mjs`. **Outstanding:** the requested isolated subprocess-level operational rehearsal of the actual coordinator and guarded CLIs has not been completed. The existing injected-model tests must not be represented as operational proof or B1 approval; the production CLIs require protected `/home/illoc/releases`, live PM2, process ownership and HTTP readiness. No production deployment or payment configuration changes.

### 2.8 Eighth independent review (`6622e042`) — accepted source corrections; operational rehearsal

The seventh-review source corrections were accepted. The reproducible isolated
subprocess harness is `scripts/release-safety/operational-rehearsal/README.md`.
It starts a real PM2 daemon, six inert worker processes and loopback API
processes in a disposable, network-isolated container, runs the unchanged
coordinator CLI and guarded API/worker-sync CLIs, and records the listener,
`/proc`, PM2, worker-release, frontend-pointer and journal identities.
Frontend artifact download and Apache/public HTTP checks are replaced by a
test-only ESM loader; actual atomic frontend activation/recovery still runs.
The fixture does not establish real MongoDB, payment, GitHub artifact, Apache
or production-host readiness.

The first live-PM2 run exposed truncated `/proc/<pid>/cmdline`, which cannot
carry the full role executable. The scoped correction reads full PM2 identity
fields from `/proc/<pid>/environ` and independently checks the PID/cwd.
The first cutover exposed stale HTTP keep-alive sockets across an API stop;
read-only guard/coordinator checks now request a fresh connection. The reverse
preflight exposed a missing `NODE_ENV=production` in the guard-created
production process; this has been set without relaxing the preflight. These
are rehearsal-demonstrated corrections, not changes to payment configuration.
The isolated operational scenarios passed with the real PM2 daemon, guarded
cutovers, worker-sync CLI and atomic frontend activation:

- Successful rollback: target API/worker/frontend SHA `bbbb…`, listener
  PID equals PM2 PID; no pending journal.
- Failed frontend smoke: expected activation failure, then guarded reverse
  cutover and worker/frontend restoration to prior SHA `aaaa…`; no pending
  journal.
- Interrupted reverse probe creation: an unjournaled real candidate probe
  was re-observed, guarded recovery restored prior API/workers/frontend,
  and repeated recovery returned `alreadyRestored`.
- Changed target API PM2 ID: restarted target was re-observed, guarded
  recovery restored the prior release, and repeated recovery returned
  `alreadyRestored`.

All four final observations include the unique listener PID, PM2 API ID/PID,
each worker's executable, PM2 ID/PID and independent `/proc` executable/cwd
identity, frontend pointer and absence of the coordinator journal. Fixture
SHAs are synthetic, not deployable artifacts. The independently reproducible
commands are in the harness README; final-SHA CI and independent B1
acceptance are separate gates. No merge, production deployment or payment
configuration changes occurred.

## 3. Test evidence

### 3.1 Apache/Playwright compiled-browser staging gate (8/8)
`node scripts/release-safety/ci-staging.mjs` → **8 passed**. `staging-evidence.json` is SHA/run bound, passes the production `assertStagingEvidence`, records `paymentContractVersion: checkout-payment-v2-recovery-2`, and contains no secrets/token/client-secret.

Steps: (1) search/quote/capabilities/voucher/seasonal snapshot; (2) server-authoritative token bootstrap → finalize-intent → signed paid webhook → actual `POST /api/bookings` finalize → replay + recovery-auth uniformity; (3) compiled-browser server-issued identity + recovery-token header on existing-session sync; (4) compiled-browser truthful recovery panel → `confirmed` without booking id; (5) pre-B1 legacy claim + legacy paid finalize; (6) compiled-browser finalization `POST /bookings` with matching recovery token; (7) compiled-browser redirect recovery finalization with matching recovery token; (8) checkout navigation stays on the isolated origin.

### 3.2 B1-specific server suites (all green)
Counts in this subsection are the second-audit snapshot; current counts for the changed suites are in §2.3 and §2.4.
- `checkoutQuoteAuthority.p1b1.test.cjs` — 13/13
- `checkoutSessionRoutes.test.cjs` — 13/13
- `checkoutRecoveryStatus.batch9.test.cjs` — 13/13
- `paymentContractRuntime.test.cjs` — 3/3
- `paymentContractMonitor.test.cjs` — 4/4; `paymentFlowMonitor.test.cjs` — 19/19
- `giftVoucherBatch7BookingRedemption.test.cjs` — 18/18; `giftVoucherBookingRedemptionLifecycle.test.cjs` — 21/21
- release-safety: `deploy-api-guarded.test.cjs` 59/59, `production-artifact.test.mjs` 52/52, `production-smoke.test.mjs` 9/9, `deploy-frontend-safe.test.mjs` 40/40, `verifyCheckoutPaymentPrepBuild.test.mjs` 6/6

### 3.3 Client suites (all green except classified baseline items)
`api.test.js` (3), `checkoutSessionV2Storage.test.js` (14), `checkoutRecoveryUx.batch9.test.jsx` (12), `checkoutCapabilityHandshake.test.js` (6), `ConfirmBooking.v2Render.test.jsx` (16) — 51/51. Final full client run: **4 failed files / 148 passed (152), 3 failed tests / 1,473 passed (1,476)**; baseline `28aaf006`: **4 failed files / 147 passed (151), 3 failed tests / 1,467 passed (1,470)**. The failing test identities are identical (the three pre-existing failures in §4.2 plus the `validate-media-assets.test.mjs` file-level error); the extra passed file/tests are B1's `api.test.js`. An earlier full run showed a fourth failed test in `OpsAppearanceProvider.test.jsx`; it passed solo 3× (7/7) and passed on the final full run, confirming a parallel-run flake, not a B1 defect.

### 3.4 Security test (throwaway, removed after run)
Cross-session isolation, unauthorized acquisition, and claim replay were independently exercised against the real service with `mongodb-memory-server`. Result: **AUDIT-PASS** (all three properties enforced).

### 3.5 `origin/master` B3.0 reconciliation and final regression evidence (2026-12-18)
- Merged `origin/master` `28aaf006` (B3.0 production closure + audit corrections) into `fix/p1-b1-authoritative-checkout` as merge commit `e37951cc`; B3.0 additive checkout/finalization/job/issue fields and guards are preserved and B1 retains contract `checkout-payment-v2-recovery-2`. B3.0 is deployed in production (`28aaf006` / `checkout-payment-v2-finalize-1`), Daniela's duplicate charge was terminally reconciled and refunded exactly €150, and the original booking/Payment/charge remain untouched (`05_P1_CHECKOUT_REMEDIATION_CONTROL.md` §0.3.1). B1 is not deployed.
- Server full-suite comparison with `client/dist` built on both sides (`server-full-final` vs `server-baseline-full-dist`): baseline `28aaf006` 5,185 tests / 4,799 pass / **386 fail** / 48 failing files; candidate `b3ba42b4` 5,199 tests / 4,814 pass / **385 fail** / 48 failing files. Failure identities: **0 new**, **1 resolved** (b8f4 test 41 rewritten to assert B1's intentional price-bearing mismatch rejection), **385 unchanged** (383 byte-identical causes; b8f3 `4+5+8` changes from `FINALIZE_INTENT_REQUIRED` to `CHECKOUT_SESSION_NOT_FOUND` because B1 rejects the fixture's client-minted id; serverImportPathAudit differs only in PID/path text). An earlier baseline run without `client/dist` reported 393 fails; the with-dist run is the authoritative E2E comparison.
- Real Stripe test-mode E2E re-run against `b3ba42b4` with the recovered 2026-12-16 procedure (`server/scripts/verifyRealStripeTestModeE2E.cjs`, runbook `docs/runbooks/real-stripe-test-mode-e2e.md`): **ok**, real test-mode PI `pi_3UnxL8ITK7w1tlgb2PCYn9B5` succeeded €150 (charge `ch_3UnxL8ITK7w1tlgb2ncJXL6r`), booking `6b24fae8c5329bc07a8f1d83` finalized 201 with snapshot/paid/charged all 15000, legacy quote spy false, replay idempotent, recovery 404/200-confirmed without identifier leak, and cleanup refund `re_3UnxL8ITK7w1tlgb2fRpJEnD` succeeded. The same script run from its repository copy produced PI `pi_3UnxMhITK7w1tlgb2SYcNsKF` / refund `re_3UnxMhITK7w1tlgb2ym0j97L` with the same invariants. Test mode only; no live charge or production change.
- Stale B1-affected tests fixed: `coldStartStrictPaymentPreparation.test.cjs` now seeds server-issued sessions and adds a rejection test for client-minted IDs — 12/12 pass; `checkoutResourceFinalization.b8f4.test.cjs` test 41 asserts the intentional B1 `FINALIZE_INTENT_INVALID` / `CONFIRM_BODY_MISMATCH` rejection and passes (test 2 confirmBody `ratePlan` aligned to snapshot; its remaining seed failure from the unpublished `flex` policy is pre-existing on baseline).
- E2E classification confirmed with baseline `client/dist` built: both baseline and branch have the **same 4 failures** in `corePaymentsNotificationsStabilityE2E.test.cjs` (3) + `paymentPrepProductionBuildE2E.test.cjs` (1) — compiled-browser Continue timeout and two voucher tests missing a seeded `CancellationPolicy` (`normal-stay-standard@v2`). Baseline's full run showed 6 additional failures only because `client/dist` was not built.
- `checkoutResourceLease.b8f3.test.cjs` tests 4+5+8 and other failures remain pre-existing fixture failures on both baseline and branch; error changes to `Checkout session not found` reflect B1's intentional server-issued checkout identity rule. `giftVoucherBookingRedemptionLifecycle.test.cjs` passed after rerunning a flaky deserialize failure 3× (21/21); `giftVoucherBatch9Hardening.test.cjs` passes on branch after 1 baseline flaky failure.
- Release gates at merge HEAD `e37951cc`: release-safety node tests 61/61, `run-gate.mjs` exit 0 (artifact ok; `deployOk: false` only from missing staging env), `run-browser-gate.mjs` exit 0 (18/18), `ci-staging.mjs` exit 0 (6/6, 24 checks true, contract `checkout-payment-v2-recovery-2`, no secrets), `verifyCheckoutPaymentPrepBuild.mjs` exit 0 (237 assets with matching strict env). Final committed-SHA rebuild/gate rerun evidence is recorded in the handoff.
- Historical rollback contract verification: `production-artifact.mjs` now verifies the pinned `9baa749f` build against exactly `checkout-payment-v2-finalize-1` while every other commit must still match `checkout-payment-v2-recovery-2`. Tests reject the current contract on the historical SHA, the historical contract on a current SHA, and an unknown contract (53/53 pass). The exception is keyed to the exact SHA and exact contract; it does not relax forward builds.
- Coordinated deployment/rollback: the handshake matrix (old/new API × old/new frontend) is locked by `checkoutCapabilityHandshake.test.js` (6/6): matched pairs are allowed; either single-sided skew is blocked with `payment_contract_version_mismatch` and no PaymentIntent. `deploy-api-guarded.cjs` reads the expected contract from the release being probed instead of hardcoding the current one, so the `--rollback` probe verifies the rollback release's own contract; 63/63 tests pass. `atomic-production.mjs rollback` threads an explicit rollback contract mode through artifact verification and smoke: the expected contract is established from the verified Release safety staging evidence for the rollback SHA (no null or artifact-derived acceptance), the rollback artifact must match it, and each release is smoked against its own contract during activation and restoration. Forward deploy still requires the current contract. production-artifact/smoke/atomic-production tests **69/69** at `e14c2b62` (**70/70** after the final review corrections); a failed rollback activation restores the current frontend pointer and passes the compatible-pair rollback smoke.
- Hardened real-Stripe verification (`server/scripts/verifyRealStripeTestModeE2E.cjs`): future stay dates are generated at run time (+60 days, RatePlan window ±30 days), the test charge is refunded in `finally` on assertion failure, and if confirmation succeeded before `chargeId` assignment the cleanup retrieves the known PaymentIntent and refunds its charge. The full refund is asserted (`refunded: true`, `amount_refunded: 15000`), evidence records `gitSha`/`gitDirty`, and recovery tokens/client secrets are redacted from errors. Verified: injected pre-`chargeId` failure refunded `re_3UnxuTITK7w1tlgb25MkbmHg` (15000, succeeded, charge fully refunded); injected secret-bearing error printed `SECRET_A=[redacted] SECRET_B=[redacted]`. Test mode only.

## 4. Release blockers (pre-existing baseline defects — NOT B1 regressions)

### 4.1 Server suites (fail on baseline `cb1b11e3` and current `origin/master` `28aaf006`; branch comparison in §3.5)

**Fixture defects** (stale/broken test setup, not application bugs):
| Suite | Root cause |
|---|---|
| `paymentPrepForensicReproduction.test.cjs` | Cabin created without a stable slug → seasonal resolution 500 (test expects 409) |
| `bookingCreateV2Finalize.test.cjs` | Cabin created without a slug → `buildQuote` returns NaN `totalPrice` |
| `checkoutResourceLease.b8f3.test.cjs` (tests 4+5+8 and other client-minted fixtures) | Fixtures predate B1 server-issued identity; fail at baseline too (`finalizeIntent is required…` baseline, `Checkout session not found` branch) |
| `checkoutResourceFinalization.b8f4.test.cjs` (remaining snapshot/voucher fixtures) | Published-policy fixture drift (`flex` unpublished) and date-rot; fail at baseline too |

**Application defects** (incomplete/separate workstreams, out of B1 scope):
| Suite | Owning batch/workstream |
|---|---|
| `checkoutResourceFinalization.b8f4.test.cjs` (main matrix) | B8F4 resource finalization (unreleased) |
| `checkoutResourceLease.b8f3.test.cjs` (main matrix) | B8F3 resource lease (unreleased) |
| `finalizeIntent.batch2.test.cjs` | finalize-intent batch2 |
| `paymentScheduleSp4.test.cjs` | split/deposit Sp4 |
| `splitPaymentSp7Lifecycle.test.cjs` | split/deposit Sp7 |
| `splitPaymentSp5Choice.test.cjs` | split/deposit Sp5 |
| `checkoutCanonicalPaymentIntent.service.test.cjs` | split-offer in gate-off mode |
| `promoVoucherPaymentIntentHotfix.test.cjs` | voucher/promo stale-PI hotfix |
| `voucherRedemptionFinalizeAlignment.test.cjs` | voucher finalize alignment |
| `winterVillageCommercialCatalog.test.cjs` | winter commercial catalog |
| `paidBookingFinalizationObservability.batch1.test.cjs` | B3.0 duplicate-event dedupe / unlinked classification (the Daniela loop) |
| Other full-suite failures (e.g. `cabinNightClaim.*`, `unitNightClaim.*`, `winterOperationsConfig`) | Pre-existing out-of-scope suites; largely date-rot on 2026-12-18 |

E2E baseline failures (`corePaymentsNotificationsStabilityE2E.test.cjs` 3, `paymentPrepProductionBuildE2E.test.cjs` 1) reproduce identically with baseline `client/dist`: compiled-browser Continue stays disabled (30s timeout) and voucher tests return `500 CANCELLATION_POLICY_NOT_FOUND` because those tests seed only `Cabin`, not `CancellationPolicy` (`normal-stay-standard@v2`).

### 4.2 Client suites (pre-existing, out of scope)
- `OpsRatePlans.test.jsx` (1) + `ratePlanFormUtils.test.js` (1) — source legitimately added `paymentTermCode`/`paymentTermVersion`; tests assert the old shape.
- `OpsProductVisualCoverage.test.js` (1) — OPS nav grew 23 → 28.
- `validate-media-assets.test.mjs` — a node:test file picked up by the vitest runner.
- `OpsAppearanceProvider.test.jsx` — parallel full-run-only failure; passes solo 7/7 (flaky, not B1).

## 5. Non-blocking security recommendations

1. **Legacy claim endpoint**: currently authorizes on `checkoutId` + exact canonical `paymentIntentId` only. Low practical risk (PI id is high-entropy, endpoint rate-limited, once-only, token bound per-session, and the token's blast radius is limited to opaque status + finalizing the guest's own already-paid PI). Recommend adding the guest email as a second factor.
2. **`stripe-mock-local.mjs`**: does not enforce Stripe's amount=integer / currency / metadata constraints (mitigated by unit tests asserting exact params). Recommend fail-closed validation.
3. **`GET /checkout-sessions/:checkoutId`** (pre-existing, B1 added the token requirement): returns internal fields (`stayFingerprint`, `replayFingerprint`, `finalizeIntentHash`) beyond §3.3 "minimum state". Recommend trimming the client-facing response.

## 6. Final Implementation Acceptance and Production Acceptance

### 6.1 Ninth Independent Review (2026-12-19, `14ce35ed79c4334df952fedc6eda1b74d5663b7c`) — Verdict: B1 IMPLEMENTATION ACCEPTED

The ninth independent review reports **B1 implementation ACCEPTED** at exact SHA `14ce35ed79c4334df952fedc6eda1b74d5663b7c`. Implementation is frozen.

**Operational rehearsal verification:**
- Docker image: `drift-b1-operational-rehearsal` (`sha256:8128c443d090cde8be2f2e78b76b67ec450b44da2b829de569c81c42b6290362`)
- Node 22, PM2 6.0.14, `ss` and Python
- All four scenarios pass at committed SHA `14ce35ed79c4334df952fedc6eda1b74d5663b7c`
- Final identities include listener PID, PM2 API ID/PID, six worker PM2 and `/proc` identities, frontend pointer, and cleared journal

**Production readiness assessment:**
- Live API: B3.0 SHA `28aaf00651d7d365d538f0ddcea303748d20ff27` (all 1,103 files hash correctly)
- Worker provenance: All 6 required workers online with correct release SHA
- Process identity: PM2 and `/proc` identities match across all processes
- Configuration: Env file secure, required keys present, prerequisites met
- Public access: All tested routes respond correctly

### 6.2 Production Acceptance (2026-12-19, master `290b38cf0b1570e19a5dbdb1cb0d9a52ba74d2bd`)

**Merge:** PR #101 merged to master at `290b38cf0b1570e19a5dbdb1cb0d9a52ba74d2bd` (parents: `28aaf00651d7d365d538f0ddcea303748d20ff27` + accepted `b86431b50cb78fda6bbc351444520cf290911e5a`). Master tree equals accepted head tree.

**Guarded coordinated deployment:**
- API cutover: ID 197 (B3.0 `28aaf006…`) → ID 212 (B1 `290b38cf…`). Forward plan `preflight_passed` and `verified`.
- Worker sync: All 10 authorized roles (finalize, arrival, confirmation, paid-checkout-reconciler, hold-expiry, split-payment-collection, build-enquiry, cabin-priority, corporate-gift, ops-push) repointed to B1 release. Arrival-coverage monitor excluded and preserved. 0 issues.
- Frontend activation: Atomic switch, artifact run `50511849583` verified prior B3.0 frontend via Release Safety evidence. Activation journal clear.

**Live production evidence (PM2 ID 212, port 5000):**

| Evidence | Value |
|---|---|
| API release SHA | `290b38cf0b1570e19a5dbdb1cb0d9a52ba74d2bd` |
| API payment contract | `checkout-payment-v2-recovery-2` |
| Frontend pointer | `/home/illoc/releases/frontend/releases/290b38cf0b1570e19a5dbdb1cb0d9a52ba74d2bd` |
| Frontend files | 768/768 clean |
| Approved PDF (EN) | `6b0f00cf…` (match) |
| Approved PDF (BG) | `9ae23a3e…` (match) |
| Public routes | All 200 (/, search, checkout, wishlists, legal v3 PDF) |
| Workers in B1 release | 10/10 online |
| API process count | 1 (probes cleaned) |
| Pending activation journal | None |
| Old B3.0 frontend | Preserved (`28aaf006…` release directory) |
| Old `1439be05…` frontend | Preserved (draft-inventory release) |
| Checkout V2 | `true` |
| Payments | Enabled |

**B3.0 restoration candidate:**
- API: `/home/illoc/releases/api-28aaf006-b1-restore`, SHA `28aaf006…`, contract `checkout-payment-v2-finalize-1` — separately verified by `--verify-candidate`. `cb1b11e3` excluded.
- Frontend: `28aaf00651d7d365d538f0ddcea303748d20ff27`, artifact run `50498698855`, both approved PDF fingerprints verified.

**Note on the verifier correction (SHA `b86431b5`):**
- `deployAtomicProduction` now verifies the prior frontend via `contractFromVerifiedEvidence: true`, reading the contract from Release Safety evidence. Without this correction, rolling back from B1 to a B3.0 frontend would have failed because the default contract version is `recovery-2`.
- Legacy B3.0 staging evidence, which predates `checks.contractVersion`, can establish `finalize-1` only for exact SHA `28aaf00651d7d365d538f0ddcea303748d20ff27` after provenance validation and all four legacy checks pass. The compiled bundle must still match.

### 6.3 B1 Closed

PR #101 merged. Payments enabled on `checkout-payment-v2-recovery-2`. All deployment, rollback, restoration and operational rehearsal evidence is at `/tmp/opencode/b1-release-prep/`. B2 preparation begins from current master.
