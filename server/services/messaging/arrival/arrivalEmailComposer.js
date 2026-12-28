'use strict';

const moment = require('moment-timezone');
const { PROPERTY_TIMEZONE, formatSofiaDisplayDate } = require('../../../utils/dateTime');
const { htmlEscape } = require('../../../utils/htmlEscape');
const { renderGmaEmailHtml } = require('../gmaEmailHtmlRenderer');
const { resolveArrivalStayContext } = require('./arrivalStayResolver');
const { resolveStayAccessCredentials } = require('../stayAccessCredentialResolver');
const featureFlags = require('../../../utils/featureFlags');
const {
  VALLEY_WINTER_PREPARATION_VERSION,
  requiresValleyWinterPreparation,
  valleyWinterEmail
} = require('./valleyWinterPreparation');
const {
  GUEST_CHECK_IN_FROM,
  GUEST_CHECK_OUT_BY,
  SUPPORT_PHONE_DISPLAY,
  VALLEY,
  CABIN,
  absoluteUrl,
  valleyGuideUrl,
  cabinGuideUrl,
  valleyTransferOfferLine,
  resolveGuestCheckoutDisplay
} = require('./arrivalPropertyFacts');

function formatStayDate(value) {
  if (value == null) return null;
  const m = moment.tz(value, PROPERTY_TIMEZONE);
  if (!m.isValid()) return null;
  return formatSofiaDisplayDate(value, 'en-GB');
}

// Winter lines never promise toilets or hot showers in the Stone House:
// the water is off and the winter block above describes the alternatives.
function valleyFacilitiesLines(valleyStayFamily, winter = false) {
  switch (valleyStayFamily) {
    case 'a_frame':
      return [
        'Your A-frame sleeps two guests.',
        winter
          ? 'The kitchen is in the shared Stone House.'
          : 'Kitchen, toilets, and hot showers are in the shared Stone House.',
        'Outdoor BBQs are available.',
        'Dogs are welcome if kept under control and you follow house rules.'
      ];
    case 'stone_house':
      return [
        'The Stone House has an equipped kitchen and Starlink internet.',
        'Dogs are welcome subject to house rules.'
      ];
    case 'lux_cabin':
      return [
        winter
          ? 'The Lux Cabin has its own kitchen.'
          : 'The Lux Cabin has its own kitchen and private bathroom.',
        'This cabin is strictly pet-free.'
      ];
    default:
      return [
        'The Valley includes A-frame cabins, the Stone House, and the Lux Cabin — your booking names your unit.',
        winter
          ? 'A-frames share the Stone House kitchen.'
          : 'A-frames share Stone House kitchen, toilets, and hot showers.',
        'The Lux Cabin is strictly pet-free; A-frames and the Stone House permit dogs subject to house rules.'
      ];
  }
}

function isLinkParagraph(p) {
  return Boolean(p) && typeof p === 'object' && /^https:\/\/[^\s]+$/.test(String(p.href || ''));
}

/** Email-safe button (brand sage), used only for the personal booking-choice link. */
function buttonHtml(p) {
  const lang = /[\u0400-\u04ff]/.test(p.text) ? ' lang="bg"' : '';
  return `<p${lang} style="margin:20px 0 24px;"><a href="${htmlEscape(p.href)}" ` +
    'style="display:inline-block;padding:13px 24px;background-color:#81887A;color:#fdfcfa;' +
    'text-decoration:none;border-radius:10px;font-weight:600;font-size:15px;line-height:1.3;">' +
    `${htmlEscape(p.text)}</a></p>`;
}

