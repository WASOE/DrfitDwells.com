# Winter Operations — Production Activation Prerequisites

Winter operations remain inactive until every prerequisite below is satisfied.
The policy content and destination disclosures received business approval on
8 December 2026; production activation remains a separate guarded operation.

Winter is disabled by default (`WINTER_OPERATIONS_ENABLED` unset/`0`). The winter
configuration (`WinterOperationsConfig`) and cancellation policy
`normal-stay-standard@3` exist only as **draft** documents. Retiring/activating a
winter configuration affects seasonal policy only — it never suspends hosting.

## Required before activation

1. **MongoDB transaction compatibility**
   - Activation performs an atomic retire+activate swap inside a MongoDB
     transaction (`activateWinterConfig` → `canUseMongoTransactions`).
   - The target deployment **must be a replica set / support transactions**.
     Against a standalone deployment activation refuses with
     `ACTIVATION_REQUIRES_TRANSACTION` (fail-closed; no non-atomic gap).
   - Verify `canUseMongoTransactions()` returns `true` in the target environment.

2. **Final EN/BG policy documents without draft notices**
   - Publish the approved documents at
     `/legal/cancellation-policy-2026-12-01-v3.pdf` and
     `/legal/cancellation-policy-2026-12-01-v3.bg.pdf`. They must not contain
     "Draft pending legal approval" (EN) or "Чернова, очакваща правно
     одобрение" (BG).
   - The published document URL for version 3 must not change
     (`services/cancellationPolicyDocumentResolver.js`).

3. **Explicit legal approval**
   - The approved scope and exact authorization are recorded in
     `BUSINESS_APPROVAL_2026-12-08.md`.
   - Set the winter policy `normal-stay-standard@3` to `legalReviewStatus:
     "approved"` with complete `legalApprovalMetadata` (`reviewedAt`,
     `reviewedBy`).
   - Set each `WinterOperationsConfig` draft to `legalReviewStatus: "approved"`
     with complete `legalApprovalMetadata`.
   - Activation and runtime both reject non-approved configuration/policy
     (`WINTER_CONFIG_LEGAL_NOT_APPROVED`, `WINTER_POLICY_LEGAL_NOT_APPROVED`).

4. **Verified policy document accessibility**
   - Confirm both PDFs are served publicly (HTTP 200) at their registry URLs.
   - Confirm `resolveCancellationPolicyDocument('normal-stay-standard', 3)`
     resolves and the served bytes match the approved documents.

5. **Verified Apache vhost logging configuration**
   - The `.htaccess` carries `SetEnvIf dontlog` rules for every sensitive
     token route. The production vhost `CustomLog` line **MUST** include
     `env=!dontlog` so these requests are suppressed from access logs:
     `CustomLog /var/log/httpd/... combined env=!dontlog`.
   - Verify with `grep -rE 'CustomLog.*env=!dontlog'` on the live vhost
     configuration. Without this, the `.htaccess` `dontlog` setter has no effect.

## Activation procedure (only after the above)

1. `node server/scripts/configureWinterCancellationPolicy.cjs --apply`
   (creates the v3 draft if absent; refuses conflicting content).
2. `node server/scripts/configureWinterOperationsConfig.cjs --apply`
   (creates per-destination drafts; refuses conflicting content).
3. Apply legal approval metadata to the policy and each draft configuration.
4. `node server/scripts/configureWinterOperationsConfig.cjs --apply --activate <cabin|valley> <version>`
   per destination (validates, then atomically swaps inside a transaction).
5. Enable `WINTER_OPERATIONS_ENABLED=1` only once both destinations verify.

## Invariants to preserve
- Do not merge/deploy activation as part of a code release; activation is an
  explicit, separate operational step.
- Never activate against a non-transactional database.
- Never activate before documents are final and legally approved.
