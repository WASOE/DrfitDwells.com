import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import api from '../../services/api';

/* Guest requests (approved OPS design): one list for date changes and credit,
 * one request screen with accept / deny. Problem cases keep their recovery and
 * review information. */

const INK = '#1f2623';
const MUTED = '#56615a';
const LINE = '#dde2de';
const focusRing = 'focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[#81887a]';

function authHeaders() {
  const token = localStorage.getItem('adminToken');
  return token ? { Authorization: `Bearer ${token}` } : {};
}

const euroWhole = (cents) => {
  const v = Number(cents || 0) / 100;
  return `€${Number.isInteger(v) ? v : v.toFixed(2)}`;
};
const fmtEuro = (cents) => (cents == null ? 'Unknown' : euroWhole(cents));

const day = (v) => String(v).slice(0, 10);
const utc = (v) => new Date(`${day(v)}T00:00:00Z`);
const fmt = (v, options) => new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' }).format(utc(v));

/** "15 to 17 Jan" / "30 Jan to 1 Feb" */
function shortRange(range) {
  if (!range?.checkIn || !range?.checkOut) return '—';
  const same = day(range.checkIn).slice(0, 7) === day(range.checkOut).slice(0, 7);
  const a = same ? fmt(range.checkIn, { day: 'numeric' }) : fmt(range.checkIn, { day: 'numeric', month: 'short' });
  return `${a} to ${fmt(range.checkOut, { day: 'numeric', month: 'short' })}`;
}
/** "Fri 15 to Sun 17 Jan" */
function weekdayRange(range) {
  if (!range?.checkIn || !range?.checkOut) return '—';
  const same = day(range.checkIn).slice(0, 7) === day(range.checkOut).slice(0, 7);
  const a = `${fmt(range.checkIn, { weekday: 'short' })} ${fmt(range.checkIn, same ? { day: 'numeric' } : { day: 'numeric', month: 'short' })}`;
  return `${a} to ${fmt(range.checkOut, { weekday: 'short' })} ${fmt(range.checkOut, { day: 'numeric', month: 'short' })}`;
}

function asked(at) {
  if (!at) return '';
  const minutes = Math.round((Date.now() - new Date(at).getTime()) / 60000);
  const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  if (Math.abs(minutes) < 60) return `asked ${rtf.format(-minutes, 'minute')}`;
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 48) return `asked ${rtf.format(-hours, 'hour')}`;
  return `asked ${rtf.format(-Math.round(hours / 24), 'day')}`;
}

const STATUS_NOTE = { processing: 'processing', needs_review: 'needs review', approved: 'accepted', denied: 'denied', withdrawn: 'withdrawn', expired: 'expired' };
const nightsLabel = (n) => (n == null ? '' : `${n} night${n === 1 ? '' : 's'}`);

function Chevron({ back = false }) {
  return (
    <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke={INK} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
      <path d={back ? 'M13 4l-6 6 6 6' : 'M7 4l6 6-6 6'} />
    </svg>
  );
}

function Check() {
  return (
    <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke={INK} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 10.5l4 4 8-9" /></svg>
  );
}

function rowTitle(item) {
  const name = item.guestFirstName || item.guestName || 'Guest';
  return item.requestType === 'date_change' ? `${name} wants other dates` : `${name} wants credit`;
}

function rowLine(item) {
  if (item.requestType === 'date_change') return `${shortRange(item.stay)} becomes ${shortRange(item.requestedDates)}`;
  return item.creditCents != null
    ? `${euroWhole(item.creditCents)} for the stay on ${shortRange(item.stay)}`
    : `Credit for the stay on ${shortRange(item.stay)}`;
}

/* ---------- list ---------- */