function paragraphsToHtml(paragraphs) {
  return paragraphs
    .filter((p) => p != null && String(p).trim() !== '')
    .map((p) => {
      if (isLinkParagraph(p) && p.button) return buttonHtml(p);
      if (isLinkParagraph(p)) {
        const lang = /[\u0400-\u04ff]/.test(p.text) ? ' lang="bg"' : '';
        return `<p${lang} style="margin:0 0 12px;">${htmlEscape(p.text)} <a href="${htmlEscape(p.href)}">${htmlEscape(p.href)}</a></p>`;
      }
      const raw = String(p);
      // Bulgarian winter copy is marked for screen readers and spell checkers.
      if (/[\u0400-\u04ff]/.test(raw)) {
        return `<p lang="bg" style="margin:0 0 12px;">${htmlEscape(raw)}</p>`;
      }
      if (raw.startsWith('## ')) {
        return `<h3 style="margin:20px 0 8px;font-size:16px;color:#1a1918;">${htmlEscape(raw.slice(3))}</h3>`;
      }
      if (raw.startsWith('- ')) {
        return `<p style="margin:0 0 6px;padding-left:12px;">• ${htmlEscape(raw.slice(2))}</p>`;
      }
      // Allow a single trusted absolute URL line as a link
      const urlMatch = raw.match(/^(https:\/\/[^\s]+)$/);
      if (urlMatch) {
        const u = urlMatch[1];
        return `<p style="margin:0 0 12px;"><a href="${htmlEscape(u)}">${htmlEscape(u)}</a></p>`;
      }
      return `<p style="margin:0 0 12px;">${htmlEscape(raw)}</p>`;
    })
    .join('\n');
}

function paragraphsToText(paragraphs) {
  return paragraphs
    .filter((p) => p != null && String(p).trim() !== '')
    .map((p) => {
      if (isLinkParagraph(p)) return p.button ? `${p.text}: ${p.href}` : `${p.text} ${p.href}`;
      const raw = String(p);
      if (raw.startsWith('## ')) return raw.slice(3).toUpperCase();
      return raw;
    })
    .join('\n\n');
}

function buildValleyConfirmationParagraphs({
  guestFirstName,
  propertyName,
  checkInDate,
  checkOutDate,
  valleyStayFamily,
  checkoutTime,
  winterFacilities = false
}) {
  const lines = [
    `Hi ${guestFirstName},`,
    `Your stay at ${propertyName} in The Valley is confirmed.`,
    '## Stay details',
    `Check-in: from ${GUEST_CHECK_IN_FROM} on ${checkInDate}`,
    `Checkout: by ${checkoutTime} on ${checkOutDate}`,
    'Please read your Valley guide before you travel:',
    valleyGuideUrl(),
    '## How arrival works',
    `Drive: ${VALLEY.routeLine}.`,
    VALLEY.kraishteWarning,
    `Park at ${VALLEY.parkingLabel}: ${VALLEY.parkingCoordinatesDisplay}.`,
    `From parking, the final approach is ${VALLEY.finalApproachPhrase} on foot (free), or by arranged off-road transfer.`,
    '## Off-road transfer (optional)',
    valleyTransferOfferLine(),
    'Transfers must be arranged in advance and are subject to availability.',
    'Only suitable off-road vehicles should continue beyond the parking area, at the driver’s own risk.',
    '## Your accommodation',
    ...valleyFacilitiesLines(valleyStayFamily, winterFacilities).map((l) => `- ${l}`),
    '## Before you come',
    'There are no shops or restaurants nearby. Please bring the food and supplies you need for your stay.',
    'Practical arrival details are also in your guide. Closer to arrival, our team may send final access information for check-in.',
    'If anything is unclear, reply to this email.',
    'We look forward to hosting you.',
    'Drift & Dwells'
  ];
  return lines;
}

function buildCabinConfirmationParagraphs({ guestFirstName, checkInDate, checkOutDate, checkoutTime }) {
  return [
    `Hi ${guestFirstName},`,
    'Your stay at The Cabin is confirmed.',
    '## Stay details',
    `Check-in: from ${GUEST_CHECK_IN_FROM} on ${checkInDate}`,
    `Checkout: by ${checkoutTime} on ${checkOutDate}`,
    'The Cabin is a rugged off-grid stay near Bachevo. It is a different place from The Valley.',
    'Please read your arrival guide before you travel:',
    cabinGuideUrl(),
    '## How to navigate',
    'Google Earth is the canonical navigation source for The Cabin:',
    CABIN.googleEarthUrl,
    `Always navigate to the Google Earth “${CABIN.parkAndWalkName}” pin.`,
    'Do not use the cabin building coordinates as your driving destination.',
    '## What to expect',
    '- Limited electricity.',
    '- No running water.',
    '- Composting toilet.',
    '- Basic kitchen.',
    '- Fireplace heating.',
    '- Weak or absent mobile signal.',
    '- No Wi-Fi.',
    'If you want the hot tub for your stay, tell us before arrival — it needs advance preparation and a long heating time, and readiness depends on arrangement.',
    'Please bring the food, water, and personal supplies you need.',
    'Practical details are in your guide. Closer to arrival, our team may send final access information for check-in.',
    'If anything is unclear, reply to this email.',
    'We look forward to hosting you.',
    'Drift & Dwells'
  ];
}

