# Access email rollout and legacy retirement

Date: 10 December 2026
Status: implemented on a branch, **not deployed**. Requires owner approval.

## What the feature adds

- A second, independent arrival communication at **T-24h 09:00 Europe/Sofia**.
- Rule keys: `arrival_access_day_before_cabin`, `arrival_access_day_before_valley`.
- Content: resolved lock code, WiFi block, check-in window, meeting point,
  route/parking, transfer offer and full guide.
- The existing T-3 arrival email is untouched and remains the first message.

## Safety properties

| Requirement | Implementation |
|---|---|
| Credential accuracy | Credentials resolved at compose/send time via `stayAccessCredentialResolver`; never cached on the job. Missing/unknown credentials fail closed and open `comms_arrival_access_requires_review`. |
| Unit change | Access state key includes cabin/cabinType/unit; a unit change cancels the old job and schedules a correction. Adapter re-checks unit before send. |
| Cancellation | Scheduler cancels both T-3 and access jobs on cancellation; adapter refuses a cancelled booking. |
| Rescheduling | Date change produces a new access state key; if an access email was already accepted, a single correction job is scheduled with a new access revision. |
| Recipient validation | Same email validation as V2: missing/invalid guest email means no schedule; cancelled/suppressed/test bookings excluded. |
| Duplicate send | Unique `(bookingId, ruleKey, scheduledFor)` job and unique dispatch identities `arrival_v2:email:<id>:access:initial` / `...:access:correction:rev:N`. |
| T-3 preservation | Separate rule keys, state fields and idempotency keys; access never suppresses T-3. |
| Durable recovery | Access jobs are created through the same handoff/sweep and coverage repair path as T-3. |

## Feature gate

`ARRIVAL_ACCESS_EMAIL_V2=1` is required **on both** the API (scheduling) and the
arrival worker (dispatch), together with the existing `ARRIVAL_EMAIL_V2=1` and
`ARRIVAL_AUTOMATION_V2=1`. The ecosystem sets it to `1` for the production
arrival worker; the API's protected `.env` must be updated at deployment.

With the flag off, no access jobs are created and the T-3 system behaves
exactly as today.

## Rollout verification (after approval)

1. Deploy the synchronized API + worker release with the access flag on.
2. Create/verify one test booking that is inside the T-24h window and has a
   resolvable unit.
3. Confirm exactly two jobs (T-3 and access) and one accepted access dispatch.
4. Confirm the email contains the exact resolved lock code and WiFi, and the
   booking's `arrivalAccess` state matches.
5. Confirm cancellation of the test booking cancels the access job and sends
   nothing.
6. Monitor `accessGapCount` in the coverage report; it must be 0 for upcoming
   bookings.
7. Group buyouts remain one parent T-3 email; group access is Ops-manual in this
   iteration.

## Legacy retirement preconditions

Do **not** retire the 23 legacy access jobs until:

- the access feature is enabled and verified;
- every future legacy-access booking has an access job or accepted access
  dispatch;
- the coverage monitor reports `accessGapCount = 0`;
- the owner approves retirement.

Retirement sequence (separate approval):

1. Run `node server/scripts/retireLegacyArrivalJobs.cjs` dry-run and preserve
   the report.
2. Retire only past/cancelled legacy rows first; never replay historical email.
3. Verify no V2 access/T-3 row changed and no `MessageDispatch` was created.
4. For future legacy rows, retire only after access coverage is proven and the
   owner approves.

## Deployment decision

Deployment is intentionally requested separately. No production flag, job,
booking, or release was changed by this implementation.
