# Valley winter preparation (Release A)

## What changes

- **T-3 arrival email, Valley only.** Stays with at least one Sofia night from 1 December to 31 March
  get the owner-approved winter text directly before *Route* and *Parking*, with the subject
  "Your winter stay at The Valley: how to prepare". Bulgarian when `legalAcceptance.locale` starts
  with `bg`, otherwise English; one language per email. Whole-Valley group parents have no locale
  and get English. Winter facility lines promise no toilets or hot showers in the Stone House.
  Corrections after a date change use the same composer.
- **Unchanged:** booking confirmations, the T-24h access email, Cabin emails, Valley stays outside the
  window, all sales pages, `/guides/the-valley`, chatbot and checkout.
- **Guide for booked guests:** `/guides/valley-winter` and `/bg/guides/valley-winter`. Noindex, not in
  the SEO registry, sitemap or prerender list, not linked from any public page. Linked from the email,
  the stay guides (`/guides/the-valley/:staySlug`) and `/my-trip/:id/valley-guide`.
- Copy lives in `shared/valley/winterPreparation.json`. Bump `version` for substantive changes; it
  is recorded on each dispatch as `details.winterPreparationVersion`.

## Release bases

- **Frontend:** this PR on top of current `master` (which already contains the live `/land`).
- **API and all workers:** live API `0be936f` plus only this PR's `server/` and `shared/` changes
  (branch `release/valley-winter-api-0be936f`). PR #112 is not included.

## Deploy order (each step needs owner approval)

1. Frontend (needs this PR merged; the artifact workflow only builds the current `master` SHA):
   dispatch *Production frontend artifact* with that SHA, then on the host
   `scripts/release-safety/stage-production.mjs <run-id> <sha> <releases> <state>` and
   `scripts/release-safety/activate-production.mjs` (atomic pointer switch, rollback smoke).
   `deploy-frontend-safe.mjs` refuses the production webroot. Verify `/guides/valley-winter`,
   `/bg/guides/valley-winter` and `/land` return 200 and `/guides/the-valley` is unchanged.
2. API: `package-api-release.cjs` → `deploy-api-guarded.cjs` candidate and rollback probes → preflight
   → `--cutover`. Keep `0be936f` as rollback.
3. Workers: `sync-worker-releases.cjs --sha <api-sha>` (dry run), then `--apply --confirm-worker-sync`.
   This moves the arrival worker off `api-cb1b11e3-arrival`. Then `verify-worker-provenance.cjs`
   must exit 0. `deploy-api-guarded.cjs` needs no change: it accepts the arrival worker by PM2 name
   or `runArrivalAutomationWorker` basename, exact worker flags and fresh runtime health, regardless
   of release directory.

No resend is part of this release. Initial dispatch keys are booking-scoped, so a booking whose T-3
email was already accepted by the old release is never sent again automatically. Any manual
resend to already-emailed guests needs a separate owner-approved list and the existing individual
resend operation with a stable operation ID.

## Rollback

Frontend: `atomic-production.mjs rollback` to the previous verified artifact. API: `deploy-api-guarded.cjs --rollback`.
Workers: `sync-worker-releases.cjs --sha 0be936f2d0cc92263593a4a4a128fed58e3787e7` once the API is back
on it (the old arrival worker directory `api-cb1b11e3-arrival` stays on disk). Never run two arrival
workers at once.