/**
 * Manual / automatic-ready arrival reminder — no "three days" / "tomorrow" timing claims.
 */
function buildValleyArrivalParagraphs({
  guestFirstName,
  propertyName,
  checkInDate,
  checkOutDate,
  valleyStayFamily,
  checkoutTime,
  winter = null
}) {
  return [
    `Hi ${guestFirstName},`,
    `Here are practical arrival details for your stay at ${propertyName}.`,
    `Arrive from ${GUEST_CHECK_IN_FROM} on ${checkInDate}.`,
    `Checkout by ${checkoutTime} on ${checkOutDate}.`,
    // Winter preparation sits directly before the route and parking.
    ...(winter ? winter.paragraphs : []),
    '## Route',
    VALLEY.routeLine + '.',
    VALLEY.kraishteWarning,
    '## Parking',
    `${VALLEY.parkingLabel}: ${VALLEY.parkingCoordinatesDisplay}`,
    'Open navigation to parking:',
    VALLEY.parkingNavigateUrl,
    '## After parking',
    `The final approach is ${VALLEY.finalApproachPhrase}.`,
    'Walking is free.',
    `Off-road transfer: ${valleyTransferOfferLine()}`,
    'Arrange transfers in advance; availability is not guaranteed.',
    'Only suitable off-road vehicles should continue beyond the parking, at the driver’s own risk.',
    '## Your unit',
    propertyName,
    ...valleyFacilitiesLines(valleyStayFamily, Boolean(winter)).map((l) => `- ${l}`),
    '## Prepare',
    'There are no shops or restaurants nearby. Bring food and everything you need.',
    'Wear shoes with grip for the final approach. Bring a light if you may arrive near dark.',
    'If you will arrive later in the day, or want a transfer, message us (or Anife for transfer) before you travel.',
    '## Full guide',
    valleyGuideUrl(),
    absoluteUrl(VALLEY.howToArrivePdfPath),
    `Questions? Reply to this email or call/WhatsApp ${SUPPORT_PHONE_DISPLAY}.`,
    'Drift & Dwells'
  ];
}

function buildCabinArrivalParagraphs({ guestFirstName, checkInDate, checkOutDate, checkoutTime }) {
  return [
    `Hi ${guestFirstName},`,
    'Here are practical arrival details for your stay at The Cabin.',
    `Arrive from ${GUEST_CHECK_IN_FROM} on ${checkInDate}.`,
    `Checkout by ${checkoutTime} on ${checkOutDate}.`,
    '## Important',
    'The Cabin is near Bachevo and is not The Valley.',
    '## Navigation',
    'Google Earth is the source of truth:',
    CABIN.googleEarthUrl,
    `Always navigate to the “${CABIN.parkAndWalkName}” pin (${CABIN.parkAndWalkCoordinatesDisplay}).`,
    'Do not drive to the cabin building coordinates.',
    'Maps shortcut to the Park and walk stop (supporting only — Google Earth remains canonical):',
    CABIN.parkAndWalkNavigateUrl,
    'Park, then walk the last short section. Pull fully off the lane so other traffic can pass.',
    'The final approach can be narrow and rough. Daylight arrival is best.',
    'Phone signal can be weak or absent near the end — open Google Earth and save the guide before you lose coverage.',
    '## Your stay',
    '- Limited electricity, no running water, composting toilet, basic kitchen, fireplace heating, and no Wi-Fi.',
    '- Bring food, water, and everything you need.',
    '- If you want the hot tub prepared, tell us in advance — it takes considerable heating time and depends on arrangement.',
    '## Guide and offline files',
    cabinGuideUrl(),
    absoluteUrl(CABIN.gpxPath),
    absoluteUrl(CABIN.kmlPath),
    'Use the GPX/KML files in an offline map app if helpful. They support the same Park and walk stop.',
    'If your arrival time changes, reply to this email before you travel.',
    `Questions? Reply to this email or call/WhatsApp ${SUPPORT_PHONE_DISPLAY}.`,
    'Drift & Dwells'
  ];
}