function RequestList({ items, kept, waiting, showAnswered, setShowAnswered, open, loading }) {
  return (
    <div className="flex flex-col" data-testid="guest-requests-list">
      <div className="flex flex-col gap-1 px-5 pb-[18px] pt-[26px]">
        <h1 className="m-0 text-[30px] font-bold tracking-[-0.01em]">Guest requests</h1>
        <p className="m-0 text-[16px]" style={{ color: MUTED }}>
          {waiting === 0 ? 'No guests are waiting for your answer' : `${waiting} guest${waiting === 1 ? ' is' : 's are'} waiting for your answer`}
        </p>
      </div>
      <div className="border-t" style={{ borderColor: LINE }}>
        {loading && <p className="m-0 px-5 py-4" style={{ color: MUTED }}>Loading…</p>}
        {!loading && items.length === 0 && <p className="m-0 border-b px-5 py-4" style={{ color: MUTED, borderColor: LINE }}>No requests here.</p>}
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => open(item.id)}
            className={`flex w-full items-center justify-between gap-3.5 border-b px-5 py-[18px] text-left hover:bg-[#f6f8f6] ${focusRing}`}
            style={{ borderColor: LINE, color: INK }}
            data-testid="request-row"
          >
            <span className="flex flex-col gap-1">
              <span className="text-[18px] font-semibold">{rowTitle(item)}</span>
              <span className="text-[16px]">{rowLine(item)}</span>
              <span className="text-[14px]" style={{ color: MUTED }}>
                {[item.propertyName, asked(item.requestedAt)].filter(Boolean).join(', ')}
                {item.status !== 'pending' && STATUS_NOTE[item.status] ? ` · ${STATUS_NOTE[item.status]}` : ''}
                {item.blockedCode ? ` · ${item.blockedCode}` : ''}
              </span>
            </span>
            <Chevron />
          </button>
        ))}
      </div>
      {kept && kept.length > 0 && (
        <div className="flex flex-col gap-3.5 px-5 pt-[34px]" data-testid="winter-kept-list">
          <h2 className="m-0 text-[19px] font-semibold">Keeping their winter booking</h2>
          {kept.map((row) => (
            <div key={row.bookingId} className="flex justify-between gap-3 text-[16px]">
              <span>{(row.guestName || 'Guest').split(' ')[0]}, {row.wholeValley ? 'the whole Valley' : row.propertyName || 'The Valley'}</span>
              <span style={{ color: MUTED }}>{shortRange(row)}</span>
            </div>
          ))}
        </div>
      )}
      <div className="px-5 pb-6 pt-8">
        <button type="button" onClick={() => setShowAnswered(!showAnswered)} className={`inline-flex min-h-[48px] items-center text-[16px] font-medium underline underline-offset-4 ${focusRing}`} data-testid="toggle-answered">
          {showAnswered ? 'Show open requests' : 'Show answered requests'}
        </button>
      </div>
    </div>
  );
}

/* ---------- request screens ---------- */

function Shell({ back, title, subtitle, children, actions, footer }) {
  return (
    <div className="flex min-h-full flex-col">
      <div className="flex items-center pl-2 pr-5 pt-2.5">
        <button type="button" onClick={back} className={`flex min-h-[48px] items-center gap-1.5 pl-1.5 pr-3 text-[16px] font-medium ${focusRing}`}>
          <Chevron back />Requests
        </button>
      </div>
      <div className="flex flex-col gap-1 px-5 pt-2.5">
        <h1 className="m-0 text-[30px] font-bold leading-[1.15] tracking-[-0.01em]">{title}</h1>
        {subtitle && <p className="m-0 text-[16px]" style={{ color: MUTED }}>{subtitle}</p>}
      </div>
      {children}
      {(actions || footer) && (
        <div className="mt-auto flex flex-col gap-2.5 px-5 pb-6 pt-4">
          {actions}
          {footer && <p className="m-0 text-center text-[14px]" style={{ color: MUTED }}>{footer}</p>}
        </div>
      )}
    </div>
  );
}

const acceptBtn = `min-h-[58px] rounded-[6px] bg-[#1f2623] text-[18px] font-semibold text-white disabled:opacity-50 ${focusRing}`;
const denyBtn = `min-h-[52px] rounded-[6px] border border-[#81887a] bg-white text-[17px] font-medium text-[#1f2623] disabled:opacity-50 ${focusRing}`;

function Box({ children }) {
  return <div className="mx-5 mt-6 flex flex-col gap-3.5 rounded-[6px] bg-[#eef1ee] p-5">{children}</div>;
}
function Field({ label, children, big = false }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-[15px] text-[#505a54]">{label}</span>
      <span className={big ? 'text-[25px] font-bold tracking-[-0.01em]' : 'text-[19px]'}>{children}</span>
    </div>
  );
}
function Line({ label, value, testId }) {
  return <div className="flex justify-between gap-4"><span>{label}</span><span data-testid={testId}>{value}</span></div>;
}
function Note({ tone = 'stone', title, children, testId }) {
  const cls = tone === 'amber' ? 'bg-amber-50 text-amber-900' : 'bg-[#eef1ee]';
  return (
    <div className={`mx-5 mt-4 rounded-[6px] p-3 text-[15px] ${cls}`} data-testid={testId}>
      {title && <p className="m-0 text-[13px] font-medium">{title}</p>}
      <div className="mt-0.5">{children}</div>
    </div>
  );
}

