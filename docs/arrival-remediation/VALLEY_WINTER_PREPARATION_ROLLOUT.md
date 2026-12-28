# Valley winter preparation: read-only rollout gate

The recurring December 1 to April 1 (exclusive) preparation window is deliberately broad. It is not the legal winter-policy window, an entitlement, a plumbing-status record, or a claim that the shutdown lasts four months. The usual actual shutdown is two to three coldest months and changes with conditions.

The owner confirmed shutdown as of December 28, 2026; no restoration date is confirmed. The dated update in `shared/valley/winterPreparation.json` must be reviewed or replaced when the team confirms a change. It is not shown to future winter seasons as an undated current status. Keep the shared English and Bulgarian facts aligned; bump the content version for substantive updates.

## Deploy and send the owner-requested notice

1. Verify the live release, worker release parity, existing T-3 arrival V2 flags and 17:00 Europe/Sofia schedule. Verify that guide URLs resolve and the rendered English/Bulgarian notice is printable. Do not replace the locked PDF files; their links are accompanied by the HTML winter preparation section.
2. Run the existing arrival coverage diagnostics in read-only mode to select **all upcoming affected Valley reservations**, regardless of whether a previous generic message was accepted, an initial job is pending, or the normal catch-up cutoff has passed. Use actual Sofia stay overlap and confirmed/current reservation status. Exclude cancelled stays, Cabin stays, and group children; represent a whole-Valley reservation once by its group parent. Minimize guest data in the resulting list.
3. After the reviewed release is live, use the existing controlled individual arrival resend operation with a unique, stable operation ID per reservation and advisory version. For a whole-Valley group parent, send one owner-controlled notice to the parent guest through the normal guest communication channel, recording the same entity/advisory identity and outcome; do not simulate an itinerary revision or send per child. Leave initial scheduled sends and dispatch keys alone. Record each provider outcome and review exceptions separately; provider acceptance does not establish receipt. Do not retry ambiguous outcomes automatically.
4. The message asks guests to reply with either a confirmation that they understand and want to keep the booking, or a request to move it to another date. Handle replies through the normal guest communication workflow. No new acknowledgement API, automatic date changes, or refund entitlement is introduced.

This PR contains no live sends or database mutations. The actual resend takes place only after the release is approved and deployed, with the owner-approved affected-reservation list.

## Acceptance checks

Run the existing PR1/PR2/arrival durable scheduling/access suites for nominal T-3 timing, late catch-up, reschedule/cancel, group-parent coverage, old accepted dispatch suppression, and duplicate protection. The new PR1 cases verify operational copy, current version, season boundaries and individual/group outbox dedupe. Run the new guide test and existing client build/guide checks. Review the rendered content in both languages and verify current operational state before approving release.