function wrapFragment(paragraphs) {
  return `<section lang="en">\n${paragraphsToHtml(paragraphs)}\n</section>`;
}

/**
 * @param {'confirmation'|'arrival'} purpose
 */
async function composeArrivalGuestEmail({ booking, purpose }) {
  if (!booking) {
    return { ok: false, code: 'booking_missing', message: 'Booking is required' };
  }
  if (purpose !== 'confirmation' && purpose !== 'arrival') {
    return { ok: false, code: 'invalid_purpose', message: 'purpose must be confirmation or arrival' };
  }

  const guestFirstName = (booking.guestInfo?.firstName && String(booking.guestInfo.firstName).trim()) || 'Guest';
  const checkInDate = formatStayDate(booking.checkIn);
  const checkOutDate = formatStayDate(booking.checkOut);
  if (!checkInDate || !checkOutDate) {
    return { ok: false, code: 'invalid_dates', message: 'Booking check-in/out dates are invalid' };
  }

  const stay = await resolveArrivalStayContext(booking);
  if (!stay.ok) {
    return stay;
  }

  const checkout = resolveGuestCheckoutDisplay(booking);
  const checkoutTime = checkout.time;

  let paragraphs;
  let subject;
  let templateKey;
  // Winter preparation goes only in the Valley T-3 arrival email (and its corrections).
  const winterStay = stay.propertyKind === 'valley' && requiresValleyWinterPreparation(booking);
  // Winter confirmations use the same facility lines (no hot-shower promise).
  const winterFacilities = winterStay && purpose === 'confirmation';
  // With the winter choices flag, the T-3 email carries one personal button;
  // if the link cannot be created the WhatsApp line stays.
  let winter = null;
  if (winterStay && purpose === 'arrival') {
    const link = featureFlags.isValleyWinterChoicesEnabled()
      ? await require('../../winterChoices/winterChoiceService').issueWinterChoiceLink(booking)
      : null;
    winter = valleyWinterEmail(booking, { choiceUrl: link?.url || null });
  }

  if (stay.propertyKind === 'valley') {
    templateKey = purpose === 'confirmation' ? 'booking_confirmed_valley_prep' : 'arrival_3d_the_valley';
    if (purpose === 'confirmation') {
      subject = `Booking confirmed — ${stay.propertyName} (${checkInDate})`;
      paragraphs = buildValleyConfirmationParagraphs({
        guestFirstName,
        propertyName: stay.propertyName,
        checkInDate,
        checkOutDate,
        valleyStayFamily: stay.valleyStayFamily,
        checkoutTime,
        winterFacilities
      });
    } else {
      subject = winter ? winter.subject : `Your arrival to The Valley — ${checkInDate}`;
      paragraphs = buildValleyArrivalParagraphs({
        guestFirstName,
        propertyName: stay.propertyName,
        checkInDate,
        checkOutDate,
        valleyStayFamily: stay.valleyStayFamily,
        checkoutTime,
        winter
      });
    }
  } else if (stay.propertyKind === 'cabin') {
    templateKey = purpose === 'confirmation' ? 'booking_confirmed_cabin_prep' : 'arrival_3d_the_cabin';
    if (purpose === 'confirmation') {
      subject = `Booking confirmed — The Cabin (${checkInDate})`;
      paragraphs = buildCabinConfirmationParagraphs({
        guestFirstName,
        checkInDate,
        checkOutDate,
        checkoutTime
      });
    } else {
      subject = `Your arrival to The Cabin — ${checkInDate}`;
      paragraphs = buildCabinArrivalParagraphs({
        guestFirstName,
        checkInDate,
        checkOutDate,
        checkoutTime
      });
    }
  } else {
    return { ok: false, code: 'unsupported_property_kind', message: `Unsupported propertyKind ${stay.propertyKind}` };
  }

  const fragmentHtml = wrapFragment(paragraphs);
  const text = paragraphsToText(paragraphs);
  const html = renderGmaEmailHtml({
    audience: 'guest',
    subject,
    fragmentHtml,
    propertyName: stay.propertyName
  });

  return {
    ok: true,
    subject,
    html,
    text,
    fragmentHtml,
    templateKey,
    templateVersion: winter ? (winter.choiceLink ? 3 : 2) : winterFacilities ? 2 : 1,
    winterPreparationVersion: winter ? VALLEY_WINTER_PREPARATION_VERSION : null,
    winterPreparationLocale: winter ? winter.locale : null,
    winterChoiceLink: winter ? winter.choiceLink : false,
    propertyKind: stay.propertyKind,
    propertyName: stay.propertyName,
    valleyStayFamily: stay.valleyStayFamily,
    staySlug: stay.staySlug,
    checkoutTime,
    checkoutSource: checkout.source,
    isLateCheckout: checkout.isLateCheckout
  };
}

