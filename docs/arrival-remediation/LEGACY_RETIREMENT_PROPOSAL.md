# Legacy day-before access retirement proposal

Date: 9 December 2026
Status: proposal only. No row has been retired by this work.

## Scope

Rule keys:

- `check_in_access_day_before_cabin`
- `check_in_access_day_before_valley`

These are legacy V1 GMA rules. They are still enabled in
`messageautomationrules`, but the shared GMA scheduler/dispatcher is off and the
dedicated arrival worker intentionally claims only V2 T-3 rows with
`payloadSnapshot.arrivalAutomationV2: true`. The access rows therefore have no
owner.

`server/scripts/retireLegacyArrivalJobs.cjs` has been extended to scan these
keys as well as the two V2 T-3 keys. It is dry-run by default; `--apply` also
requires `--confirm-retire-legacy`. Apply only cancels non-V2 scheduled/claimed
rows. It never sends email and never creates replacement rows.

## 19 overdue rows

Definition: `status=scheduled`, `scheduledFor <= now`, no V2 marker.

| Booking | Job | Property | Booking status | Due | Alternative arrival evidence |
|---|---|---|---|---|---|
| `6a6dd5b7…` | `6a6dd5b8…` | Valley | confirmed | 2026-10-01 | none |
| `6ab10993…` | `6ab10993…` | Valley | confirmed | 2026-10-01 | none |
| `6abf66e3…` | `6abf66e4…` | Valley | confirmed | 2026-10-08 | none |
| `6aa68f26…` | `6aa68f27…` | Valley | confirmed | 2026-10-09 | none |
| `6a9d2aa2…` | `6a9d2aa2…` | Valley | confirmed | 2026-10-14 | none |
| `6ab2b8bf…` | `6ab2b8c0…` | Valley | confirmed | 2026-10-14 | none |
| `6ab97bb3…` | `6ab97bb4…` | Cabin | **cancelled** | 2026-10-15 | cancellation email |
| `6abed2f9…` | `6abed2f9…` | Cabin | **cancelled** | 2026-10-17 | internal ArrivalSent event |
| `6a59f789…` | `6a59f789…` | Cabin | confirmed | 2026-10-22 | none |
| `6abfe2de…` | `6abfe2de…` | Valley | confirmed | 2026-10-22 | none |
| `6abdb6c3…` | `6abdb6c4…` | Cabin | **cancelled** | 2026-10-24 | none |
| `6a8de93d…` | `6a8de93d…` | Cabin | confirmed | 2026-10-29 | none |
| `6ac8d4ae…` | `6ac8d4ae…` | Valley | confirmed | 2026-11-04 | accepted V2 T-3 |
| `6aa90522…` | `6aa90523…` | Valley | confirmed | 2026-11-06 | accepted V2 T-3 |
| `6ad09343…` | `6ad09344…` | Valley | confirmed | 2026-11-12 | accepted V2 T-3 |
| `6a23ed43…` | `6a45345d…` | Valley | confirmed | 2026-11-14 | accepted V2 T-3 |
| `6ac542a1…` | `6ac542a1…` | Valley | confirmed | 2026-11-19 | accepted V2 T-3 |
| `6ace1873…` | `6ace1874…` | Valley | confirmed | 2026-11-29 | accepted V2 T-3 |
| `6a99912d…` | `6a99912d…` | Valley | confirmed | 2026-12-03 | accepted V2 T-3 |

Classification under the proposal script:

- 3 cancelled → `obsolete_cancelled` → retire.
- 16 past check-ins → `obsolete_checkin_passed` → retire.
- 7 of the 16 received a separate generic V2 T-3 arrival email; the access
  template itself was not sent. The proposal does not send it late.

## Future legacy access rows

| Booking | Job | Property | Due | Classification | Proposal |
|---|---|---|---|---|---|
| `6ad4c0af…` | `6ad4c0af…` | Valley | 2026-12-17 | `obsolete_cancelled` (booking/ job cancelled) | retire |
| `6ad33a89…` | `6ad33a89…` | Cabin | 2026-12-17 | `future_legacy_gma_row` | business decision |
| `6ae19cac…` | `6ae19cac…` | Valley | 2027-01-07 | `future_legacy_gma_row` | business decision |
| `6ae36442…` | `6ae36442…` | Valley | 2026-12-27 | `future_legacy_gma_row` | business decision |

The V2 T-3 schedules already cover these stays. The decision is whether the
business still wants a separate day-before access email. If yes, it needs a V2
access scheduler/template; if no, retire these rows and the two access rules.

## Recommended sequence

1. Run the dry-run and preserve the JSON report:
   ```bash
   node server/scripts/retireLegacyArrivalJobs.cjs > legacy-retirement-dry-run.json
   ```
2. Confirm the 19 past/cancelled rows and the future classification.
3. Obtain the business decision for the three future access rows.
4. Apply only the approved subset:
   ```bash
   # past/cancelled only (safe default; future access rows are retained)
   node server/scripts/retireLegacyArrivalJobs.cjs --apply --confirm-retire-legacy

   # only after the business decision to retire future access as well
   node server/scripts/retireLegacyArrivalJobs.cjs --apply --confirm-retire-legacy --include-future-access
   ```
5. Verify no V2 T-3 row changed and no `MessageDispatch` row was created.
6. If a V2 access workflow is approved later, implement it as a separate,
   monitored scheduler rule; do not re-enable the shared GMA worker.

## Guardrails

- Never send a late access email for a past stay.
- Never cancel V2 T-3 rows in this process.
- Never send email from the retirement script.
- `--apply` without `--include-future-access` retains future access rows; it
  only cancels past/cancelled legacy rows.
- Keep the historical rows (status change only), so the audit trail remains.
- If the future decision is "retire", include them in the same approved apply;
  otherwise leave them scheduled but out of coverage monitoring.
