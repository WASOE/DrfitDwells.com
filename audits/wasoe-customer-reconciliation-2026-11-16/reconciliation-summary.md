# WASOE customer hosting and package audit

Audit date: 2026-11-16  
Server: `server.wasoe.nl` (`88.198.44.158`)  
Mode: read-only

## Reconciliation summary

- Total DirectAdmin accounts: **38** (37 user accounts plus the DirectAdmin `admin` account).
- External customer accounts: **29**.
- Internal accounts: **8** (`admin`, `banskolab`, `illoc`, `investor`, `josefiallo`, `nestforce`, `wasoecom`, `wasoenl`).
- Uncertain ownership: **1** (`kj` / `09-21.com`).
- External accounts with an exact active WHMCS hosting-package match: **14**.
- Externally classified accounts with a domain currently pointing to this server but without an active WHMCS hosting package: **7** (`administra`, `backstage`, `colombiacu`, `frankwijn`, `heijink`, `mchaouisv1`, `mulderhek`). Pending and cancelled services are not counted as active.
- Active WHMCS hosting packages whose domains are not live on this server: **20**. Two retain DirectAdmin accounts but public DNS points elsewhere (`flowerxl.nl`, `koudijsafbouw.nl`); eighteen have no matching DirectAdmin-hosted domain: `groenglas.com`, `glashandelsneek.nl`, `eetcafenostalgie.be`, `hartogzwolle.nl`, `balansz-sportmassage.nl`, `giethoornlodge.nl`, `debestevoeten.nl`, `railcube.com`, `qualitycaremassage.nl`, `vanderleebruchem.nl`, `topperpianolesgroningen.nl`, `equilibrecounseling.nl`, `allrounddjmark.nl`, `fysiotherapie-daelmans.nl`, `carrosserieservicebergh.nl`, `virobinnenafbouw.nl`, `hetoliewonder.nl`, and `oefentherapiecesarlosser.nl`.
- Suspended DirectAdmin accounts: **6** (`gertid31`, `josephine`, `mchaouisv1`, `ondecked`, `shareole`, `ticketstk`).
- Accounts requiring manual ownership, package, or lifecycle verification: **20** (`administra`, `adrijversd`, `backstage`, `bhomegein`, `colombiacu`, `flowerxl`, `frankwijn`, `gertid31`, `heijink`, `josephine`, `kj`, `koudijs`, `mchaouisv1`, `meetsiem`, `mulderhek`, `ondecked`, `rutherm`, `shareole`, `ticketstk`, `tomatoba`).

## High-priority findings

1. `salonjosephine.nl` has an **Active** annual WHMCS hosting service (service 96, EUR 69.00) while its DirectAdmin account is **Suspended**.
2. `mulderhekwerk.nl` is live on this server while its matching WHMCS hosting service (service 40) is **Cancelled**.
3. `backstage-hairfashion.nl` is live; its hosting service is **Pending**, while a separate maintenance service is Active.
4. `heijink-psycholoog.nl` is live; its matching hosting service is **Pending**.
5. `stichtingrolstoelentanger.nl` still points to the server and the account is suspended, but the matched WHMCS customer has no corresponding service.
6. `flowerxl.nl` and `koudijsafbouw.nl` have Active WHMCS hosting and retained DirectAdmin content, but public DNS points to other servers.
7. `beautyhome-velsen.nl` is live under `bhomegein` but has no matching WHMCS service; only `beautyhome-nieuwegein.nl` matches service 101.
8. The `gertid31` account contains nine legacy domains. Most are unresolved or point elsewhere; `hoipiepeloi-emmen.nl` still points to this server. The whole account is suspended and has no active WHMCS match.

## Evidence and method

- DirectAdmin account state was read from `/usr/local/directadmin/data/users/*/user.conf`.
- Domain assignments were read from each account's `domains.list`.
- Local hosting evidence was checked from each domain's `/home/<user>/domains/<domain>/public_html` and via an HTTPS request forced to `127.0.0.1` with the domain hostname.
- Public placement was checked using the server's DNS resolver. A local HTTP 200 alone was not treated as proof of public hosting, because DirectAdmin can retain files after DNS moves and suspended vhosts can return a branded 200 page.
- WHMCS was queried read-only from its current database. Hosting services were separated from email, VPS, maintenance, SEO, and web-build products using WHMCS product type/group metadata.
- Matches used normalized exact domains first. A read-only email-key comparison was used as a secondary signal without recording or exposing email addresses. Name/organization-only inferences are marked Low or Medium confidence.
- WHMCS service status was not treated as proof of invoicing or payment. No invoice/payment conclusion is present in either CSV.

## Interpretation notes

- Cloudflare-facing internal properties may resolve to Cloudflare rather than `88.198.44.158`; their origin response and DirectAdmin content were recorded, but they were classified from the supplied ownership knowledge.
- “Operational” means the domain resolves to this server and the corresponding local vhost responds. It is not a full application-health or content-quality assessment.
- “Active package” in the summary means WHMCS product type `hostingaccount` with service status `Active`. Pending, Suspended, Cancelled, and Terminated are reported separately and are not counted as active.
- The manual billing checklist contains expected recurring configuration only. Invoice, transaction, and payment records must be verified before any amount is classified as owed.