/**
 * One parent-level arrival email for a whole-location (group) booking.
 *
 * Reuses the exact Valley arrival parcel and V2 rendering pipeline. It is
 * deliberately not composed per child booking: child rows stay suppressed.
 */
async function composeGroupArrivalGuestEmail({ locationBooking } = {}) {
  if (!locationBooking || !locationBooking._id) {
    return { ok: false, code: 'location_booking_missing', message: 'LocationBooking is required' };
  }
  if (String(locationBooking.locationKey || '') !== 'valley') {
    return {
      ok: false,
      code: 'unsupported_location',
      message: `Unsupported locationKey ${locationBooking.locationKey || ''}`
    };
  }

  const guestFirstName =
    (locationBooking.guestInfo?.firstName && String(locationBooking.guestInfo.firstName).trim()) ||
    'Guest';
  const checkInDate = formatStayDate(locationBooking.checkIn);
  const checkOutDate = formatStayDate(locationBooking.checkOut);
  if (!checkInDate || !checkOutDate) {
    return { ok: false, code: 'invalid_dates', message: 'Group stay dates are invalid' };
  }

  const adults = Number(locationBooking.adults) || 0;
  const children = Number(locationBooking.children) || 0;
  // LocationBooking has no legal-acceptance locale, so the group notice is English.
  let winter = null;
  if (requiresValleyWinterPreparation(locationBooking)) {
    const link = featureFlags.isValleyWinterChoicesEnabled()
      ? await require('../../winterChoices/winterChoiceService').issueWinterChoiceLinkForGroup(locationBooking)
      : null;
    winter = valleyWinterEmail(locationBooking, { choiceUrl: link?.url || null });
  }
  const partyLine =
    `Your group of ${adults} adult${adults === 1 ? '' : 's'}` +
    (children > 0 ? ` and ${children} child${children === 1 ? '' : 'ren'}` : '') +
    ' has exclusive use of The Valley.';

  const paragraphs = buildValleyArrivalParagraphs({
    guestFirstName,
    propertyName: 'The Valley',
    checkInDate,
    checkOutDate,
    valleyStayFamily: 'valley_generic',
    checkoutTime: GUEST_CHECK_OUT_BY,
    winter
  });
  // Insert the group-specific context after the greeting.
  paragraphs.splice(1, 0, partyLine);

  const subject = winter ? winter.subject : `Your group arrival to The Valley — ${checkInDate}`;
  const fragmentHtml = wrapFragment(paragraphs);
  const text = paragraphsToText(paragraphs);
  const html = renderGmaEmailHtml({
    audience: 'guest',
    subject,
    fragmentHtml,
    propertyName: 'The Valley'
  });

  return {
    ok: true,
    subject,
    html,
    text,
    fragmentHtml,
    templateKey: 'arrival_group_the_valley',
    templateVersion: winter ? (winter.choiceLink ? 3 : 2) : 1,
    winterChoiceLink: winter ? winter.choiceLink : false,
    winterPreparationVersion: winter ? VALLEY_WINTER_PREPARATION_VERSION : null,
    winterPreparationLocale: winter ? winter.locale : null,
    propertyKind: 'valley',
    propertyName: 'The Valley',
    valleyStayFamily: 'valley_generic'
  };
}

/**
 * T-24h access email: lock code, WiFi, arrival window and practical arrival
 * details. Credentials are resolved at compose time, never cached on the job.
 */
