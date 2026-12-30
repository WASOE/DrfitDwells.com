import { useEffect, useRef, useState } from 'react';
import { opsReadAPI, opsWriteAPI } from '../../../services/opsApi';
import { formatMoneyFromCents } from '../../../utils/formatMoney';
import OpsModal from '../../../ops/primitives/OpsModal';
import OpsButton from '../../../ops/primitives/OpsButton';
import OpsTextField from '../../../ops/primitives/OpsTextField';
import OpsSelect from '../../../ops/primitives/OpsSelect';
import OpsCheckbox from '../../../ops/primitives/OpsCheckbox';
import OpsBanner from '../../../ops/primitives/OpsBanner';
import OpsLoadingState from '../../../ops/primitives/OpsLoadingState';

export const UPGRADE_SETTLEMENT_OPTIONS = [
  { value: 'bank_transfer', label: 'Bank transfer (guest pays the difference)' },
  { value: 'revolut', label: 'Revolut (guest pays the difference)' },
  { value: 'complimentary', label: 'Complimentary upgrade (no extra payment)' }
];

export function reassignmentError(error) {
  const payload = error?.response?.data;
  const code = payload?.details?.code;
  const messages = {
    REBOOK_DISABLED: 'Reassignment is temporarily disabled. No change was made.',
    HARD_CONFLICTS: 'This destination is no longer available. Refresh before starting another change.',
    TARGET_CAPACITY: 'This destination cannot accommodate the reservation guests.',
    SOURCE_OWNERSHIP_CONFLICT: 'Another change owns this reservation. Review its history before retrying.',
    NEEDS_RECONCILIATION: 'This change needs reconciliation. Do not start another reassignment; contact an administrator.',
    PAYMENT_EVIDENCE_AMBIGUOUS: 'Financial evidence cannot be verified. Reassignment is blocked.',
    DOWNGRADE_ACK_REQUIRED: 'The destination price changed. Refresh and review the price difference.',
    EXTERNAL_HOLD_ACK_REQUIRED: 'An external hold requires explicit acknowledgement.',
    UPGRADE_WAIVER_REQUIRED: 'The destination price changed. Refresh and review the price difference.',
    PRICE_DIFFERENCE_CHANGED: 'The destination price changed. Refresh and review the price difference.',
    UPGRADE_SETTLEMENT_NOT_APPLICABLE: 'The destination price changed. Refresh and review the price difference.',
    DOWNGRADE_NOT_APPLICABLE: 'The destination price changed. Refresh and review the price difference.',
    REASSIGNMENT_DIFFERENCE_OUTSTANDING: 'Mark the outstanding upgrade difference as paid before reassigning this reservation again.',
    SPLIT_PAYMENT_OPEN: 'This reservation still has unpaid instalments. Reassign it after they are settled.',
    STAY_CHANGE_IDEMPOTENCY_INDEX_MISSING: 'Reassignment is unavailable: the required inventory configuration needs administrator review.'
  };
  if (error?.response?.status === 403) return 'You do not have permission to reassign reservations.';
  return messages[code] || payload?.message || 'The result is uncertain. Retry only this same change or contact an administrator.';
}

function signedMoney(cents) {
  if (!cents) return formatMoneyFromCents(0);
  return `${cents > 0 ? '+' : '-'}${formatMoneyFromCents(Math.abs(cents))}`;
}

/** Settlement fields for the REBOOK command; amounts are exactly what OPS saw. */
export function settlementPayload(candidate, upgradeSettlement) {
  const diff = candidate.differenceCents || 0;
  if (diff > 0 && upgradeSettlement === 'complimentary') {
    return { upgradeSettlement, waiveUpgradeCents: diff };
  }
  if (diff > 0) return { upgradeSettlement, additionalChargeCents: diff };
  if (diff < 0) return { downgradeDifferenceCents: -diff };
  return {};
}

