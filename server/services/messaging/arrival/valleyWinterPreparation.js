'use strict';

const preparation = require('../../../../shared/valley/winterPreparation.json');
const { formatSofiaDateOnly } = require('../../../utils/dateTime');
const { htmlEscape } = require('../../../utils/htmlEscape');
const { absoluteUrl } = require('./arrivalPropertyFacts');

/**
 * A recurring, deliberately broad guest preparation window, not a cancellation
 * policy or a plumbing-status record. Read the stay's actual Sofia nights at
 * compose time; never gate the warning on historical winter-policy acceptance.
 * The checkout day is exclusive.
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

function appliesOperationalUpdate({ checkIn, checkOut } = {}) {
  const update = preparation.operationalUpdate;
  const start = formatSofiaDateOnly(checkIn);
  const end = formatSofiaDateOnly(checkOut);
  // A dated observation applies to preparation for the winter in which it was reported.
  // This is not a forecast of the actual restoration date.
  return Boolean(update && start && end && end > start &&
    start < update.seasonEndExclusive && end > update.seasonStart && end > update.asOfDate);
}

function valleyWinterPreparationParagraphs(stay) {
  const includeOperationalUpdate = appliesOperationalUpdate(stay);
  const paragraphs = [];
  for (const locale of ['en', 'bg']) {
    const copy = preparation[locale];
    paragraphs.push(`## ${copy.title}`, ...(includeOperationalUpdate ? [preparation.operationalUpdate[locale]] : []), copy.intro, ...copy.items.map((item) => `- ${item}`));
  }
  paragraphs.push(absoluteUrl(preparation.guidePath));
  return paragraphs;
}

/** Bilingual notice for the separate whole-location and legacy confirmations. */
function renderValleyWinterPreparationNotice(stay) {
  const includeOperationalUpdate = appliesOperationalUpdate(stay);
  const href = absoluteUrl(preparation.guidePath);
  const html = ['en', 'bg'].map((locale) => {
    const copy = preparation[locale];
    return `<section lang="${locale}"><h3>${htmlEscape(copy.title)}</h3>${includeOperationalUpdate ? `<p><strong>${htmlEscape(preparation.operationalUpdate[locale])}</strong></p>` : ''}<p>${htmlEscape(copy.intro)}</p><ul>${copy.items.map((item) => `<li>${htmlEscape(item)}</li>`).join('')}</ul></section>`;
  }).join('') + `<p><a href="${htmlEscape(href)}">${htmlEscape(preparation.en.guideLink)}</a></p>`;
  return { html, text: valleyWinterPreparationParagraphs(stay).map((line) => line.replace(/^## /, '')).join('\n\n') };
}

module.exports = {
  VALLEY_WINTER_PREPARATION_VERSION: preparation.version,
  requiresValleyWinterPreparation,
  valleyWinterPreparationParagraphs,
  renderValleyWinterPreparationNotice
};
