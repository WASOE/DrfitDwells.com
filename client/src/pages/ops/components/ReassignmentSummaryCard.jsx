import { useState } from 'react';
import { Link } from 'react-router-dom';
import { opsWriteAPI } from '../../../services/opsApi';
import { formatMoneyFromCents } from '../../../utils/formatMoney';
import OpsButton from '../../../ops/primitives/OpsButton';
import OpsBanner from '../../../ops/primitives/OpsBanner';
import OpsModal from '../../../ops/primitives/OpsModal';
import OpsSelect from '../../../ops/primitives/OpsSelect';
import OpsTextField from '../../../ops/primitives/OpsTextField';
import OpsSurface, { OpsSurfaceHeader, OpsSurfaceTitle } from '../../../ops/primitives/OpsSurface';

const METHOD_LABELS = { bank_transfer: 'Bank transfer', revolut: 'Revolut' };

const SETTLEMENT_LABELS = {
  equal_price: 'Same price',
  complimentary_upgrade: 'Complimentary upgrade',
  paid_upgrade: 'Paid upgrade',
  downgrade_no_refund: 'Cheaper destination (no automatic refund)'
};

function signedMoney(cents) {
  if (!cents) return formatMoneyFromCents(0);
  return `${cents > 0 ? '+' : '-'}${formatMoneyFromCents(Math.abs(cents))}`;
}

function Fact({ label, children }) {
  return (
    <div className="ops-rd-fact">
      <dt className="ops-rd-fact__label">{label}</dt>
      <dd className="ops-rd-fact__value ops-rd-fact__value--numeric">{children}</dd>
    </div>
  );
}

/** Cross-type reassignment facts on either side of the move, plus recording a received upgrade difference. */
export default function ReassignmentSummaryCard({ reservationId, reservationStatus, reassignment, canRecordPayment, onRecorded }) {
  const [open, setOpen] = useState(false);
  const [method, setMethod] = useState('');
  const [reference, setReference] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!reassignment) return null;

  const r = reassignment;
  const isReplacement = r.role === 'replacement';
  const difference = r.difference;
  const outstanding = Boolean(isReplacement && difference && !difference.paid && reservationStatus !== 'cancelled');

  const openModal = () => {
    setMethod(difference?.agreedMethod || '');
    setReference('');
    setError('');
    setOpen(true);
  };
  const submit = async () => {
    if (!method || busy) return;
    setBusy(true);
    setError('');
    try {
      await opsWriteAPI.markRebookDifferencePaid(reservationId, { method, reference: reference.trim() || null });
      setOpen(false);
      await onRecorded?.();
    } catch (err) {
      setError(err?.response?.data?.message || 'Could not record the payment. Nothing was changed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <OpsSurface className="ops-rd-surface" data-testid="reassignment-summary">
      <OpsSurfaceHeader className="ops-rd-surface__head">
        <OpsSurfaceTitle className="ops-rd-surface__title">Reassignment</OpsSurfaceTitle>
        {outstanding && canRecordPayment ? (
          <div className="ops-rd-actions">
            <OpsButton variant="secondary" onClick={openModal}>Mark difference as paid</OpsButton>
          </div>
        ) : null}
      </OpsSurfaceHeader>
      <p>
        {isReplacement ? 'Replacement for ' : 'Moved to '}
        <Link to={`/ops/reservations/${isReplacement ? r.originalBookingId : r.replacementBookingId}`}>
          {isReplacement ? 'original reservation' : 'replacement reservation'}
        </Link>
        {isReplacement ? '. Original payments and payment history stay on the original reservation.' : '. Payments remain on this reservation.'}
      </p>
      {outstanding ? (
        <OpsBanner
          tone="warning"
          title={`Upgrade difference outstanding: ${formatMoneyFromCents(difference.outstandingCents)} via ${METHOD_LABELS[difference.agreedMethod] || 'manual payment'}.`}
        />
      ) : null}
      <dl className="ops-rd-facts">
        <Fact label="Settlement">{SETTLEMENT_LABELS[r.settlementType] || r.settlementType || '—'}</Fact>
        {r.originalPriceCents != null ? <Fact label="Original booking price">{formatMoneyFromCents(r.originalPriceCents)}</Fact> : null}
        {r.destinationPriceCents != null ? <Fact label="Destination price">{formatMoneyFromCents(r.destinationPriceCents)}</Fact> : null}
        {r.differenceCents != null ? <Fact label="Difference">{signedMoney(r.differenceCents)}</Fact> : null}
        {r.waivedUpgradeCents ? <Fact label="Waived (complimentary)">{formatMoneyFromCents(r.waivedUpgradeCents)}</Fact> : null}
        {r.notRefundedCents ? <Fact label="Paid above new price (not refunded)">{formatMoneyFromCents(r.notRefundedCents)}</Fact> : null}
        {r.transferredValueCents != null ? <Fact label="Paid value carried over">{formatMoneyFromCents(r.transferredValueCents)}</Fact> : null}
        {r.newTotalCents != null ? <Fact label="New reservation total">{formatMoneyFromCents(r.newTotalCents)}</Fact> : null}
        {isReplacement && difference ? (
          <Fact label="Upgrade difference">
            {difference.paid
              ? `${formatMoneyFromCents(difference.amountCents)} paid via ${METHOD_LABELS[difference.paidMethod] || difference.paidMethod}`
              : `${formatMoneyFromCents(difference.amountCents)} outstanding`}
          </Fact>
        ) : null}
      </dl>
      <OpsModal
        open={open}
        onClose={() => { if (!busy) setOpen(false); }}
        dismissible={!busy}
        title="Mark upgrade difference as paid"
        description={difference ? `Record that ${formatMoneyFromCents(difference.amountCents)} was received. This adds a payment to this reservation; nothing is charged.` : ''}
        footer={<>
          <OpsButton variant="secondary" disabled={busy} onClick={() => setOpen(false)}>Cancel</OpsButton>
          <OpsButton disabled={!method || busy} loading={busy} onClick={submit}>Record payment</OpsButton>
        </>}
      >
        <div className="ops-rd-modal-stack">
          <OpsSelect label="Received via" value={method} disabled={busy} onChange={event => setMethod(event.target.value)}>
            <option value="">Choose method</option>
            <option value="bank_transfer">Bank transfer</option>
            <option value="revolut">Revolut</option>
          </OpsSelect>
          <OpsTextField label="Reference (optional)" value={reference} maxLength={200} disabled={busy}
            onChange={event => setReference(event.target.value)} />
          {error ? <OpsBanner tone="danger" body={error} /> : null}
        </div>
      </OpsModal>
    </OpsSurface>
  );
}