export default function ReassignReservationDialog({ open, reservationId, sourceLabel, onClose, onSuccess }) {
  const [preview, setPreview] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [upgradeSettlement, setUpgradeSettlement] = useState('');
  const [ackHold, setAckHold] = useState(false);
  const [ackDowngrade, setAckDowngrade] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const intent = useRef(null);
  const busyRef = useRef(false);

  useEffect(() => {
    if (!open) return undefined;
    let active = true;
    setLoading(true);
    setPreview(null);
    setError('');
    setSearch('');
    setSelectedId('');
    setUpgradeSettlement('');
    setAckHold(false);
    setAckDowngrade(false);
    setConfirmed(false);
    setAttempted(false);
    intent.current = null;
    opsReadAPI.rebookCandidates(reservationId).then(response => {
      if (active) setPreview(response.data.data);
    }).catch(err => {
      if (active) setError(reassignmentError(err));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [open, reservationId]);

  const selected = preview?.candidates.find(candidate => candidate.id === selectedId);
  const diff = selected?.differenceCents || 0;
  const options = (preview?.candidates || []).filter(candidate =>
    candidate.id === selectedId || candidate.label.toLocaleLowerCase().includes(search.toLocaleLowerCase())
  );
  const canSubmit = !loading && !busy && selected && confirmed &&
    (!selected.externalHoldWarning || ackHold) &&
    (diff <= 0 || Boolean(upgradeSettlement)) &&
    (diff >= 0 || ackDowngrade);
  const close = () => { if (!busyRef.current) onClose(); };
  const submit = async () => {
    if (!canSubmit || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    if (!intent.current) {
      intent.current = {
        idempotencyKey: `ops_rebook_${crypto.randomUUID()}`,
        ...(selected.targetCabinId
          ? { targetCabinId: selected.targetCabinId }
          : { targetCabinTypeId: selected.targetCabinTypeId, targetUnitId: selected.targetUnitId }),
        ...settlementPayload(selected, upgradeSettlement),
        acceptExternalHoldWarnings: Boolean(selected.externalHoldWarning && ackHold),
        reason: 'ops_reassign'
      };
    }
    setAttempted(true);
    try {
      const response = await opsWriteAPI.rebookReservation(reservationId, intent.current);
      const result = response.data?.data;
      if (result?.status !== 'completed' || !result.targetBookingId) {
        setError('Reassignment has not completed. Do not start another change; review the reservation with an administrator.');
        return;
      }
      await onSuccess({ ...result, destinationLabel: selected.label });
      onClose();
    } catch (err) {
      setError(reassignmentError(err));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const locked = busy || attempted;

  return (
    <OpsModal
      open={open}
      onClose={close}
      dismissible={!busy}
      title="Reassign reservation"
      description="Move this reservation to another accommodation type for the same guests and dates. Original payments and payment history stay linked. No move or booking confirmation email is sent; scheduled guest messages continue for the new accommodation, including corrected arrival details if they were already sent."
      mobileSheet
      footer={<>
        <OpsButton variant="secondary" disabled={busy} onClick={close}>Cancel</OpsButton>
        <OpsButton disabled={!canSubmit} loading={busy} onClick={submit}>
          {attempted ? 'Retry same reassignment' : 'Confirm reassignment'}
        </OpsButton>
      </>}
    >
      <div className="ops-rd-modal-stack">
        <p>Current accommodation: <strong>{sourceLabel}</strong></p>
        {loading ? <OpsLoadingState label="Checking destinations for these dates" /> : null}
        {preview ? <>
          <p>Reservation dates: <strong>{preview.checkInDateOnly} to {preview.checkOutDateOnly}</strong></p>
          <p>{preview.adults} adults, {preview.children} children. Original booking price: <strong>{formatMoneyFromCents(preview.contractualTotalCents)}</strong>.
            {' '}Verified paid value: {formatMoneyFromCents(preview.transferableValueCents)}.</p>
          <OpsTextField label="Search accommodations" type="search" value={search}
            disabled={locked} onChange={event => setSearch(event.target.value)} />
          <OpsSelect label="Destination accommodation" value={selectedId} disabled={locked}
            onChange={event => {
              setSelectedId(event.target.value);
              setUpgradeSettlement(''); setAckHold(false); setAckDowngrade(false); setConfirmed(false);
            }}>
            <option value="">Select an available accommodation</option>
            {options.map(candidate => <option key={candidate.id} value={candidate.id}>
              {candidate.label} - {formatMoneyFromCents(candidate.canonicalTargetQuoteCents)}
              {candidate.differenceCents ? ` (${signedMoney(candidate.differenceCents)})` : ''}
            </option>)}
          </OpsSelect>
          {!preview.candidates.length ? <p>No other accommodation is available for these dates and guests.</p> : null}
          {selected ? <>
            <dl className="ops-rd-facts" data-testid="reassign-price-summary">
              <div className="ops-rd-fact"><dt className="ops-rd-fact__label">Original booking price</dt>
                <dd className="ops-rd-fact__value ops-rd-fact__value--numeric">{formatMoneyFromCents(preview.contractualTotalCents)}</dd></div>
              <div className="ops-rd-fact"><dt className="ops-rd-fact__label">Destination price</dt>
                <dd className="ops-rd-fact__value ops-rd-fact__value--numeric">{formatMoneyFromCents(selected.canonicalTargetQuoteCents)}</dd></div>
              <div className="ops-rd-fact"><dt className="ops-rd-fact__label">Difference</dt>
                <dd className="ops-rd-fact__value ops-rd-fact__value--numeric">{signedMoney(diff)}</dd></div>
              <div className="ops-rd-fact"><dt className="ops-rd-fact__label">Capacity</dt>
                <dd className="ops-rd-fact__value ops-rd-fact__value--numeric">{selected.capacity}</dd></div>
            </dl>
            {diff > 0 ? <>
              <OpsSelect label="How is the upgrade difference settled?" value={upgradeSettlement} disabled={locked}
                onChange={event => setUpgradeSettlement(event.target.value)}>
                <option value="">Choose settlement</option>
                {UPGRADE_SETTLEMENT_OPTIONS.map(option =>
                  <option key={option.value} value={option.value}>{option.label}</option>)}
              </OpsSelect>
              {upgradeSettlement && upgradeSettlement !== 'complimentary' ? <p>
                {formatMoneyFromCents(diff)} will be outstanding on the new reservation until you mark it as paid.
                No card is charged.
              </p> : null}
              {upgradeSettlement === 'complimentary' ? <p>
                {formatMoneyFromCents(diff)} is waived. No additional payment will be collected.
              </p> : null}
            </> : null}
            {diff < 0 ? <OpsCheckbox
              label={`The destination is ${formatMoneyFromCents(-diff)} cheaper. I understand this difference is not refunded automatically.`}
              checked={ackDowngrade} disabled={locked} onChange={event => setAckDowngrade(event.target.checked)} /> : null}
            {selected.externalHoldWarning ? <OpsCheckbox
              label="I acknowledge the external channel hold for these dates. This does not override internal inventory conflicts."
              checked={ackHold} disabled={locked} onChange={event => setAckHold(event.target.checked)} /> : null}
            <OpsCheckbox label={`Confirm reassignment to ${selected.label} for ${preview.checkInDateOnly} to ${preview.checkOutDateOnly}.`}
              checked={confirmed} disabled={locked} onChange={event => setConfirmed(event.target.checked)} />
            <p>Availability and price are checked again on confirmation. The original reservation keeps its payments and links to its replacement.</p>
          </> : null}
        </> : null}
        {error ? <OpsBanner tone="danger" body={error} /> : null}
      </div>
    </OpsModal>
  );
}
