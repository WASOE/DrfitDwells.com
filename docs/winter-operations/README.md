# Winter Operations (Batch 1B) — Architecture & State Semantics

Property-independent winter operations for **both** destinations:

- **The Cabin, Bachevo** (`destinationKey: cabin`)
- **The Valley**, all accommodation types (`destinationKey: valley`)

A single shared architecture is reused; there is no second system and no
destination-specific business logic where configuration is sufficient.

## What winter configuration is — and is not

`WinterOperationsConfig` is **seasonal policy configuration only**. It controls
which winter disclosure, conditions and cancellation policy apply to **new
quotes** for a destination during a seasonal window.

It is **not** hosting availability and **not** an operational suspension.
Activating, retiring or failing to activate a winter configuration never pauses,
blocks or suspends hosting.

## State semantics

`WinterOperationsConfig.status`:

- `draft` — not applied to quotes. Activation candidate.
- `active` — applied to new quotes whose stay overlaps the seasonal window and
  whose accommodation scope matches. **At most one active config per
  destination** (enforced by a partial unique index).
- `retired` — no longer applied to new quotes. Never suspends hosting. Existing
  checkout sessions and bookings keep their frozen terms.

Retiring a destination's winter configuration affects **only** future quote
terms for that destination. It does not touch The Valley or The Cabin's
availability, and it does not affect the other destination.

## Hosting availability integration contract

Operational availability — including deliberately suspending either destination
— is owned exclusively by the **canonical availability system**, which is
out of scope for this batch (execution lands in a later batch). A future
suspension operation must target the existing canonical sources:

- entity flags: `Cabin.isActive`, `CabinType.isActive`, `Unit.isActive`
- `AvailabilityBlock` (`manual_block`, `maintenance`, `external_hold`,
  `reservation`, `checkout_hold`) with exclusive-end semantics
- legacy `Cabin.blockedDates`, `Unit.blockedDates`
- guest-facing availability resolution in `services/publicAvailabilityService.js`

Do **not** create a parallel availability store and do **not** derive
availability from winter configuration. `winterConfigService.CANONICAL_HOSTING_AVAILABILITY`
records this contract for the later suspension batch.

## Canonical cancellation-policy document resolution

`services/cancellationPolicyDocumentResolver.js` is the single source of truth
mapping a policy identity (`code@version`) to its immutable published document
URL. Every consumer — quote generation, checkout presentation, legal
acceptance, finalization, payment recovery and historical policy resolution —
resolves URLs through it. Published URLs never change for a given version.

| Version | Document URL |
| --- | --- |
| `normal-stay-standard@1` | `/legal/cancellation-policy-2026-04-19-v1.pdf` |
| `normal-stay-standard@2` | `/legal/cancellation-policy-2026-10-12-v2.pdf` |
| `normal-stay-standard@3` | `/legal/cancellation-policy-2026-12-01-v3.pdf` |

`normal-stay-standard@3` is the winter policy (shared winter terms + a distinct
weather-postponement rule that is **not** organizer service-failure semantics).
Its content and EN/BG documents were approved on 8 December 2026. Database
records are still created as drafts and require explicit approval metadata plus
the guarded production activation procedure.

## Configuration activation integrity

Activation (`services/winter/winterConfigActivationService.js`) verifies before
promoting a draft:

- valid Europe/Sofia calendar dates and `startsOn < endsOn`
- valid destination and accommodation scope (`propertyKind` matches, non-empty,
  no duplicates, optional live accommodation existence check)
- complete approved disclosure and conditions (EN/BG)
- referenced cancellation policy exists, **is active**, **has approved legal
  review**, has **complete approval metadata**, carries winter terms + weather
  rule, and has a **valid immutable published document identity**
- complete legal approval metadata on the configuration itself
- required indexes exist (unique `(destinationKey, version)` and the unique
  active-per-destination index)

The swap runs inside a **MongoDB transaction** (`utils/mongoTransactions.js`
`canUseMongoTransactions`): the previous active configuration is retired and the
target activated atomically, so readers never observe zero active
configurations (no interval where new bookings silently lose winter protection).
Process interruption aborts the uncommitted transaction, leaving the previous
active configuration in place; concurrent activation is serialized by the
transaction and the partial unique index. The post-state is **verified** before
success is reported (never reported without verification). If the deployment
cannot offer transactions, activation **refuses** (`ACTIVATION_REQUIRES_TRANSACTION`)
rather than perform a non-atomic swap.

When a destination has multiple active configurations the invariant is broken:
`loadActiveWinterConfig` raises a typed `WinterConfigIntegrityError`, which
`resolveWinterContext` propagates. `buildPublicBookingQuote` converts it into a
fail-closed `503 WINTER_CONFIG_INTEGRITY`, so new quote and checkout creation is
prevented instead of silently quoting non-winter terms. Draft creation refuses to
overwrite conflicting existing content.

## Runtime legal integrity

The same legal invariants are enforced at runtime (not only activation):

- an applicable active configuration must have approved legal review and
  complete approval metadata (`resolveWinterContext` → `assertActiveWinterConfigIntegrity`)
- the referenced winter policy must be active, legally approved, have complete
  approval metadata and a valid immutable document identity
  (`evidenceFromPolicy` → `assertWinterPolicyIntegrity`)

Any failure is a typed `WinterConfigIntegrityError`/document-resolution error
that fails the quote closed.

## Fixed-package winter acceptance

Fixed packages keep their **commercial** cancellation policy. Winter evidence is
attached alongside (`policyApplied: false`) and records **both** contractual
documents (commercial policy code/version/URL and the winter document URL).
Weather-postponement can be evaluated from winter evidence alone
(`evaluateWeatherPostponementClaim({ winterEvidence })`) without replacing the
commercial policy. The client presents the applicable winter disclosure and the
immutable winter document before payment under the existing single consent
checkbox — no additional checkbox.

## Evidence flow

Quote → checkout `quoteSnapshot` (contractual fields frozen; included in the
snapshot hash) → finalize intent (canonical identity/URL validation) →
finalization → `Booking.resourceFinalizationSnapshot.winterEvidence`.

Contractual evidence (`cancellationPolicySnapshot`, `winterEvidence`) is frozen
at checkout creation and is **not** added, removed or replaced by later quote
refreshes (payment preparation). Both the **presence and absence** of winter
evidence are preserved:

- winter activated after a non-winter checkout → absence preserved (never
  silently injected)
- winter retired after a winter checkout → presence preserved
- winter configuration replaced during checkout → original evidence preserved
- payment recovery with the winter flag disabled → presence preserved
- legacy sessions without contractual winter fields → absence preserved

Existing checkout sessions and bookings keep their original terms regardless of
later configuration or feature-flag changes between checkout and finalization.

## Safety defaults

- `WINTER_OPERATIONS_ENABLED` defaults **off**.
- Configs and policy v3 are created as **drafts** by scripts (dry-run by
  default; `--apply` required; activation requires the recorded 8 December 2026
  approval metadata and `legalReviewStatus: approved`).
- No production mutation, deployment or policy activation occurs in this batch.
- Production activation prerequisites (transactions, final EN/BG documents,
  explicit legal approval, verified document accessibility) are recorded in
  [PRODUCTION_ACTIVATION_PREREQUISITES.md](./PRODUCTION_ACTIVATION_PREREQUISITES.md).

## Legal documents for content review

- `/legal/cancellation-policy-2026-12-01-v3.pdf` (EN)
- `/legal/cancellation-policy-2026-12-01-v3.bg.pdf` (BG)
