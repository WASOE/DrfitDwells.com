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

module.exports = {
  sendCreditApprovalNotification,
  sendCreditDeniedNotification
};
