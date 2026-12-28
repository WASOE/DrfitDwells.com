'use strict';

const emailService = require('../emailService');

/**
 * Single coherent guest notification for an approved credit conversion, covering
 * both new credit and restored value (including split bookings). Also a denial
 * notification. Bodies omitted from provider logs.
 */

function euro(cents) {
  return (Number(cents || 0) / 100).toFixed(2);
}

function recipientFor(booking) {
  return booking?.guestInfo?.email ? String(booking.guestInfo.email).trim() : null;
}

async function sendCreditApprovalNotification({
  booking,
  newCreditCents = 0,
  restorationCents = 0,
  compensationVoucherCode = null,
  restoredStayCreditCodes = [],
  restoredVoucherCodes = [],
  onProviderAttemptStarted = null
} = {}) {
  const to = recipientFor(booking);
  if (!to) return { success: false, reason: 'missing_recipient' };
  const lines = [];
  if (newCreditCents > 0) {
    lines.push(`New stay credit: €${euro(newCreditCents)}`);
    if (compensationVoucherCode) lines.push(`Your credit code: ${String(compensationVoucherCode).toUpperCase()}`);
  }
  if (restorationCents > 0) lines.push(`Restored credit: €${euro(restorationCents)}`);
  for (const code of restoredStayCreditCodes || []) lines.push(`Restored stay credit code: ${String(code).toUpperCase()}`);
  for (const code of restoredVoucherCodes || []) lines.push(`Restored gift voucher code: ${String(code).toUpperCase()}`);
  const total = Number(newCreditCents) + Number(restorationCents);
  const subject = 'Your stay has been converted into credit';
  const text = [
    `Hello ${booking?.guestInfo?.firstName || 'Guest'},`,
    '',
    'Your reservation has been converted into credit as requested.',
    ...lines,
    `Total credit: €${euro(total)}`,
    '',
    'Any outstanding future payments on this reservation have been cancelled.',
    'Use your credit code(s) above when booking your next stay.',
    'We look forward to welcoming you on a future stay.'
  ].filter(Boolean).join('\n');
  const html = `<div>${text.split('\n').map((l) => (l ? `<p>${l}</p>` : '')).join('')}</div>`;
  return emailService.sendEmail({
    to,
    subject,
    html,
    text,
    trigger: 'reservation_credit_approved',
    bookingId: booking?._id ? String(booking._id) : undefined,
    omitBodyFromLogs: true,
    onProviderAttemptStarted
  });
}

async function sendCreditDeniedNotification({ booking, reason = null } = {}) {
  const to = recipientFor(booking);
  if (!to) return { success: false, reason: 'missing_recipient' };
  const subject = 'Update on your credit request';
  const text = [
    `Hello ${booking?.guestInfo?.firstName || 'Guest'},`,
    '',
    'We were unable to approve your request to convert your stay into credit.',
    'Your reservation remains unchanged and all existing payment obligations continue.',
    reason ? `Note: ${reason}` : null,
    '',
    'If you have questions, please reply to this email.'
  ].filter(Boolean).join('\n');
  const html = `<div>${text.split('\n').map((l) => (l ? `<p>${l}</p>` : '')).join('')}</div>`;
  return emailService.sendEmail({
    to,
    subject,
    html,
    text,
    trigger: 'reservation_credit_denied',
    bookingId: booking?._id ? String(booking._id) : undefined,
    omitBodyFromLogs: true
  });
}

