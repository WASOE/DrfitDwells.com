# GV-BOOKLET-1 audit: DriftDwells gift voucher booklet

Audit of `WASOE/DrfitDwells.com` `master` at `0be936f2d0cc92263593a4a4a128fed58e3787e7`
(Merge PR #109, 20 Dec 2026). Audit date: 24 Dec 2026.

**Scope.** Audit only: no code changes, branches, commits, deploys or production access. The audit was made
from a read-only shallow clone of the commit above.

**Missing input.** The Canva PDF was not provided to the auditor and is not in the repo. Nothing below checks
layout against it.

## Four things the owner should see first

1. **The redeem page is a "coming soon" placeholder.** `client/src/pages/GiftVoucherRedeem.jsx:14-17` says
   "Redemption coming soon". Real redemption happens in the booking checkout's voucher field
   (`ConfirmBooking.jsx:1206-1207`; decision #9 in `docs/gift-vouchers-decisions.md:26`). A QR code pointing at
   `/gift-vouchers/redeem` today leads to a dead end.
2. **Card access tokens are written in full to the API access log.** `server/utils/redactAccessLogUrl.js:17-28`
   does not include `/api/gift-vouchers/card/`. Morgan uses this redactor at `server/server.js:243-244`. This gap
   already exists, and the booklet would inherit it.
3. **The server gift voucher tests are not run in CI.** `test:gift-voucher-all` (`server/package.json`) appears
   in no workflow. `.github/workflows/*.yml` run only the release-safety, artifact and arrival tests. Evidence
   for the booklet would be local-only unless a CI job is added.
4. **The API release package does not include `client/public`.**
   `ops/driftdwells-production/package-api-release.cjs:10` packages only `server`, `shared`, `ops` and
   `ecosystem.config.cjs`. The renderer checks whether texture files exist on disk under `client/public`
   (`giftVoucherCardRenderer.js:28,36-42`). In a packaged release that check may fail, so production cards may
   render the flat fallback. The production layout was not visible to confirm this.

---

## 1. Current card pipeline

- **Route.** `server/routes/giftVoucherRoutes.js:233-255`:
  - Rate limit is 60 requests per 15 minutes, and a 429 returns the same generic not-found body (`:44-50`).
  - It resolves the token, calls `renderGiftVoucherCard({mode:'print'})`, then `buildGiftVoucherPrintDocument`.
  - Headers are `no-store` and `X-Robots-Tag: noindex`, and every failure returns the same 404.
- **Token.** `giftVoucherCardAccessService.js`:
  - 32-byte base64url token; only its SHA-256 hash is stored (`:13-21`).
  - It accepts only `active` or `partially_redeemed` vouchers that have not expired (`:6,59-68`).
  - There is one hash per voucher. Rotating it (`:41-57`) invalidates the previous link.
- **Print document.** `giftVoucherCardPrintDocument.js:31-70`:
  - `@page { size: A5 landscape; margin: 0 }` (`:62`).
  - Self-hosted Marck Script, Caveat and Oswald fonts (`:21-32`), but Inter and Playfair load from Google Fonts
    (`:55`).
  - Relative `/media/` links are made absolute (`:42-44`).
  - There is no `window.print()` button and no script; helmet has CSP turned off (`server.js:220-223`).
- **Card spec and templates.** `shared/giftVoucher/cardSpec.js`:
  - Templates forest, romantic and minimal (`:6`); print size 210×148 mm (`:192-197`).
  - Display fields come from `resolveCardDisplayFields` (`:234-255`).
  - Renderers are at `giftVoucherCardRenderer.js:212-316`.
- **Emails that carry the link.** `giftVoucherDeliveryRouter.js` sets `includeDownloadLink: true` on:
  - `recipient_now`: buyer receipt and recipient email (`:25-38`);
  - `send_to_buyer` (`:40-47`);
  - `scheduled` buyer receipt (`:49-56`) — the recipient email later rotates the token
    (`giftVoucherScheduledDeliveryService.js:242-251`);
  - `postal` receipt (`:62-70`) and the default case (`:72-85`).

  Ops resend also rotates the token (`giftVoucherEmailService.js:600-601`). Manual and compensation vouchers skip
  delivery (`DeliveryRouter.js:17-19`) and throw the raw token away (`issueManualVoucherService.js:88`). The
  call-to-action is `downloadCta` / `downloadLabel` (`server/data/giftVoucherCardCopy.js:26-27,45-46`), rendered
  at `giftVoucherDesignedEmailBuilder.js:75-87`.
- **Success page.** `GiftVoucherSuccess.jsx:24` shows static text `success.downloadHint`
  (`client/src/i18n/locales/{en,bg}/giftVoucher.json:430`). The page has no link and cannot have one, because it
  never holds the token.
- **Where the booklet fits.** Add a sibling route `GET /api/gift-vouchers/card/:accessToken/booklet` that uses
  the same resolver, limiter, 404 and headers. Add one link to it from the existing card page, either in a top bar
  or in an "also available" line hidden with `@media print`. The emails, delivery router, token lifecycle and the
  success page stay untouched. The booklet automatically follows rotation and revocation because it uses the same
  hash.

## 2. PDF and print approach

**(a) HTML booklet with CSS `@page { size: A5 portrait }`, one `<section>` per page with `break-after: page`.**
- Reuses the proven pattern and adds no runtime dependencies.
- The cost is one HTML render per request, which is comparable to today's card.

**(b) Server-side PDF.**
- No PDF or headless-browser library is in server dependencies (`server/package.json`).
- `puppeteer-core` is only a client devDependency used for prerender (`client/scripts/prerender-routes.cjs:5,33-60`).
  It runs in CI with Playwright Chromium (`release-safety.yml:104-109`), not on the API host.
- The ops docs contain no memory or Chrome information. Production runs many single-instance PM2 processes
  (`ecosystem.config.cjs`).
- Adding Chromium means roughly 150–300 MB of memory per render, a large binary and patching duties, and a browser
  processing customer data. `pdfkit` or `@react-pdf` would mean rebuilding the design as a second layout. Either
  option is a new dependency that the binding principles say needs justification.

**(c) Generate the PDF on the client with `jspdf`, which is already in client deps.** Not viable here: the card
page is served by the API, its output is rasterised and low quality, and Cyrillic needs embedded fonts.

**Recommendation: (a).**
- **Android Chrome:** Print → Save as PDF works and respects `@page`.
- **iOS Safari:** Share → Print, then pinch-out on the preview, saves a PDF. Safari ignores `@page size` and prints
  at the device paper size (A4 or Letter) with its own margins. Each A5 page therefore needs to be a fixed
  148×210 mm box with `break-after`, centred on the sheet. The result is A5 artwork on A4 paper, cut along crop
  marks.
- **On screen:** the booklet must also read well as a scrolling page on a phone, because many recipients will never
  print it.
- iOS print fidelity has not been checked on a real device (see the last section).

## 3. Data available per voucher (`server/models/GiftVoucher.js`)

| Field | Model line | Set at |
|---|---|---|
| `buyerName` | :218 | `giftVoucherPaymentService.js:279,375` (required for paid vouchers, `:297`) |
| `recipientName` | :220 | same, `:281,377`; optional for manual vouchers (`issueManualVoucherService.js:76`) |
| `code` (`DD-XXXX-XXXX-XXXX`) | :166 | on activation, `PaymentService.js:664` |
| `amountOriginalCents` / `currency` (EUR only) | :167 / :205-210 | at purchase |
| `expiresAt` | :235 | activation + 1 year (`PaymentService.js:658-677`); manual + 1 year; compensation set explicitly |
| `cardLocale` (en/bg) | :227 | builder defaults to page language (`giftVoucherBuilderState.js:54`); user can change it (`GiftVouchers.jsx:493`) |
| `message` (max 250) | :222 | at purchase |
| `balanceRemainingCents` | :176 | ledger |

**Missing:**
- A redeem URL field. It would be derived, not stored.
- A buyer name on manual and compensation vouchers. The cover needs a "no from-line" fallback.
- `cardLocale` can be null on older or manual vouchers; it normalises to `en` (`cardSpec.js:203-206`).

**Owner decision:** should the booklet show the original value (as the card does) or the remaining balance?

## 4. QR code

- **No QR library exists** in root, server or client dependencies. Proposal: one small maintained MIT library on
  the server (for example `qrcode`), rendering an inline SVG at render time. That needs no client JavaScript and
  prints crisply. Adding the dependency needs approval.
- **Target.** `/gift-vouchers/redeem` and `/bg/gift-vouchers/redeem` exist (`App.jsx:191-192`; routing contract at
  `scripts/release-safety/routing-contract.mjs:29`), but the page is a placeholder.
- **Do not put the code in the QR.**
  - Codes are bearer credentials: redemption needs only the code (`giftVoucherValidationService.js`).
  - A query string would reach Apache logs, browser history, the Meta Pixel PageView and the gtag page_location
    (`client/src/tracking/tagLoader.js:50-52,78-79`).
  - A `#fragment` stays out of server logs but probably still reaches the pixel's `dl` parameter (not verified).
- **Recommendation:** the QR encodes the fixed, language-specific redeem URL. The code is printed only on page 6.
  The redeem page gets its planned "how to book with a voucher" update (decision #9). That update is a separate
  small client change and needs owner approval, because the locked spec froze that page.

## 5. Assets (A5 width is 148 mm; about 1748 px is needed for 300 dpi full-bleed)

| Booklet photo | Best existing file | Size / effective dpi |
|---|---|---|
| Lux Cabin | `client/public/media/enduro/lux-cabin.jpg` (or `-cover.jpg`) | 1200×1500, ~206 dpi |
| A-Frames | `client/public/media/seo/aframe-field-sunset.jpeg` (portrait); `enduro/aframes-sunset.jpg` | 1334×2000 (229) ; 1200×1600 (206) |
| ATV route above Ortsevo | **Missing.** Only text mentions it (`the-valley/sections/StoryHighlightsSection.jsx:82`). Closest landscape shots: `enduro/hero-aerial.jpg` 1920×1080, `winter/rhodope-winter-valley-aerial.jpg` 1920×1026 | — |
| The Cabin | `client/public/media/home/cabin-forest-stove.jpg` 1024×1024 (176 dpi); originals in `uploads/The Cabin/*.jpeg` (served from `/uploads`, `server.js:269`; not in `client/public`) | — |
| Offline | `enduro/swing-solo.jpg` or `enduro/firepit-night.jpg` | 1200×1600 / 1200×1500 |
| Forest and peace | `enduro/wildflowers-meadow.jpg`, `enduro/morning-flowers.jpg`; `ai-search/cabin-forest-1200w.webp` | 1200×1600 |
| Logo | `media/branding/logo-header-{dark,white}.png` | **280×104, too small for print; an SVG or ≥1200 px logo is needed** (see coordinator correction below) |

- **Quality.** About 200 dpi is acceptable for home printing; it is not professional print quality.
- **Exclude.** Do not use `uploads/Headers/Gemini_Generated_*` (AI-generated), and check provenance on
  `uploads/The Valley/*watermark-remover*` before any use.
- **Still needed:** an ATV photo, a print-resolution logo, and the owner's confirmation of each photo choice.

## 6. Fonts (Google Fonts subsets checked live)

| Canva font | Licence | Cyrillic | Proposal |
|---|---|---|---|
| Anton | OFL | **No** (latin, latin-ext, vietnamese) | **Oswald 600/700.** OFL, has Cyrillic, and Oswald 500 is already self-hosted (`client/public/fonts/gift-voucher/oswald-*.woff2`), so this is just one more weight. |
| DM Sans | OFL | **No** (latin, latin-ext) | **Inter.** OFL, has Cyrillic, already used. |
| Themysion | **"Personal use only, no commercial use"** (1001fonts / cufonfonts listings); paid licence from the foundry | No evidence | **Marck Script or Caveat.** OFL, both already self-hosted with Cyrillic (`cardSpec.js:78-85`). |

A Canva Pro licence covers designs exported from Canva, not extracting the font for web or PDF embedding (based on
general knowledge of Canva's terms; not checked against the current text). Separately, Inter and Playfair are
loaded from Google Fonts in `PrintDocument.js:55`. The booklet should self-host every font so it has no
third-party requests. The OFL licence text is not shipped next to the woff2 files; that is a minor hygiene point.

## 7. i18n

- **Server-rendered copy:**
  - `shared/giftVoucher/cardCopy.js` holds `BRAND_LINE` (`:52-54`: "The gift of time offline." /
    "Подари време офлайн."), form labels (`:67-80`) and `redeemInstruction` (`:32,42`).
  - `server/data/giftVoucherCardCopy.js` holds the email copy.
- **Client copy:** `client/src/i18n/locales/{en,bg}/giftVoucher.json` via `client/src/i18n/ns/giftVoucher.js`. The
  booklet does not need client copy unless the card-page link is rendered on the client.
- **Proposal:** a new `shared/giftVoucher/bookletCopy.js` exporting frozen `{en, bg}` objects with these keys:
  - `cover.title`, `cover.fromLine` ("from {name}" / "от {name}"),
  - `photos.luxCabin|aFrames|atvRoute|theCabin|offline|forest` (captions plus alt text),
  - `experience.heading`, `experience.paragraphs[]`,
  - `voucher.heading`, `voucher.howToBook`, `voucher.validity` ("Valid 12 months, until {date}"),
    `voucher.contact`, `voucher.qrCaption`,
  - `back.tagline`, `back.contactLines[]`,
  - `cardPage.bookletLink`.

  It reuses `FORM_LABELS` and `BRAND_LINE` rather than duplicating them. The Bulgarian copy needs owner or native
  review.

## 8. Tests and release gates

- **Existing tests:**
  - `server/scripts/giftVoucherCardDownload.test.cjs`: valid, wrong, voided, expired, pending and refunded tokens;
    partially redeemed; activation without rotation on replay; no code in the URL; 429 (`:140-249`).
  - `giftVoucherCardRenderer.test.cjs`: 22 tests.
  - The delivery, scheduled and email-escape suites.
  - `npm run test:gift-voucher-all` (`server/package.json`). As noted above, none of these run in CI.
- **Release safety:** the routing contract covers `/gift-vouchers`, `/success` and `/redeem`
  (`routing-contract.mjs:23-29`). There is no card or booklet check, and the API backend has no CI deploy workflow
  (`ops/driftdwells-production/README.md:217`).
- **Planned new tests:**
  - A `giftVoucherBooklet.test.cjs` that mirrors every DownloadCard case for `/booklet`.
  - Tests for: escaping of names and message; EN and BG output; null buyer name; QR SVG decodes to the redeem URL
    and **never contains the code**; exactly 8 page sections; and that the card output for an existing fixture is
    unchanged (a snapshot of current HTML).
  - An extension to `redactAccessLogUrl` tests covering `/api/gift-vouchers/card/`.

## 9. Risks

- **Emails:** none if they stay untouched (recommended). Adding a booklet link to emails would change templates
  and their tests, so treat it as an optional second batch that needs approval.
- **Live vouchers:** the booklet is read-only, reuses the same token, and writes nothing. Live vouchers become
  eligible automatically, which also means the owner cannot stage a rollout per voucher without a feature flag.
- **Tokens:** access-log exposure (finding 2). The booklet page would carry eight times as much personal data, so
  the redaction fix should land first or together with it.
- **Performance:** a server-side HTML string plus 4–6 images of about 200–370 KB. Use the existing `-1200w.webp`
  variants on screen and the JPEGs for print (`srcset` does not help print). That is acceptable.
- **Print fidelity:** iOS paper-size behaviour; "background graphics" must be on for full-bleed photos (Chrome's
  default is off), so the page needs a visible hint; the 280 px logo; fonts loading before print
  (`font-display: block` for the booklet).
- **Accessibility:** a real `<h1>` and heading order, `alt` text from copy, a `lang` attribute set per locale
  (today it is hard-coded `lang="en"` at `PrintDocument.js:43`), sufficient contrast over photos, and a text
  equivalent next to the QR.
- **Unrelated finding, not in scope:** voucher codes are generated with `Math.random()`
  (`giftVoucherCodeService.js:11`) rather than a cryptographically secure generator. They are bearer credentials,
  so this is worth a separate ticket.

---

## Recommended architecture

Server-rendered HTML booklet, A5 portrait, 8 page sections, served at
`GET /api/gift-vouchers/card/:accessToken/booklet` with the existing resolver, limiter and headers. The QR is an
inline SVG generated on the server and encodes only the redeem URL. All fonts are self-hosted OFL fonts. Emails,
router, token lifecycle and payments are unchanged.

**Batch 1 (server only, about one PR):**
1. `server/utils/redactAccessLogUrl.js`, plus its test: add `/api/gift-vouchers/card` to the prefixes.
2. `shared/giftVoucher/bookletSpec.js`: page list, photo map, layout tokens and font list (cardSpec style).
3. `shared/giftVoucher/bookletCopy.js`: EN and BG copy.
4. `server/services/giftVouchers/giftVoucherBookletRenderer.js`: pure function from voucher to HTML document.
   Reuses `resolveCardDisplayFields`, `userHtml`, and the currency and date formatters (extract or share them, no
   copies).
5. `server/services/giftVouchers/giftVoucherQrSvg.js`: a thin wrapper around the approved library.
6. `server/routes/giftVoucherRoutes.js`: add the `/booklet` route.
7. `server/package.json`: add the QR dependency and a `test:gift-voucher-booklet` script.
8. Tests: `giftVoucherBooklet.test.cjs`, plus a renderer snapshot guarding the current card.
9. `client/public/fonts/gift-voucher/`: add Oswald 700 and self-hosted Inter (latin and cyrillic).
10. `client/public/media/gift-vouchers/booklet/`: curated print copies of the photos and the print logo. These are
    deployed with the frontend artifact; confirm they appear in the frontend inventory check.

**Batch 2 (small client change, needs approval):**
- A one-line link to the booklet from `giftVoucherCardPrintDocument.js`.
- The redeem-page "how to book with your voucher" copy (`GiftVoucherRedeem.jsx`).
- Optionally, the `success.downloadHint` text.
- Optionally (separate approval), a booklet link in the emails.

## Open decisions for the owner (as raised by the audit)

1. The Canva PDF itself, plus approval of the photo choices, an ATV photo and a print-resolution logo.
2. The font substitutions (Oswald, Inter, Marck Script or Caveat), or buying a commercial Themysion licence.
   Neither Themysion nor Anton covers Bulgarian.
3. Where the QR points, and approving the redeem-page update. Recommendation: no code prefill.
4. Original value or remaining balance on page 6, and the cover fallback when there is no buyer name (manual and
   compensation vouchers).
5. Whether the booklet goes live immediately for all live vouchers or behind a feature flag
   (`server/utils/featureFlags.js` exists).
6. Adding a QR library to the server.
7. Whether to add a CI job for `test:gift-voucher-all`.
8. Whether the emails should ever link the booklet directly.
9. The final wording of the BG copy.

These were resolved by the owner on 24 Dec 2026; see "Owner decisions" below.

## What was not verified

- The Canva PDF (not provided).
- Production: host memory, whether Chrome is installed, Node version, whether `client/public` exists beside the API
  release, Apache logging and Referrer-Policy on the frontend host, and live behaviour of the card route.
- Real-device printing on iOS Safari and Android Chrome.
- Whether the Meta Pixel or GA send URL fragments.
- Canva's font terms, and Themysion's licence beyond the two public listings.
- Image provenance or rights.
- No tests were run; nothing was installed or executed apart from reading image dimensions with Python's image
  library.

---

## Coordinator review (Claude, 24 Dec 2026): ACCEPTED

**Independently confirmed:**
- The redeem page is a placeholder (`client/src/pages/GiftVoucherRedeem.jsx`).
- Card access tokens are not redacted in the API access log (`server/utils/redactAccessLogUrl.js`).
- Voucher codes use `Math.random()` (`server/services/giftVouchers/giftVoucherCodeService.js:11`).
- The API release excludes `client/public`, while `giftVoucherCardRenderer` checks files there.
- The current card is A5 landscape.

**Corrections:**
- A print-size logo exists at `uploads/Logo/Drift-Dwell-white.png` (1247 px wide).
- The Canva PDF was not provided to the auditor; the owner holds it.

**New security findings moved to SEC-2 (to be done before the booklet):**
- **F10:** card access tokens are written to the API access log.
- **F11:** voucher codes come from a non-cryptographic RNG.
- **F12 (read-only check):** whether production cards find their texture files.

## Owner decisions (approved 24 Dec 2026)

1. **Fonts:** Oswald (headings), Inter (body), Caveat or Marck Script (handwritten); all self-hosted OFL. No
   Themysion, Anton or DM Sans.
2. **QR:** encodes only the language-specific redeem URL, never the code. The redeem page becomes a short
   "how to use your voucher" guide (batch 2).
3. **Page 6** shows the original value.
4. **No buyer name:** omit the "from" line.
5. **Rollout:** booklet behind a feature flag, default off; enabled after a real print test.
6. **Dependency:** the `qrcode` npm package is approved for the server.
7. **CI:** gift voucher server tests to run in CI (part of F9).
8. **Emails:** no booklet link in emails for now; link only from the card page (batch 2).
9. **Bulgarian copy:** reviewed by the owner's side before enabling.

**Photos:** the owner supplies the Canva originals and an ATV photo.

## Status and order

On hold until after the SEC-1 deploy (planned 27 Dec 2026).

Order:
1. SEC-1 deploy
2. SEC-2 (F10, F11, F12)
3. GV-BOOKLET-1 batch 1 (server, flag off)
4. GV-BOOKLET-1 batch 2 (card-page link, redeem guide)
