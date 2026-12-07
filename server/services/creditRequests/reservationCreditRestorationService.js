'use strict';

/**
 * Idempotent restoration of previously redeemed guest value for an approved
 * credit conversion. Restoration returns value to the ORIGINAL instruments
 * (StayCredit balances and GiftVoucher balances) — it is NOT new credit.
 *
 * Idempotency: each instrument records `restoredForCreditRequestIds`. A retry
 * of the same request never restores twice. Financial ops are guarded by a
 * conditional update that excludes already-restored instruments.
 */

const StayCredit = require('../../models/StayCredit');
const GiftVoucherRedemption = require('../../models/GiftVoucherRedemption');
const GiftVoucher = require('../../models/GiftVoucher');

function toIntCents(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function desiredStayCreditStatus(issuedCents, remainingCents) {
  if (remainingCents <= 0) return 'redeemed';
  if (remainingCents < issuedCents) return 'partially_redeemed';
  return 'active';
}

/**
 * Restore redeemed stay-credit value to the origin StayCredit records.
 * @returns {Promise<{ restoredStayCreditCents:number, stayCreditIds:string[] }>}
 */
async function restoreRedeemedStayCredit({ bookingId, requestId }) {
  let restoredCents = 0;
  const stayCreditIds = [];

  const credits = await StayCredit.find({
    'redemptions.bookingId': bookingId,
    restoredForCreditRequestIds: { $ne: String(requestId) }
  });

  for (const credit of credits) {
    const amount = (credit.redemptions || [])
      .filter((r) => String(r.bookingId) === String(bookingId))
      .reduce((sum, r) => sum + toIntCents(r.amountCents), 0);
    if (amount <= 0) continue;

    const issued = toIntCents(credit.issuedCents);
    const remaining = toIntCents(credit.remainingCents);
    const delta = Math.max(0, Math.min(issued, remaining + amount) - remaining);

    const updated = await StayCredit.findOneAndUpdate(
      { _id: credit._id, restoredForCreditRequestIds: { $ne: String(requestId) } },
      {
        $inc: { remainingCents: delta },
        $addToSet: { restoredForCreditRequestIds: String(requestId) }
      },
      { new: true }
    );
    if (updated) {
      updated.status = desiredStayCreditStatus(issued, toIntCents(updated.remainingCents));
      await updated.save();
      restoredCents += delta;
      stayCreditIds.push(String(credit._id));
    }
  }

  return { restoredStayCreditCents: restoredCents, stayCreditIds };
}

/**
 * Restore redeemed gift-voucher value to the origin GiftVoucher records.
 * @returns {Promise<{ restoredVoucherCents:number, giftVoucherIds:string[] }>}
 */
async function restoreRedeemedVouchers({ bookingId, requestId }) {
  let restoredCents = 0;
  const giftVoucherIds = [];

  const redemptions = await GiftVoucherRedemption.find({
    bookingId,
    status: 'confirmed'
  }).lean();

  for (const redemption of redemptions) {
    const amount = toIntCents(redemption.amountAppliedCents);
    if (amount <= 0) continue;

    const voucher = await GiftVoucher.findById(redemption.giftVoucherId);
    if (!voucher) continue;
    if ((voucher.restoredForCreditRequestIds || []).includes(String(requestId))) continue;

    const original = toIntCents(voucher.amountOriginalCents);
    const balance = toIntCents(voucher.balanceRemainingCents);
    const delta = Math.max(0, Math.min(original, balance + amount) - balance);

    const updated = await GiftVoucher.findOneAndUpdate(
      { _id: voucher._id, restoredForCreditRequestIds: { $ne: String(requestId) } },
      {
        $inc: { balanceRemainingCents: delta },
        $addToSet: { restoredForCreditRequestIds: String(requestId) }
      },
      { new: true }
    );
    if (updated) {
      restoredCents += delta;
      giftVoucherIds.push(String(voucher._id));
    }
  }

  return { restoredVoucherCents: restoredCents, giftVoucherIds };
}

/**
 * Restore all previously redeemed value for a booking (idempotent per request).
 */
async function restoreRedeemedValue({ bookingId, requestId }) {
  const stay = await restoreRedeemedStayCredit({ bookingId, requestId });
  const vouchers = await restoreRedeemedVouchers({ bookingId, requestId });
  return {
    restoredCents: stay.restoredStayCreditCents + vouchers.restoredVoucherCents,
    restoredStayCreditCents: stay.restoredStayCreditCents,
    restoredVoucherCents: vouchers.restoredVoucherCents,
    stayCreditIds: stay.stayCreditIds,
    giftVoucherIds: vouchers.giftVoucherIds
  };
}

module.exports = {
  restoreRedeemedStayCredit,
  restoreRedeemedVouchers,
  restoreRedeemedValue
};
