'use strict';

/**
 * Idempotent restoration of previously redeemed guest value for an approved
 * credit conversion. Restoration returns value to the ORIGINAL instruments
 * (StayCredit balances and GiftVoucher balances) — it is NOT new credit.
 *
 * Idempotency: each instrument records `restoredForCreditRequestIds`. A retry
 * of the same request never restores twice. The conditional update excludes
 * already-restored instruments, and the balance, derived status and the
 * restoration evidence are applied in ONE atomic update, so a crash can never
 * leave an instrument with a restored balance but no evidence (or vice versa).
 *
 * Results are cumulative: every call reports both what THIS run restored and
 * the total restored for the request so far, so an orchestrator retry never
 * loses previously recorded restoration results.
 */

const StayCredit = require('../../models/StayCredit');
const GiftVoucherRedemption = require('../../models/GiftVoucherRedemption');
const GiftVoucher = require('../../models/GiftVoucher');

function toIntCents(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

/**
 * Restore redeemed stay-credit value to the origin StayCredit records.
 * Balance + status + evidence are set in one conditional pipeline update.
 * @returns {Promise<{ restoredStayCreditCents:number, stayCreditIds:string[], restoredStayCreditCodes:string[] }>}
 */
async function restoreRedeemedStayCredit({ bookingId, requestId }) {
  let restoredCents = 0;
  const stayCreditIds = [];
  const stayCreditCodes = [];

  const credits = await StayCredit.find({
    'redemptions.bookingId': bookingId,
    restoredForCreditRequestIds: { $ne: String(requestId) }
  });

  for (const credit of credits) {
    const amount = (credit.redemptions || [])
      .filter((r) => String(r.bookingId) === String(bookingId))
      .reduce((sum, r) => sum + toIntCents(r.amountCents), 0);
    if (amount <= 0) continue;

    const delta = amount;

    // Single atomic conditional update: only a worker that still owns this
    // instrument (not yet restored for this request) applies the balance
    // change, the derived status and the restoration evidence together.
    const updated = await StayCredit.findOneAndUpdate(
      { _id: credit._id, restoredForCreditRequestIds: { $ne: String(requestId) } },
      [
        {
          $set: {
            remainingCents: {
              $min: ['$issuedCents', { $add: ['$remainingCents', delta] }]
            },
            status: {
              $switch: {
                branches: [
                  {
                    case: { $eq: [{ $min: ['$issuedCents', { $add: ['$remainingCents', delta] }] }, 0] },
                    then: 'redeemed'
                  },
                  {
                    case: {
                      $lt: [
                        { $min: ['$issuedCents', { $add: ['$remainingCents', delta] }] },
                        '$issuedCents'
                      ]
                    },
                    then: 'partially_redeemed'
                  }
                ],
                default: 'active'
              }
            },
            restoredForCreditRequestIds: {
              $setUnion: [
                { $ifNull: ['$restoredForCreditRequestIds', []] },
                [String(requestId)]
              ]
            }
          }
        }
      ],
      { new: true }
    );
    if (updated) {
      restoredCents += delta;
      stayCreditIds.push(String(credit._id));
      if (updated.code) stayCreditCodes.push(String(updated.code));
    }
  }

  return { restoredStayCreditCents: restoredCents, stayCreditIds, stayCreditCodes };
}

/**
 * Restore redeemed gift-voucher value to the origin GiftVoucher records.
 * Balance + evidence are applied in one conditional update.
 * @returns {Promise<{ restoredVoucherCents:number, giftVoucherIds:string[], restoredVoucherCodes:string[] }>}
 */
async function restoreRedeemedVouchers({ bookingId, requestId }) {
  let restoredCents = 0;
  const giftVoucherIds = [];
  const giftVoucherCodes = [];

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

    const delta = amount;

    const updated = await GiftVoucher.findOneAndUpdate(
      { _id: voucher._id, restoredForCreditRequestIds: { $ne: String(requestId) } },
      [
        {
          $set: {
            balanceRemainingCents: {
              $min: ['$amountOriginalCents', { $add: ['$balanceRemainingCents', delta] }]
            },
            restoredForCreditRequestIds: {
              $setUnion: [
                { $ifNull: ['$restoredForCreditRequestIds', []] },
                [String(requestId)]
              ]
            }
          }
        }
      ],
      { new: true }
    );
    if (updated) {
      restoredCents += delta;
      giftVoucherIds.push(String(updated._id));
      if (updated.code) giftVoucherCodes.push(String(updated.code));
    }
  }

  return { restoredVoucherCents: restoredCents, giftVoucherIds, giftVoucherCodes };
}

/**
 * Restore all previously redeemed value for a booking (idempotent per request).
 * Returns both this run's restoration and the cumulative restoration recorded
 * on the instruments for this request, so retries preserve totals.
 */
async function restoreRedeemedValue({ bookingId, requestId }) {
  const stay = await restoreRedeemedStayCredit({ bookingId, requestId });
  const vouchers = await restoreRedeemedVouchers({ bookingId, requestId });

  // Cumulative evidence: instruments marked for this request report the full
  // restored amount regardless of which run performed the write.
  const [markedCredits, markedVouchers, bookingVoucherRedemptions] = await Promise.all([
    StayCredit.find({ restoredForCreditRequestIds: String(requestId) }).lean(),
    GiftVoucher.find({ restoredForCreditRequestIds: String(requestId) }).lean(),
    GiftVoucherRedemption.find({ bookingId, status: 'confirmed' }).lean()
  ]);

  const cumulativeStayCents = markedCredits.reduce((sum, credit) => {
    const amount = (credit.redemptions || [])
      .filter((r) => String(r.bookingId) === String(bookingId))
      .reduce((s, r) => s + toIntCents(r.amountCents), 0);
    return sum + amount;
  }, 0);

  const markedVoucherIds = new Set(markedVouchers.map((voucher) => String(voucher._id)));
  const cumulativeVoucherCents = bookingVoucherRedemptions
    .filter((redemption) => markedVoucherIds.has(String(redemption.giftVoucherId)))
    .reduce((sum, redemption) => sum + toIntCents(redemption.amountAppliedCents), 0);

  return {
    restoredCents: stay.restoredStayCreditCents + vouchers.restoredVoucherCents,
    restoredStayCreditCents: stay.restoredStayCreditCents,
    restoredVoucherCents: vouchers.restoredVoucherCents,
    stayCreditIds: stay.stayCreditIds,
    giftVoucherIds: vouchers.giftVoucherIds,
    stayCreditCodes: stay.stayCreditCodes,
    giftVoucherCodes: vouchers.giftVoucherCodes,
    cumulativeRestoredCents: cumulativeStayCents + cumulativeVoucherCents,
    cumulativeRestoredStayCreditCents: cumulativeStayCents,
    cumulativeRestoredVoucherCents: cumulativeVoucherCents
  };
}

module.exports = {
  restoreRedeemedStayCredit,
  restoreRedeemedVouchers,
  restoreRedeemedValue
};
