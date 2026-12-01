'use strict';

const emailService = require('../emailService');

/**
 * Deliver the secure reservation-credit request link. Token must never appear in
 * logs: bodies are omitted from provider logs and the subject never contains it.
 */
const COPY = {
  en: {
    subject: 'Your reservation credit request link',
    heading: 'Convert your stay into credit',
    lead: 'You can review your reservation and, if you choose, convert it into stay credit.',
    cta: 'Open the credit request page',
    note: 'This link is personal to your booking. If you did not request it, you can safely ignore this email.'
  },
  bg: {
    subject: 'Връзка за заявка за кредит за резервацията',
    heading: 'Превърнете престоя си в кредит',
    lead: 'Можете да прегледате резервацията си и, ако желаете, да я превърнете в кредит за престой.',
    cta: 'Отворете страницата за заявка',
    note: 'Тази връзка е лична за вашата резервация. Ако не сте я поискали, можете да игнорирате този имейл.'
  }
};

function resolveCopy(language) {
  return COPY[language === 'bg' ? 'bg' : 'en'];
}

async function sendCreditRequestLinkEmail({ booking, url, language = 'en' } = {}) {
  const to = booking?.guestInfo?.email ? String(booking.guestInfo.email).trim() : null;
  if (!to || !url) return { success: false, reason: 'missing_recipient_or_url' };
  const copy = resolveCopy(language);
  const html = `
    <div>
      <h2>${copy.heading}</h2>
      <p>${copy.lead}</p>
      <p><a href="${url}">${copy.cta}</a></p>
      <p style="color:#666;font-size:12px">${copy.note}</p>
    </div>`;
  const text = `${copy.heading}\n\n${copy.lead}\n\n${url}\n\n${copy.note}`;
  const info = await emailService.sendEmail({
    to,
    subject: copy.subject,
    html,
    text,
    trigger: 'reservation_credit_request_link',
    bookingId: booking?._id ? String(booking._id) : undefined,
    omitBodyFromLogs: true
  });
  return { success: true, info };
}

module.exports = {
  COPY,
  sendCreditRequestLinkEmail
};
