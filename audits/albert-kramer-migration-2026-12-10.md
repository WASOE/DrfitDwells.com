# Albert Kramer domain migration

Status as of 10 December 2026: preflight only. DirectAdmin domain, HTTPS and local mailbox provisioning are complete. Production cutover and public mail activation are outstanding.

## Follow-up verification

### WASOE delegation preparation

- The parent still delegates to The DNS Company and publishes DS key tag 34249, algorithm 13, digest type 2, TTL 3600. The WASOE primary zone is unsigned.
- Validated and loaded WASOE primary zone serial 2026121002 with WASOE NS/SOA, MX, SPF, DKIM and monitoring DMARC. Original primary zone saved as `albertkramer.nl.before-wasoe.zone`. BIND sent NOTIFY. The secondary serves the old domain but still refuses the new domain. Its SSH host key is not enrolled on the primary. Check the existing secondary zone enrollment and transfer configuration.
- Delegated AXFR was rejected. Obtain an authoritative zone export, reconcile all custom and Google verification records, and verify both WASOE servers match. Then remove the current DS or disable registrar DNSSEC and wait for validating resolvers to see DS absence before changing nameservers to `ns1.wasoe.nl` and `ns2.wasoe.nl`. Re-enable DNSSEC only after both servers serve a signed zone and the new DS is verified.
- Raised only Kramer's forwarder limit from 0 to 1. Exim routing test confirmed delivery to both the original and new mailbox. No changes were made to historical mail. External SMTP testing is pending.
- Restored the SQL into private database `kramer_restore_test_20261210` and confirmed eight published pages and the original home/site URLs. Extracted web files into `restore-test.Kli1H1` inside the private backup directory. Unexpected future-dated PHP files in the plugin, MU-plugin and hidden content paths warrant provenance verification before executing or publishing this snapshot. No new WordPress copy has been made public. Production redirects remain off.

- Both the WordPress SQL dump and replacement hosting/mail archive passed SHA-256 verification. The replacement archive also passed a full tar listing and the dump contains table definitions. An isolated restore has not been rehearsed.
- Provisioned `albertkramer.nl` under the existing `kramer` DirectAdmin account. Both new HTTPS hostnames returned 200 with certificate verification enabled. Those checks reached the newly provisioned vhost, so they do not establish WordPress parity.
- All eight source sitemap pages returned 200. The old www hostname returned 301 with valid TLS. No migration redirects are active.
- WordPress dry run reported 171 replacements, including a user email field, and warned about serialized WPCode data. Use a staged database and table/column-specific changes before applying any replacement.
- Created `info@albertkramer.nl` and generated its DKIM key. Exim resolved both the new and old addresses to local mailboxes. Public MX and DMARC are absent and SPF still denies all senders. Forwarding and external send/receive remain pending.
- No OXXA or Search Console integration was identified in the checked workspace references, named server paths, or WHMCS registrar module names. No ownership verification records were modified.

## Verified before cutover

- The existing WordPress home page returns HTTP 200 over verified HTTPS. WordPress reports `https://kramer-kunstwerken.nl` as its site URL.
- The old zone is delegated to `ns1.wasoe.nl` and `ns2.wasoe.nl`. Its apex and mail host point to `88.198.44.158`. Its MX points to `mail.kramer-kunstwerken.nl`. Existing mailbox accounts are `albert`, `info`, and `kramer`.
- The new zone is delegated to The DNS Company. The apex and www resolve to `88.198.44.158`. Both failed hostname validation over HTTPS. No DirectAdmin domain assignment or published MX was found for the new domain. The observed SPF policy is `v=spf1 -all`.
- The old robots.txt and native WordPress sitemap returned HTTP 200. The sitemap listed eight URLs, captured with their HTML and headers in the private server backup directory under `seo/`. Paths: `/`, `/sample-page/`, `/speelobjecten/`, `/brons-en-kunststeen/`, `/actueel/`, `/curriculum/`, `/contact/`, and `/kunstlocatiezoeker/`. This is a sitemap inventory, so media, historical URLs, and Search Console coverage still need reconciliation.
- Private server backup location: `/root/kramer-migration-2026-12-10.FwPmnQ`. The first live tar pass flagged a directory changing during the read. A fresh archive pass was started. A restore rehearsal is outstanding.

## Outstanding gates

1. Obtain access to the authoritative DNS control panel and owner access to both Search Console properties. Record current DNS, Search Console indexed URLs and backlinks where available, and gather legacy paths from access logs.
2. Verify backup integrity and restore to an isolated target. Stage the new vhost and valid apex/www TLS. Compare all inventoried pages, media, metadata, structured data and functional behavior. Use a serialization-aware WordPress dry run for URL changes.
3. Provision the new mailbox and publish and verify MX, SPF, DKIM and DMARC. Test inbound and outbound delivery, then add forwarding while retaining local delivery and historical mail. Update and test contact forms and public email references.
4. Cut over the canonical WordPress hostname. Test direct permanent redirects on all old protocol and host variants, including media and query strings. Check that the new URLs return 200 and emit consistent canonicals, sitemap and robots directives. Verify both properties and submit Change of Address only after the redirects pass. Reconcile WASOE hosting and billing records.

## Rollback after cutover

Disable the old-domain redirects and restore the saved old Apache/DirectAdmin configuration and old WordPress URL settings. If database content must be rolled back, reconcile writes made after the snapshot before restoring. Revert only DNS records changed by the cutover. Remove the forwarding rule if necessary and retain both mailbox stores, including messages received after cutover. Recheck old HTTPS and send and receive mail before closing rollback. If a Google Change of Address was submitted, cancel it in Search Console.
