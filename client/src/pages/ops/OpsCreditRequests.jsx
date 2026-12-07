import { useCallback, useEffect, useState } from 'react';
import api from '../../services/api';

function authHeaders() {
  const token = localStorage.getItem('adminToken');
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function fmtEuro(cents) {
  return `€${(Number(cents || 0) / 100).toFixed(2)}`;
}

export default function OpsCreditRequests() {
  const [items, setItems] = useState([]);
  const [pendingCount, setPendingCount] = useState(0);
  const [selected, setSelected] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);

  const loadList = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.get('/ops/reservations/credit-requests', { params: { status: 'pending' }, headers: authHeaders() });
      const data = res.data?.data || {};
      setItems(data.items || []);
      setPendingCount(data.pendingCount || 0);
    } catch (err) {
      setError(err?.response?.status === 404 ? 'Credit requests are not enabled.' : 'Could not load credit requests.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadList();
  }, [loadList]);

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

  const act = async (action) => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      await api.post(`/ops/reservations/credit-requests/${selected.id}/${action}`, {}, { headers: authHeaders() });
      setSelected(null);
      await loadList();
    } catch (err) {
      setError(err?.response?.data?.code === 'NOT_ELIGIBLE'
        ? 'Reservation is no longer eligible.'
        : 'Action failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="mx-auto w-full max-w-5xl px-4 py-8 md:py-12">
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-xl font-semibold text-stone-900 md:text-2xl">Credit Requests</h1>
        <span className="rounded-full bg-stone-100 px-3 py-1 text-sm text-stone-700" data-testid="credit-pending-count">
          {pendingCount} pending
        </span>
      </div>

      {error && <p className="mt-4 text-red-700">{error}</p>}
      {loading && <p className="mt-6 text-stone-500">Loading…</p>}

      {!loading && items.length === 0 && <p className="mt-6 text-stone-500">No pending requests.</p>}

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
                  {item.destinationKey || 'stay'} · {item.reasonCode || 'no reason'}
                </span>
                <span className="text-xs text-stone-500">{item.status}</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {selected && (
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
          <div className="mt-5 flex flex-col gap-2 sm:flex-row">
            <button
              type="button"
              disabled={busy || !selected.eligibility?.eligible}
              onClick={() => act('approve')}
              className="inline-flex justify-center rounded-md bg-stone-900 px-6 py-2.5 font-medium text-white hover:bg-stone-800 disabled:opacity-50"
              data-testid="credit-approve"
            >
              Approve
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => act('deny')}
              className="inline-flex justify-center rounded-md border border-stone-300 px-6 py-2.5 font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-50"
              data-testid="credit-deny"
            >
              Deny
            </button>
          </div>
        </div>
      )}
    </main>
  );
}
