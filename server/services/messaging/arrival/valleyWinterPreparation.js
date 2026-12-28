'use strict';

const preparation = require('../../../../shared/valley/winterPreparation.json');
const { formatSofiaDateOnly } = require('../../../utils/dateTime');
const { absoluteUrl } = require('./arrivalPropertyFacts');

/**
 * Valley stays with at least one Sofia night between 1 December and
 * 31 March get the winter preparation block in the T-3 arrival email.
 * The checkout day is exclusive. This is guest preparation only: not a
 * cancellation policy, entitlement or plumbing-status record.
 */
function requiresValleyWinterPreparation({ checkIn, checkOut } = {}) {
  const start = formatSofiaDateOnly(checkIn);
  const end = formatSofiaDateOnly(checkOut);
  if (!start || !end || end <= start) return false;

  const year = Number(start.slice(0, 4));
  const { startMonthDay, endMonthDay } = preparation.advisoryWindow;
  return [year - 1, year].some((seasonYear) =>
    start < `${seasonYear + 1}-${endMonthDay}` &&
    end > `${seasonYear}-${startMonthDay}`
  );
}

/** One language per email: Bulgarian when the booking was accepted in Bulgarian. */
function valleyWinterLocale(stay) {
  const locale = String(stay?.legalAcceptance?.locale || '').trim().toLowerCase();
  return locale.startsWith('bg') ? 'bg' : 'en';
}

/**
 * Subject and paragraphs for the winter block. Link paragraphs are
 * `{ text, href }` objects; the composer renders them as a sentence followed
 * by a clickable URL. With a personal booking-choice link (`choiceUrl`), the
 * "other dates" WhatsApp line becomes one button (`{ button: true, ... }`).
 */
function valleyWinterEmail(stay, { choiceUrl = null } = {}) {
  const locale = valleyWinterLocale(stay);
  const copy = preparation.email[locale];
  const choice = choiceUrl
    ? { button: true, text: preparation.choices[locale].emailButton, href: choiceUrl }
    : { text: copy.whatsappLead, href: preparation.whatsappUrl };
  return {
    locale,
    subject: copy.subject,
    choiceLink: Boolean(choiceUrl),
    paragraphs: [
      ...copy.paragraphs,
      choice,
      { text: copy.guideLead, href: absoluteUrl(preparation.guidePaths[locale]) }
    ]
  };
}

module.exports = {
  VALLEY_WINTER_PREPARATION_VERSION: preparation.version,
  requiresValleyWinterPreparation,
  valleyWinterLocale,
  valleyWinterEmail
};