function DateChangeRequest({ r, back, act, busy }) {
  const d = r.dateChange || {};
  const name = d.guest?.firstName || r.booking?.guestName || 'The guest';
  const pending = r.status === 'pending';
  const total = d.bookingTotalCents;
  const newPrice = d.newDatesPriceCents;
  const givesUp = total != null && newPrice != null && newPrice > total ? newPrice - total : null;
  return (
    <Shell
      back={back}
      title={`${name} wants other dates`}
      subtitle={[d.propertyName, nightsLabel(d.nights)].filter(Boolean).join(', ')}
      actions={pending ? (
        <>
          <button type="button" className={acceptBtn} disabled={busy} onClick={() => act('approve')} data-testid="date-change-accept">Accept new dates</button>
          <button type="button" className={denyBtn} disabled={busy} onClick={() => act('deny')} data-testid="date-change-deny">Deny</button>
        </>
      ) : null}
      footer={pending ? `${name} gets an email either way.` : null}
    >
      <Box>
        <Field label="Now"><span data-testid="date-change-old">{weekdayRange(d.oldDates)}</span></Field>
        <Field label="New" big><span data-testid="date-change-new">{weekdayRange(d.newDates)}</span></Field>
        {pending && d.availableNow === true && (
          <p className="m-0 flex items-center gap-2 text-[16px] font-medium"><Check />These dates are still free</p>
        )}
        {pending && d.availableNow === false && (
          <p className="m-0 text-[16px] font-medium text-amber-900" data-testid="date-change-unavailable">
            The new dates are no longer available. Accepting will change nothing.
          </p>
        )}
        {!pending && <p className="m-0 text-[16px] font-medium">{STATUS_NOTE[r.status] ? `Request ${STATUS_NOTE[r.status]}` : r.status}</p>}
      </Box>
      <div className="flex flex-col gap-3.5 px-5 pt-6 text-[17px]">
        <Line label="Booking total" value={fmtEuro(total)} testId="date-change-total" />
        <Line label="Paid so far" value={fmtEuro(d.paidSoFarCents)} testId="date-change-paid" />
        <Line label="New dates cost today" value={fmtEuro(newPrice)} testId="date-change-price" />
        {givesUp != null && (
          <p className="m-0 border-t pt-3.5 text-[16px] leading-[1.5]" style={{ borderColor: LINE }} data-testid="date-change-gives-up">
            If you accept, {name} still pays {euroWhole(total)}. You give up {euroWhole(givesUp)}.
          </p>
        )}
      </div>
      {r.decisionNotification?.status && <Note title="Guest email">{r.decisionNotification.status}</Note>}
    </Shell>
  );
}

function CreditRequest({ r, back, act, busy }) {
  const name = r.booking?.guestFirstName || r.booking?.guestName || 'The guest';
  const leaseActive = r.status === 'processing' && r.processing?.leaseExpiresAt && new Date(r.processing.leaseExpiresAt) > new Date();
  const open = ['pending', 'processing', 'needs_review'].includes(r.status);
  const amount = r.approvedAmounts?.totalRecoverableCents ?? r.recoverable?.totalRecoverableCents;
  return (
    <Shell
      back={back}
      title={`${name} wants credit`}
      subtitle={[r.booking?.propertyName, nightsLabel(r.booking?.nights)].filter(Boolean).join(', ')}
      actions={open ? (
        <>
          {r.status === 'processing' && (
            <button type="button" className={denyBtn} disabled={busy || leaseActive} onClick={() => act('recover')} data-testid="credit-recover">Recover expired lease</button>
          )}
          <button type="button" className={acceptBtn} disabled={busy} onClick={() => act('approve')} data-testid="credit-approve">Approve credit</button>
          <button type="button" className={denyBtn} disabled={busy || r.status !== 'pending'} onClick={() => act('deny')} data-testid="credit-deny">Deny</button>
        </>
      ) : null}
      footer={open ? `${name} gets an email either way.` : null}
    >
      <Box>
        <Field label="Stay">{weekdayRange(r.booking?.stay)}</Field>
        <Field label="Credit" big><span data-testid="credit-amount">{fmtEuro(amount)}</span></Field>
        <p className="m-0 flex items-center gap-2 text-[16px] font-medium">
          {r.eligibility?.eligible ? <><Check />Still eligible</> : 'Not eligible now'}
          {r.origin === 'winter_choice' ? ' · winter choice' : ''}
        </p>
      </Box>
      <div className="flex flex-col gap-3.5 px-5 pt-6 text-[17px]">
        <Line label="New credit" value={fmtEuro(r.recoverable?.newCreditCents)} />
        <Line label="Restored credit" value={fmtEuro(r.recoverable?.restorationCents)} />
        <Line label="Reservation status" value={r.booking?.status || '—'} />
      </div>
      {r.approvedAmounts && (
        <Note title="Persisted approval decision" testId="credit-approved-amounts">
          New credit {fmtEuro(r.approvedAmounts.newCreditCents)} · restored {fmtEuro(r.approvedAmounts.restorationCents)} · total {fmtEuro(r.approvedAmounts.totalRecoverableCents)}
        </Note>
      )}
      {r.execution?.blockedCode && <Note tone="amber" title="Parked for review" testId="credit-blocked-reason">{r.execution.blockedCode}</Note>}
      {r.status === 'processing' && (
        <Note title="Processing lease" testId="credit-lease-info">
          owner {r.processing?.owner || '—'} · fence {r.processing?.fence ?? '—'} · expires {r.processing?.leaseExpiresAt ? String(r.processing.leaseExpiresAt).slice(0, 19).replace('T', ' ') : '—'}
        </Note>
      )}
      {r.execution?.compensationVoucherCode && <Note title="Issued credit code" testId="credit-voucher-code"><span className="font-mono">{r.execution.compensationVoucherCode}</span></Note>}
      {r.execution?.notification && (
        <Note title="Guest notification" testId="credit-notification-state">
          {r.execution.notification.status === 'sent'
            ? `Sent ${String(r.execution.notification.sentAt || '').slice(0, 19).replace('T', ' ')}`
            : r.execution.notification.status === 'ambiguous'
              ? 'Ambiguous delivery — manual review required (not auto-resent)'
              : r.execution.notification.status === 'sending' ? 'Sending…' : 'Pending (recoverable)'}
        </Note>
      )}
    </Shell>
  );
}