const DATE_CHANGE_COPY = {
  en: {
    approvedSubject: 'Your new dates at The Valley are confirmed',
    approved: (name, dates) => [
      `Hello ${name},`,
      `Good news: your stay at The Valley has moved to ${dates}.`,
      'Everything else about your booking stays the same. We will send your arrival details 3 days before you arrive.',
      'See you soon,',
      'Drift & Dwells'
    ],
    deniedSubject: 'About your date change request',
    denied: (name, dates, oldDates) => [
      `Hello ${name},`,
      `We are sorry, we could not move your stay to ${dates}.`,
      `Your booking stays as it is: ${oldDates}.`,
      'Message us on WhatsApp and we will gladly look for a solution together:',
      'Drift & Dwells'
    ]
  },
  bg: {
    approvedSubject: 'Новите ви дати в The Valley са потвърдени',
    approved: (name, dates) => [
      `Здравейте, ${name},`,
      `Добра новина: престоят ви в The Valley е преместен за ${dates}.`,
      'Всичко останало в резервацията ви остава същото. Ще ви изпратим информацията за пристигане 3 дни преди престоя.',
      'До скоро,',
      'Drift & Dwells'
    ],
    deniedSubject: 'Относно заявката ви за смяна на датите',
    denied: (name, dates, oldDates) => [
      `Здравейте, ${name},`,
      `Съжаляваме, но не успяхме да преместим престоя ви за ${dates}.`,
      `Резервацията ви остава непроменена: ${oldDates}.`,
      'Пишете ни в WhatsApp и с удоволствие ще потърсим решение заедно:',
      'Drift & Dwells'
    ]
  }
};

function stayRange(checkIn, checkOut, locale) {
  const { formatSofiaDisplayDate } = require('../../utils/dateTime');
  const fmt = locale === 'bg' ? 'bg-BG' : 'en-GB';
  return `${formatSofiaDisplayDate(checkIn, fmt)} – ${formatSofiaDisplayDate(checkOut, fmt)}`;
}

/** Guest email for an accepted or denied winter date change (EN/BG by booking locale). */
async function sendDateChangeDecisionNotification({ booking, request, approved } = {}) {
  const to = recipientFor(booking);
  if (!to) return { success: false, reason: 'missing_recipient' };
  const { valleyWinterLocale } = require('../messaging/arrival/valleyWinterPreparation');
  const { htmlEscape } = require('../../utils/htmlEscape');
  const { renderGmaEmailHtml } = require('../messaging/gmaEmailHtmlRenderer');
  const { whatsappUrl } = require('../../../shared/valley/winterPreparation.json');
  const locale = valleyWinterLocale(booking);
  const copy = DATE_CHANGE_COPY[locale];
  const name = booking?.guestInfo?.firstName || (locale === 'bg' ? 'гост' : 'Guest');
  const requested = stayRange(request.requestedCheckIn, request.requestedCheckOut, locale);
  const lines = approved
    ? copy.approved(name, requested)
    : copy.denied(name, requested, stayRange(booking.checkIn, booking.checkOut, locale));
  const subject = approved ? copy.approvedSubject : copy.deniedSubject;
  const textLines = approved ? lines : [...lines.slice(0, 3), `${lines[3]} ${whatsappUrl}`, lines[4]];
  const text = textLines.join('\n\n');
  const lang = locale === 'bg' ? ' lang="bg"' : '';
  const fragmentHtml = `<section${lang}>` + lines.map((line, index) => {
    if (!approved && index === 3) {
      return `<p style="margin:0 0 12px;">${htmlEscape(line)} <a href="${htmlEscape(whatsappUrl)}">${htmlEscape(whatsappUrl)}</a></p>`;
    }
    return `<p style="margin:0 0 12px;">${htmlEscape(line)}</p>`;
  }).join('\n') + '</section>';
  const html = renderGmaEmailHtml({ audience: 'guest', subject, fragmentHtml, propertyName: 'The Valley' });
  return emailService.sendEmail({
    to,
    subject,
    html,
    text,
    trigger: approved ? 'reservation_date_change_approved' : 'reservation_date_change_denied',
    bookingId: booking?._id ? String(booking._id) : undefined,
    omitBodyFromLogs: true
  });
}

module.exports = {
  sendCreditApprovalNotification,
  sendCreditDeniedNotification,
  sendDateChangeDecisionNotification
};
