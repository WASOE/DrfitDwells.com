# Valley winter booking choices (Release B)

## What it does

The 3-day winter email for Valley stays (1 December to 31 March) carries one
button, "Confirm or change my booking" / "Потвърдете или променете
резервацията". It opens the guest's own page on the existing secure
`/reservation-credit-request/<token>` route (EN or `/bg/`). The link is valid
until check-in and only for that booking (token hashed at rest; access-log
redaction already covers the path). If the link cannot be created, the email
keeps the WhatsApp line.

The guest chooses:

1. **Keep my booking**: the guest ticks the exact statement; date and time,
   statement, locale and text version are saved on the booking
   (`winterAcknowledgement`). Shown in OPS (Guest requests page and
   reservation detail).
2. **Change my dates**: only available start dates for the same accommodation
   and the same number of nights (hard conflicts and external holds excluded).
   No extra charge, no refund. One open request per booking (shared slot with
   credit). OPS sees old dates, new dates and the current price of the new
   dates (information only). Accept re-checks the dates, then uses
   `editReservationDates`, which re-claims nights atomically and reschedules
   the arrival emails. Taken dates change nothing and Jose is told. The guest
   gets one email on accept or deny.
   Bookings with open installments, whole-Valley bookings, channel bookings and
   unallocated bookings see Keep + WhatsApp instead.
3. **Convert to stay credit**: the existing request and approval flow, shown
   only when the booking is eligible. Requests made through this page for a
   Valley winter stay have no EUR 100 minimum (any positive credit); the
   minimum is passed explicitly through the approval check, the settlement
   engine and the deferred voucher issuer. Every other credit keeps EUR 100.

Each new request sends Jose one OPS alert linking to it
(`/ops/credit-requests?requestId=...`).

Also fixed (no flag): winter Valley booking confirmations no longer promise hot
showers; they use the same winter facility lines as the arrival email.

## Flags

| Flag | Default | Needed for |
|---|---|---|
| `VALLEY_WINTER_CHOICES_ENABLED` | off | email button, guest choices, OPS date changes, kept list |
| `RESERVATION_CREDIT_REQUESTS_ENABLED` | (live: on) | credit choice on the page |
| `RESERVATION_CREDIT_APPROVAL_ENABLED` | off | OPS approval of credit requests |

Keep and change dates work with only `VALLEY_WINTER_CHOICES_ENABLED`.
Set the flag on the API **and** the arrival worker (the worker composes the email).

## Release bases

- Frontend: this PR on top of `master`.
- API and workers: live `f088d9e` plus only this PR's `server/` and `shared/`
  changes (branch `release/valley-winter-choices-api-f088d9e`). PR #112 is not
  included.

## Deploy order (each step needs owner approval)

1. Frontend artifact from merged `master`, `atomic-production.mjs deploy`.
   The page renders nothing new until the API returns a winter section.
2. API with the flag OFF: guarded candidate, rollback probe, preflight, cutover.
3. Workers: `sync-worker-releases.cjs` dry run, apply, `verify-worker-provenance.cjs`.
4. Turn the flag on (API + arrival worker environment, one restart each through
   the guarded tools), then test with one owner-controlled booking.

No database migration: new fields are optional; existing credit requests have no
`requestType` and are treated as `credit`.

## Rollback

Turn `VALLEY_WINTER_CHOICES_ENABLED` off: emails return to the WhatsApp line,
the winter choices disappear from links already sent (they show the existing
credit page, or 404 without the credit flag) and OPS date changes return 404.
Recorded choices stay in the database. Code rollback: API to `f088d9e` with the
guarded tool, workers with `sync-worker-releases.cjs`, frontend with
`atomic-production.mjs rollback`.