const ERRORS = {
  DATES_UNAVAILABLE: 'The requested dates are no longer available. Nothing was changed. Deny the request or contact the guest.',
  NOT_ELIGIBLE: 'Reservation is no longer eligible.',
  LEASE_ACTIVE: 'Another worker is still processing this request. Wait for its lease to expire.',
  NEW_CREDIT_BELOW_MINIMUM: 'New credit is below the €100 issuance minimum. Review and deny, or wait for the guest to pay more.',
  CANCELLED_BY_OTHER_FLOW: 'The reservation was already cancelled outside this flow. Review manually.',
  INVOICE_NEUTRALIZATION_FAILED: 'Stripe invoice neutralization failed. The request is parked for review.',
  CONCURRENT_INSTALLMENT_PAYMENT: 'An installment was paid concurrently. The request is parked for review.'
};

export default function OpsCreditRequests() {
  const [items, setItems] = useState([]);
  const [waiting, setWaiting] = useState(0);
  const [showAnswered, setShowAnswered] = useState(false);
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
        params: { status: showAnswered ? 'all' : 'actionable' },
        headers: authHeaders()
      });
      const data = res.data?.data || {};
      setItems(data.items || []);
      setWaiting(data.pendingCount || 0);
    } catch (err) {
      setError(err?.response?.status === 404 ? 'Guest requests are not enabled.' : 'Could not load guest requests.');
    } finally {
      setLoading(false);
    }
  }, [showAnswered]);

  useEffect(() => { loadList(); }, [loadList]);

  useEffect(() => {
    api.get('/ops/reservations/winter-acknowledgements', { headers: authHeaders() })
      .then((res) => setKept(res.data?.data?.items || []))
      .catch(() => setKept(null));
  }, []);

  const openDetail = useCallback(async (id) => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.get(`/ops/reservations/credit-requests/${id}`, { headers: authHeaders() });
      setSelected(res.data?.data || null);
      window.scrollTo?.(0, 0);
    } catch {
      setError('Could not load request.');
    } finally {
      setBusy(false);
    }
  }, []);

  // OPS alert links open the request directly.
  useEffect(() => { if (deepLinkId) openDetail(deepLinkId); }, [deepLinkId, openDetail]);

  const act = async (action) => {
    if (!selected || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.post(`/ops/reservations/credit-requests/${selected.id}/${action}`, {}, { headers: authHeaders() });
      setSelected(null);
      await loadList();
    } catch (err) {
      setError(ERRORS[err?.response?.data?.code] || 'Action failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="mx-auto flex w-full max-w-[640px] flex-col bg-white" style={{ color: INK, fontFamily: 'Inter, system-ui, sans-serif' }}>
      {error && <p className="m-0 mx-5 mt-4 rounded-[6px] bg-red-50 p-3 text-[15px] text-red-800" role="alert">{error}</p>}
      {selected ? (
        selected.requestType === 'date_change'
          ? <div data-testid="date-change-detail"><DateChangeRequest r={selected} back={() => setSelected(null)} act={act} busy={busy} /></div>
          : <div data-testid="credit-request-detail"><CreditRequest r={selected} back={() => setSelected(null)} act={act} busy={busy} /></div>
      ) : (
        <RequestList
          items={items}
          kept={kept}
          waiting={waiting}
          showAnswered={showAnswered}
          setShowAnswered={setShowAnswered}
          open={openDetail}
          loading={loading}
        />
      )}
    </main>
  );
}
