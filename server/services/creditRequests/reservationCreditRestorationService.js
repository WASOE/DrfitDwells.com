'use strict';

/**
 * Idempotent restoration of previously redeemed guest value for an approved
 * credit conversion. Restoration returns value to the ORIGINAL instruments
 * (StayCredit balances and GiftVoucher balances) — it is NOT new credit.
 *
 * Idempotency: each instrument records `restoredForCreditRequestIds`. A retry
 * of the same request never restores twice. The balance change, the derived
 * status, the idempotency guard AND the actual restored-amount evidence are
 * applied in ONE conditional aggregation-pipeline update, so a crash can never
 * leave an instrument with a restored balance but no evidence (or vice versa).
 *
 * Amounts recorded are the ACTUAL deltas applied (headroom consumed), never the
 * nominal redemption amounts. `restoredForCreditRequests` carries durable
 * per-request evidence of exactly what was restored, and cumulative totals are
 * read back from that evidence, so retries preserve real totals.
 *
 * A restored instrument is left REDEEMABLE again: a voucher with a positive
 * balance is set to active/partially_redeemed (never left 'redeemed').
 */

const StayCredit = require('../../models/StayCredit');
const GiftVoucherRedemption = require('../../models/GiftVoucherRedemption');
const GiftVoucher = require('../../models/GiftVoucher');

function toIntCents(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function actualDelta({ amount, cap, balance }) {
  return Math.max(0, Math.min(cap, balance + amount) - balance);
}

function restoredEvidenceAmounts(docs, requestId) {
  return docs.reduce((sum, doc) => {
    for (const entry of doc.restoredForCreditRequests || []) {
      if (String(entry.requestId) === String(requestId)) {
        sum += toIntCents(entry.amountCents);
      }
    }
    return sum;
  }, 0);
}

/**
 * Restore redeemed stay-credit value to the origin StayCredit records.
 * @returns {Promise<{ restoredStayCreditCents:number, stayCreditIds:string[], stayCreditCodes:string[] }>}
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
    const nominal = (credit.redemptions || [])
      .filter((r) => String(r.bookingId) === String(bookingId))
      .reduce((sum, r) => sum + toIntCents(r.amountCents), 0);
    if (nominal <= 0) continue;

    const delta = actualDelta({
      amount: nominal,
      cap: toIntCents(credit.issuedCents),
      balance: toIntCents(credit.remainingCents)
    });
    if (delta <= 0) continue;

    const updated = await StayCredit.findOneAndUpdate(
      { _id: credit._id, restoredForCreditRequestIds: { $ne: String(requestId) } },
      [
        {
          $set: {
            remainingCents: { $min: ['$issuedCents', { $add: ['$remainingCents', delta] }] },
            status: {
              $switch: {
                branches: [
                  {
                    case: {
                      $eq: [{ $min: ['$issuedCents', { $add: ['$remainingCents', delta] }] }, 0]
                    },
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
              $setUnion: [{ $ifNull: ['$restoredForCreditRequestIds', []] }, [String(requestId)]]
            },
            restoredForCreditRequests: {
              $concatArrays: [
                { $ifNull: ['$restoredForCreditRequests', []] },
                [{ requestId: String(requestId), amountCents: delta, restoredAt: new Date() }]
              ]
            }
          }
        }
      ],
      { new: true }
    );
    if (updated) {
      // Report the ACTUAL balance delta that was applied, never the nominal.
      const applied = toIntCents(updated.remainingCents) - toIntCents(credit.remainingCents);
      restoredCents += applied;
      stayCreditIds.push(String(credit._id));
      if (updated.code) stayCreditCodes.push(String(updated.code));
    }
  }

  return { restoredStayCreditCents: restoredCents, stayCreditIds, stayCreditCodes };
}

/**
 * Restore redeemed gift-voucher value to the origin GiftVoucher records.
 * Balance AND redeemable status are restored together.
 * @returns {Promise<{ restoredVoucherCents:number, giftVoucherIds:string[], giftVoucherCodes:string[] }>}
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
    const nominal = toIntCents(redemption.amountAppliedCents);
    if (nominal <= 0) continue;

    const voucher = await GiftVoucher.findById(redemption.giftVoucherId);
    if (!voucher) continue;
    if ((voucher.restoredForCreditRequestIds || []).includes(String(requestId))) continue;

    const delta = actualDelta({
      amount: nominal,
      cap: toIntCents(voucher.amountOriginalCents),
      balance: toIntCents(voucher.balanceRemainingCents)
    });
    if (delta <= 0) continue;

    const updated = await GiftVoucher.findOneAndUpdate(
      { _id: voucher._id, restoredForCreditRequestIds: { $ne: String(requestId) } },
      [
        {
          $set: {
            balanceRemainingCents: {
              $min: ['$amountOriginalCents', { $add: ['$balanceRemainingCents', delta] }]
            },
            // A restored voucher must be REDEEMABLE again: never leave it
            // 'redeemed' while it still holds a positive balance.
            status: {
              $switch: {
                branches: [
                  {
                    case: {
                      $eq: [{ $min: ['$amountOriginalCents', { $add: ['$balanceRemainingCents', delta] }] }, 0]
                    },
                    then: 'redeemed'
                  },
                  {
                    case: {
                      $lt: [
                        { $min: ['$amountOriginalCents', { $add: ['$balanceRemainingCents', delta] }] },
                        '$amountOriginalCents'
                      ]
                    },
                    then: 'partially_redeemed'
                  }
                ],
                default: 'active'
              }
            },
            restoredForCreditRequestIds: {
              $setUnion: [{ $ifNull: ['$restoredForCreditRequestIds', []] }, [String(requestId)]]
            },
            restoredForCreditRequests: {
              $concatArrays: [
                { $ifNull: ['$restoredForCreditRequests', []] },
                [{ requestId: String(requestId), amountCents: delta, restoredAt: new Date() }]
              ]
            }
          }
        }
      ],
      { new: true }
    );
    if (updated) {
      const applied = toIntCents(updated.balanceRemainingCents) - toIntCents(voucher.balanceRemainingCents);
      restoredCents += applied;
      giftVoucherIds.push(String(updated._id));
      if (updated.code) giftVoucherCodes.push(String(updated.code));
    }
  }

  return { restoredVoucherCents: restoredCents, giftVoucherIds, giftVoucherCodes };
}

/**
 * Restore all previously redeemed value for a booking (idempotent per request).
 * Returns both this run's ACTUAL restoration and the cumulative restoration
 * evidenced on the instruments for this request.
 */
async function restoreRedeemedValue({ bookingId, requestId }) {
  const stay = await restoreRedeemedStayCredit({ bookingId, requestId });
  const vouchers = await restoreRedeemedVouchers({ bookingId, requestId });

  const [markedCredits, markedVouchers] = await Promise.all([
    StayCredit.find({ restoredForCreditRequestIds: String(requestId) }).lean(),
    GiftVoucher.find({ restoredForCreditRequestIds: String(requestId) }).lean()
  ]);
  const cumulativeStayCents = restoredEvidenceAmounts(markedCredits, requestId);
  const cumulativeVoucherCents = restoredEvidenceAmounts(markedVouchers, requestId);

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
