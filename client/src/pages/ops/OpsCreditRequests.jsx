import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import api from '../../services/api';

function authHeaders() {
  const token = localStorage.getItem('adminToken');
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function fmtEuro(cents) {
  return `€${(Number(cents || 0) / 100).toFixed(2)}`;
}

function fmtDate(value) {
  if (!value) return '—';
  return String(value).slice(0, 19).replace('T', ' ');
}

function fmtDay(value) {
  if (!value) return '—';
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(`${String(value).slice(0, 10)}T00:00:00Z`));
}

function fmtRange(range) {
  return range ? `${fmtDay(range.checkIn)} – ${fmtDay(range.checkOut)}` : '—';
}

const TYPE_LABEL = { credit: 'Credit', date_change: 'Date change' };

const STATUS_FILTERS = [
  { value: 'actionable', label: 'Actionable' },
  { value: 'pending', label: 'Pending' },
  { value: 'processing', label: 'Processing' },
  { value: 'needs_review', label: 'Needs review' },
  { value: 'all', label: 'All' }
];

export default function OpsCreditRequests() {
  const [items, setItems] = useState([]);
  const [statusFilter, setStatusFilter] = useState('actionable');
  const [counts, setCounts] = useState({ pending: 0, processing: 0, needsReview: 0 });
  const [selected, setSelected] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [kept, setKept] = useState(null);
  const [searchParams] = useSearchParams();
  const deepLinkId = searchParams.get('requestId');

  const loadList = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.get('/ops/reservations/credit-requests', {
        params: { status: statusFilter },
        headers: authHeaders()
      });
      const data = res.data?.data || {};
      setItems(data.items || []);
      setCounts({
        pending: data.pendingCount || 0,
        processing: data.processingCount || 0,
        needsReview: data.needsReviewCount || 0
      });
    } catch (err) {
      setError(err?.response?.status === 404 ? 'Credit requests are not enabled.' : 'Could not load credit requests.');
    } finally {
      setLoading(false);
    }
  }, [statusFilter]);

  useEffect(() => {
    loadList();
  }, [loadList]);

  // Winter choice: guests who confirmed they keep their booking (404 when off).
  useEffect(() => {
    api.get('/ops/reservations/winter-acknowledgements', { headers: authHeaders() })
      .then((res) => setKept(res.data?.data?.items || []))
      .catch(() => setKept(null));
  }, []);

  const openDetail = async (id) => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.get(`/ops/reservations/credit-requests/${id}`, { headers: authHeaders() });
      setSelected(res.data?.data || null);
    } catch {
      setError('Could not load request.');
    } finally {
      setBusy(false);
    }
  };

  // OPS alert links open the request directly.
  useEffect(() => {
    if (deepLinkId) openDetail(deepLinkId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deepLinkId]);

  const act = async (action) => {
    if (!selected || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.post(`/ops/reservations/credit-requests/${selected.id}/${action}`, {}, { headers: authHeaders() });
      setSelected(null);
      await loadList();
    } catch (err) {
      const code = err?.response?.data?.code;
      if (code === 'DATES_UNAVAILABLE') setError('The requested dates are no longer available. Nothing was changed. Deny the request or contact the guest.');
      else if (code === 'NOT_ELIGIBLE') setError('Reservation is no longer eligible.');
      else if (code === 'LEASE_ACTIVE') setError('Another worker is still processing this request. Wait for its lease to expire.');
      else if (code === 'NEW_CREDIT_BELOW_MINIMUM') setError('New credit is below the €100 issuance minimum. Review and deny, or wait for the guest to pay more.');
      else if (code === 'CANCELLED_BY_OTHER_FLOW') setError('The reservation was already cancelled outside this flow. Review manually.');
      else if (code === 'INVOICE_NEUTRALIZATION_FAILED') setError('Stripe invoice neutralization failed. The request is parked for review.');
      else if (code === 'CONCURRENT_INSTALLMENT_PAYMENT') setError('An installment was paid concurrently. The request is parked for review.');
      else setError('Action failed.');
    } finally {
      setBusy(false);
    }
  };

  const leaseActive = (request) =>
    request?.status === 'processing' &&
    request.processing?.leaseExpiresAt &&
    new Date(request.processing.leaseExpiresAt) > new Date();

  return (
    <main className="mx-auto w-full max-w-5xl px-4 py-8 md:py-12">
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-xl font-semibold text-stone-900 md:text-2xl">Guest requests</h1>
        <span className="rounded-full bg-stone-100 px-3 py-1 text-sm text-stone-700" data-testid="credit-pending-count">
          {counts.pending} pending · {counts.processing} processing · {counts.needsReview} review
        </span>
      </div>

      <div className="mt-4 flex flex-wrap gap-2">
        {STATUS_FILTERS.map((filter) => (
          <button
            key={filter.value}
            type="button"
            onClick={() => setStatusFilter(filter.value)}
            className={`rounded-md px-3 py-1.5 text-sm ${
              statusFilter === filter.value
                ? 'bg-stone-900 text-white'
                : 'border border-stone-300 text-stone-700 hover:bg-stone-50'
            }`}
            data-testid={`credit-filter-${filter.value}`}
          >
            {filter.label}
          </button>
        ))}
      </div>

      {error && <p className="mt-4 text-red-700">{error}</p>}
      {loading && <p className="mt-6 text-stone-500">Loading…</p>}

      {!loading && items.length === 0 && <p className="mt-6 text-stone-500">No requests in this view.</p>}

      {!loading && items.length > 0 && (
        <ul className="mt-6 divide-y divide-stone-200 rounded-lg border border-stone-200 bg-white">
          {items.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                onClick={() => openDetail(item.id)}
                className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left hover:bg-stone-50"
              >
                <span className="text-sm text-stone-800">
                  <span className="mr-2 rounded bg-stone-100 px-2 py-0.5 text-xs font-medium text-stone-700" data-testid="request-type">
                    {TYPE_LABEL[item.requestType] || 'Credit'}{item.origin === 'winter_choice' ? ' · winter' : ''}
                  </span>
                  {item.guestName || item.destinationKey || 'stay'} · {fmtRange(item.stay)}
                  {item.requestedDates ? <span className="ml-1">→ {fmtRange(item.requestedDates)}</span> : null}
                  {item.approvedAmounts ? (
                    <span className="ml-2 text-xs text-stone-500">
                      approved {fmtEuro(item.approvedAmounts.newCreditCents)} new +{' '}
                      {fmtEuro(item.approvedAmounts.restorationCents)} restored
                    </span>
                  ) : null}
                  {item.blockedCode ? (
                    <span className="ml-2 rounded bg-amber-100 px-2 py-0.5 text-xs text-amber-800">
                      {item.blockedCode}
                    </span>
                  ) : null}
                </span>
                <span className="text-xs text-stone-500">
                  {item.status}
                  {item.executionPhase && item.status === 'processing' ? ` · ${item.executionPhase}` : ''}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {selected && selected.requestType === 'date_change' && (
        <div className="mt-8 rounded-lg border border-stone-200 bg-white p-4 md:p-6" data-testid="date-change-detail">
          <h2 className="text-lg font-semibold text-stone-900">Date change request</h2>
          <dl className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div><dt className="text-xs text-stone-500">Status</dt><dd className="text-sm text-stone-900">{selected.status}</dd></div>
            <div><dt className="text-xs text-stone-500">Guest</dt><dd className="text-sm text-stone-900">{selected.booking?.guestName || '—'}</dd></div>
            <div><dt className="text-xs text-stone-500">Accommodation</dt><dd className="text-sm text-stone-900">{selected.dateChange?.propertyName || '—'}</dd></div>
            <div><dt className="text-xs text-stone-500">Reservation status</dt><dd className="text-sm text-stone-900">{selected.booking?.status || '—'}</dd></div>
            <div><dt className="text-xs text-stone-500">Old dates</dt><dd className="text-sm text-stone-900" data-testid="date-change-old">{fmtRange(selected.dateChange?.oldDates)}</dd></div>
            <div><dt className="text-xs text-stone-500">New dates</dt><dd className="text-sm font-semibold text-stone-900" data-testid="date-change-new">{fmtRange(selected.dateChange?.newDates)}</dd></div>
            <div><dt className="text-xs text-stone-500">Booking total</dt><dd className="text-sm text-stone-900" data-testid="date-change-total">{selected.dateChange?.bookingTotalCents != null ? fmtEuro(selected.dateChange.bookingTotalCents) : 'Unknown'}</dd></div>
            <div><dt className="text-xs text-stone-500">Paid so far</dt><dd className="text-sm text-stone-900" data-testid="date-change-paid">{selected.dateChange?.paidSoFarCents != null ? fmtEuro(selected.dateChange.paidSoFarCents) : 'Unknown'}</dd></div>
            <div>
              <dt className="text-xs text-stone-500">Current price of new dates (information only)</dt>
              <dd className="text-sm text-stone-900" data-testid="date-change-price">{selected.dateChange?.newDatesPriceCents != null ? fmtEuro(selected.dateChange.newDatesPriceCents) : '—'}</dd>
            </div>
          </dl>
          <p className="mt-3 text-sm text-stone-600">No extra charge and no refund: the booking total stays the same.</p>
          {selected.status === 'pending' && selected.dateChange?.availableNow === false && (
            <p className="mt-3 rounded-md bg-amber-50 p-3 text-sm text-amber-900" data-testid="date-change-unavailable">
              The new dates are no longer available. Accepting will change nothing.
            </p>
          )}
          {selected.decisionNotification?.status && (
            <p className="mt-3 text-sm text-stone-600">Guest email: {selected.decisionNotification.status}</p>
          )}
          <div className="mt-5 flex flex-col gap-2 sm:flex-row">
            <button type="button" disabled={busy || selected.status !== 'pending'} onClick={() => act('approve')} className="inline-flex justify-center rounded-md bg-stone-900 px-6 py-2.5 font-medium text-white hover:bg-stone-800 disabled:opacity-50" data-testid="date-change-accept">
              Accept new dates
            </button>
            <button type="button" disabled={busy || selected.status !== 'pending'} onClick={() => act('deny')} className="inline-flex justify-center rounded-md border border-stone-300 px-6 py-2.5 font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-50" data-testid="date-change-deny">
              Deny
            </button>
          </div>
        </div>
      )}

      {selected && selected.requestType !== 'date_change' && (
        <div className="mt-8 rounded-lg border border-stone-200 bg-white p-4 md:p-6" data-testid="credit-request-detail">
          <h2 className="text-lg font-semibold text-stone-900">Request detail</h2>
          <dl className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div><dt className="text-xs text-stone-500">Status</dt><dd className="text-sm text-stone-900">{selected.status}</dd></div>
            <div><dt className="text-xs text-stone-500">Guest</dt><dd className="text-sm text-stone-900">{selected.booking?.guestName || '—'}</dd></div>
            <div><dt className="text-xs text-stone-500">Stay</dt><dd className="text-sm text-stone-900">{selected.booking?.checkIn?.slice?.(0, 10)} – {selected.booking?.checkOut?.slice?.(0, 10)}</dd></div>
            <div><dt className="text-xs text-stone-500">Reservation status</dt><dd className="text-sm text-stone-900">{selected.booking?.status}</dd></div>
            <div><dt className="text-xs text-stone-500">New credit</dt><dd className="text-sm text-stone-900">{fmtEuro(selected.recoverable?.newCreditCents)}</dd></div>
            <div><dt className="text-xs text-stone-500">Restoration</dt><dd className="text-sm text-stone-900">{fmtEuro(selected.recoverable?.restorationCents)}</dd></div>
            <div><dt className="text-xs text-stone-500">Total recoverable</dt><dd className="text-sm font-semibold text-stone-900">{fmtEuro(selected.recoverable?.totalRecoverableCents)}</dd></div>
            <div><dt className="text-xs text-stone-500">Eligibility</dt><dd className="text-sm text-stone-900">{selected.eligibility?.eligible ? 'Eligible' : 'Not eligible'}</dd></div>
          </dl>

          {selected.approvedAmounts && (
            <div className="mt-4 rounded-md bg-stone-50 p-3" data-testid="credit-approved-amounts">
              <p className="text-xs font-medium text-stone-700">Persisted approval decision</p>
              <p className="mt-1 text-sm text-stone-900">
                New credit {fmtEuro(selected.approvedAmounts.newCreditCents)} · restored{' '}
                {fmtEuro(selected.approvedAmounts.restorationCents)} · total{' '}
                {fmtEuro(selected.approvedAmounts.totalRecoverableCents)}
              </p>
            </div>
          )}

          {selected.execution?.blockedCode && (
            <div className="mt-4 rounded-md bg-amber-50 p-3" data-testid="credit-blocked-reason">
              <p className="text-xs font-medium text-amber-800">Parked for review</p>
              <p className="mt-1 text-sm text-amber-900">{selected.execution.blockedCode}</p>
            </div>
          )}

          {selected.status === 'processing' && (
            <div className="mt-4 rounded-md bg-stone-50 p-3" data-testid="credit-lease-info">
              <p className="text-xs font-medium text-stone-700">Processing lease</p>
              <p className="mt-1 text-sm text-stone-900">
                owner {selected.processing?.owner || '—'} · fence {selected.processing?.fence ?? '—'} · expires{' '}
                {fmtDate(selected.processing?.leaseExpiresAt)}
              </p>
            </div>
          )}

          {selected.execution?.compensationVoucherCode && (
            <div className="mt-4 rounded-md bg-stone-50 p-3" data-testid="credit-voucher-code">
              <p className="text-xs font-medium text-stone-700">Issued credit code</p>
              <p className="mt-1 font-mono text-sm text-stone-900">{selected.execution.compensationVoucherCode}</p>
            </div>
          )}

          {selected.execution?.notification && (
            <div className="mt-4 rounded-md bg-stone-50 p-3" data-testid="credit-notification-state">
              <p className="text-xs font-medium text-stone-700">Guest notification</p>
              <p className="mt-1 text-sm text-stone-900">
                {selected.execution.notification.status === 'sent'
                  ? `Sent ${fmtDate(selected.execution.notification.sentAt)}`
                  : selected.execution.notification.status === 'ambiguous'
                    ? 'Ambiguous delivery — manual review required (not auto-resent)'
                    : selected.execution.notification.status === 'sending'
                      ? 'Sending…'
                      : 'Pending (recoverable)'}
              </p>
            </div>
          )}

          <div className="mt-5 flex flex-col gap-2 sm:flex-row">
            {selected.status === 'processing' && (
              <button
                type="button"
                disabled={busy || leaseActive(selected)}
                onClick={() => act('recover')}
                className="inline-flex justify-center rounded-md bg-stone-700 px-6 py-2.5 font-medium text-white hover:bg-stone-600 disabled:opacity-50"
                data-testid="credit-recover"
              >
                Recover expired lease
              </button>
            )}
            <button
              type="button"
              disabled={busy || !['pending', 'processing', 'needs_review'].includes(selected.status)}
              onClick={() => act('approve')}
              className="inline-flex justify-center rounded-md bg-stone-900 px-6 py-2.5 font-medium text-white hover:bg-stone-800 disabled:opacity-50"
              data-testid="credit-approve"
            >
              Approve
            </button>
            <button
              type="button"
              disabled={busy || selected.status !== 'pending'}
              onClick={() => act('deny')}
              className="inline-flex justify-center rounded-md border border-stone-300 px-6 py-2.5 font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-50"
              data-testid="credit-deny"
            >
              Deny
            </button>
          </div>
        </div>
      )}
      {kept && (
        <section className="mt-10" data-testid="winter-kept-list">
          <h2 className="text-lg font-semibold text-stone-900">Kept winter bookings</h2>
          <p className="mt-1 text-sm text-stone-500">Guests who confirmed they understand the winter conditions and keep their booking.</p>
          {kept.length === 0 ? (
            <p className="mt-3 text-sm text-stone-500">None yet.</p>
          ) : (
            <ul className="mt-3 divide-y divide-stone-200 rounded-lg border border-stone-200 bg-white">
              {kept.map((row) => (
                <li key={row.bookingId} className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <span className="text-sm text-stone-800">
                    {row.guestName || 'Guest'} · {row.wholeValley ? 'Whole Valley' : row.propertyName || 'Valley'} · {fmtRange(row)}
                  </span>
                  <span className="text-xs text-stone-500">
                    confirmed {new Date(row.acknowledgedAt).toLocaleString('en-GB', { timeZone: 'Europe/Sofia', dateStyle: 'medium', timeStyle: 'short' })} · text v{row.textVersion} · {String(row.locale).toUpperCase()}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </main>
  );
}