async function composeAccessGuestEmail({ booking } = {}) {
  if (!booking) {
    return { ok: false, code: 'booking_missing', message: 'Booking is required' };
  }
  const guestFirstName =
    (booking.guestInfo?.firstName && String(booking.guestInfo.firstName).trim()) || 'Guest';
  const checkInDate = formatStayDate(booking.checkIn);
  const checkOutDate = formatStayDate(booking.checkOut);
  if (!checkInDate || !checkOutDate) {
    return { ok: false, code: 'invalid_dates', message: 'Booking check-in/out dates are invalid' };
  }

  const stay = await resolveArrivalStayContext(booking);
  if (!stay.ok) return stay;

  const access = await resolveStayAccessCredentials({
    booking,
    stayTarget: stay.stayTarget,
    propertyKind: stay.propertyKind
  });
  if (!access.ok) {
    return {
      ok: false,
      code: 'access_credentials_missing',
      message: access.blockReason || 'Access credentials are unavailable',
      missing: access.missing || [],
      resolutionSource: access.resolutionSource || null
    };
  }

  const credentials = access.credentials || {};
  const checkout = resolveGuestCheckoutDisplay(booking);
  const checkoutTime = checkout.time;
  const arrivalWindow =
    (stay.stayTarget?.arrivalWindowDefault && String(stay.stayTarget.arrivalWindowDefault).trim()) ||
    `From ${GUEST_CHECK_IN_FROM}`;
  const meetingPoint = stay.stayTarget?.meetingPoint || null;
  const guideUrl = absoluteUrl(stay.stayTarget?.arrivalGuideUrl || '');

  const paragraphs = [
    `Hi ${guestFirstName},`,
    `You check in to ${stay.propertyName} on ${checkInDate}. Check-out is ${checkOutDate}.`,
    '## Check-in',
    arrivalWindow,
    '## Access code',
    credentials.lockCode,
    ...(credentials.wifiAccessBlock
      ? ['## WiFi', credentials.wifiAccessBlock.replace(/<[^>]+>/g, '')]
      : []),
    ...(stay.propertyKind === 'valley'
      ? [
          '## Route reminder',
          `${VALLEY.routeLine}.`,
          VALLEY.kraishteWarning,
          '## Arrival point',
          meetingPoint?.label || `${VALLEY.parkingLabel}: ${VALLEY.parkingCoordinatesDisplay}`,
          ...(meetingPoint?.googleMapsUrl ? [meetingPoint.googleMapsUrl] : []),
          `The last approach is ${VALLEY.finalApproachPhrase}.`,
          'Walking is free.',
          `Off-road transfer: ${valleyTransferOfferLine()}`,
          'Arrange transfers in advance; availability is not guaranteed.'
        ]
      : [
          '## Navigation',
          'Google Earth is the source of truth for the final approach.',
          CABIN.googleEarthUrl,
          `Navigate to the “${CABIN.parkAndWalkName}” pin (${CABIN.parkAndWalkCoordinatesDisplay}).`,
          'Park fully off the lane, then walk the last short section.',
          'The final approach can be narrow and rough; daylight arrival is best.'
        ]),
    '## Full guide',
    guideUrl,
    `Questions? Reply to this email or call/WhatsApp ${SUPPORT_PHONE_DISPLAY}.`,
    'Drift & Dwells'
  ];

  const subject =
    stay.propertyKind === 'valley'
      ? `Check-in details for ${stay.propertyName} - ${checkInDate}`
      : `Check-in details for The Cabin - ${checkInDate}`;
  const fragmentHtml = wrapFragment(paragraphs);
  const text = paragraphsToText(paragraphs);
  const html = renderGmaEmailHtml({
    audience: 'guest',
    subject,
    fragmentHtml,
    propertyName: stay.propertyName
  });

  return {
    ok: true,
    subject,
    html,
    text,
    fragmentHtml,
    templateKey:
      stay.propertyKind === 'valley'
        ? 'arrival_access_the_valley'
        : 'arrival_access_the_cabin',
    templateVersion: 1,
    propertyKind: stay.propertyKind,
    propertyName: stay.propertyName,
    checkoutTime,
    accessResolutionSource: access.resolutionSource || null
  };
}

module.exports = {
  composeArrivalGuestEmail,
  composeGroupArrivalGuestEmail,
  composeAccessGuestEmail,
  buildValleyConfirmationParagraphs,
  buildCabinConfirmationParagraphs,
  buildValleyArrivalParagraphs,
  buildCabinArrivalParagraphs,
  valleyFacilitiesLines,
  paragraphsToHtml,
  paragraphsToText
};
