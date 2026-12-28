import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import api from '../../services/api';
import OpsPage from '../../ops/primitives/OpsPage';
import OpsPageHeader from '../../ops/primitives/OpsPageHeader';
import OpsButton from '../../ops/primitives/OpsButton';
import OpsBanner from '../../ops/primitives/OpsBanner';
import OpsLoadingState from '../../ops/primitives/OpsLoadingState';

/* Guest requests (approved OPS design): one list for date changes and credit,
 * one request view with accept / deny. Problem cases keep their recovery and
 * review information. Phone: list, then the request with a Back link.
 * PC (from 1024 px): list on the left, the open request on the right.
 * Colours come only from the OPS tokens, so light and dark both work. */

const WIDE_QUERY = '(min-width: 1024px)';
const focusRing = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ops-focus';

function useWideLayout() {
  const query = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(WIDE_QUERY) : null);
  const [wide, setWide] = useState(() => Boolean(query()?.matches));
  useEffect(() => {
    const mq = query();
    if (!mq) return undefined;
    const onChange = () => setWide(mq.matches);
    onChange();
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, []);
  return wide;
}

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
const waitingText = (n) => (n === 0 ? 'No guests are waiting for your answer' : `${n} guest${n === 1 ? ' is' : 's are'} waiting for your answer`);

function Chevron({ back = false }) {
  return (
    <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
      <path d={back ? 'M13 4l-6 6 6 6' : 'M7 4l6 6-6 6'} />
    </svg>
  );
}

function Check() {
  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 10.5l4 4 8-9" /></svg>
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

function RequestList({ items, kept, showAnswered, setShowAnswered, open, selectedId, loading }) {
  return (
    <div className="flex flex-col" data-testid="guest-requests-list">
      <div className="border-t border-ops-border">
        {loading && items.length === 0 && <OpsLoadingState label="Loading requests…" />}
        {!loading && items.length === 0 && <p className="m-0 border-b border-ops-border px-4 py-4 text-ops-text-secondary">No requests here.</p>}
        {items.map((item) => {
          const selected = item.id === selectedId;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => open(item.id)}
              aria-current={selected ? 'true' : undefined}
              className={`flex w-full items-center justify-between gap-3.5 border-b border-ops-border px-4 py-4 text-left text-ops-text ${selected ? 'bg-ops-surface-subtle' : 'bg-transparent hover:bg-ops-surface-subtle'} ${focusRing}`}
              data-testid="request-row"
            >
              <span className="flex min-w-0 flex-col gap-1">
                <span className="text-[17px] font-semibold">{rowTitle(item)}</span>
                <span className="text-[15px]">{rowLine(item)}</span>
                <span className="text-[13px] text-ops-text-secondary">
                  {[item.propertyName, asked(item.requestedAt)].filter(Boolean).join(', ')}
                  {item.status !== 'pending' && STATUS_NOTE[item.status] ? ` · ${STATUS_NOTE[item.status]}` : ''}
                  {item.blockedCode ? ` · ${item.blockedCode}` : ''}
                </span>
              </span>
              <span className="text-ops-text-secondary"><Chevron /></span>
            </button>
          );
        })}
      </div>
      {kept && kept.length > 0 && (
        <div className="flex flex-col gap-3 px-4 pt-8" data-testid="winter-kept-list">
          <h2 className="m-0 text-[17px] font-semibold text-ops-text">Keeping their winter booking</h2>
          {kept.map((row) => (
            <div key={row.bookingId} className="flex justify-between gap-3 text-[15px] text-ops-text">
              <span>{(row.guestName || 'Guest').split(' ')[0]}, {row.wholeValley ? 'the whole Valley' : row.propertyName || 'The Valley'}</span>
              <span className="text-ops-text-secondary">{shortRange(row)}</span>
            </div>
          ))}
        </div>
      )}
      <div className="px-4 pb-6 pt-6">
        <button type="button" onClick={() => setShowAnswered(!showAnswered)} className={`inline-flex min-h-[44px] items-center text-[15px] font-medium text-ops-text underline underline-offset-4 ${focusRing}`} data-testid="toggle-answered">
          {showAnswered ? 'Show open requests' : 'Show answered requests'}
        </button>
      </div>
    </div>
  );
}

/* ---------- request views ---------- */

function Shell({ back, heading: Heading, title, subtitle, error, children, actions, footer }) {
  return (
    <div className="flex flex-col text-ops-text">
      {back && (
        <div className="-ml-1.5 flex items-center pb-2">
          <button type="button" onClick={back} className={`flex min-h-[44px] items-center gap-1.5 pl-1.5 pr-3 text-[15px] font-medium text-ops-text ${focusRing}`}>
            <Chevron back />Requests
          </button>
        </div>
      )}
      <div className="flex flex-col gap-1">
        <Heading className="m-0 text-[28px] font-bold leading-[1.15] tracking-[-0.01em] text-ops-text">{title}</Heading>
        {subtitle && <p className="m-0 text-[16px] text-ops-text-secondary">{subtitle}</p>}
      </div>
      {error && <OpsBanner tone="danger" body={error} className="mt-4" />}
      {children}
      {(actions || footer) && (
        <div className="mt-6 flex flex-col gap-2.5 lg:flex-row lg:items-center lg:gap-3">
          {actions}
          {footer && <p className="m-0 text-center text-[14px] text-ops-text-secondary lg:ml-2 lg:text-left">{footer}</p>}
        </div>
      )}
    </div>
  );
}

function Box({ children }) {
  return <div className="mt-6 grid gap-4 rounded-[var(--ops-radius-surface)] bg-ops-surface-subtle p-5 lg:grid-cols-2 lg:p-6">{children}</div>;
}
function Field({ label, children, big = false }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-[14px] text-ops-text-secondary">{label}</span>
      <span className={big ? 'text-[24px] font-bold tracking-[-0.01em]' : 'text-[22px]'}>{children}</span>
    </div>
  );
}
function BoxNote({ children, tone = 'neutral', testId }) {
  const color = tone === 'success' ? 'text-ops-success' : tone === 'warning' ? 'text-ops-warning' : 'text-ops-text';
  return <p className={`m-0 flex items-center gap-2 text-[15px] font-medium lg:col-span-2 ${color}`} data-testid={testId}>{children}</p>;
}
function Lines({ children }) {
  return <div className="mt-6 flex flex-col border-t border-ops-border text-[16px]">{children}</div>;
}
function Line({ label, value, testId }) {
  return (
    <div className="flex justify-between gap-4 border-b border-ops-border py-3">
      <span className="text-ops-text-secondary">{label}</span>
      <span data-testid={testId}>{value}</span>
    </div>
  );
}
function Note({ tone = 'neutral', title, children, testId }) {
  const cls = tone === 'warning' ? 'bg-ops-warning-soft text-ops-warning' : 'bg-ops-surface-subtle text-ops-text';
  return (
    <div className={`mt-4 rounded-[var(--ops-radius-control)] p-3 text-[14px] ${cls}`} data-testid={testId}>
      {title && <p className="m-0 text-[13px] font-semibold">{title}</p>}
      <div className="mt-0.5">{children}</div>
    </div>
  );
}

const actionCls = 'w-full lg:w-auto';

function DateChangeRequest({ r, back, heading, act, busy, error }) {
  const d = r.dateChange || {};
  const name = d.guest?.firstName || r.booking?.guestName || 'The guest';
  const pending = r.status === 'pending';
  const total = d.bookingTotalCents;
  const newPrice = d.newDatesPriceCents;
  const givesUp = total != null && newPrice != null && newPrice > total ? newPrice - total : null;
  return (
    <Shell
      back={back}
      heading={heading}
      title={`${name} wants other dates`}
      subtitle={[d.propertyName, nightsLabel(d.nights)].filter(Boolean).join(', ')}
      error={error}
      actions={pending ? (
        <>
          <OpsButton className={actionCls} disabled={busy} onClick={() => act('approve')} data-testid="date-change-accept">Accept new dates</OpsButton>
          <OpsButton variant="secondary" className={actionCls} disabled={busy} onClick={() => act('deny')} data-testid="date-change-deny">Deny</OpsButton>
        </>
      ) : null}
      footer={pending ? `${name} gets an email either way.` : null}
    >
      <Box>
        <Field label="Now"><span data-testid="date-change-old">{weekdayRange(d.oldDates)}</span></Field>
        <Field label="New" big><span data-testid="date-change-new">{weekdayRange(d.newDates)}</span></Field>
        {pending && d.availableNow === true && <BoxNote tone="success"><Check />These dates are still free</BoxNote>}
        {pending && d.availableNow === false && (
          <BoxNote tone="warning" testId="date-change-unavailable">The new dates are no longer available. Accepting will change nothing.</BoxNote>
        )}
        {!pending && <BoxNote>{STATUS_NOTE[r.status] ? `Request ${STATUS_NOTE[r.status]}` : r.status}</BoxNote>}
      </Box>
      <Lines>
        <Line label="Booking total" value={fmtEuro(total)} testId="date-change-total" />
        <Line label="Paid so far" value={fmtEuro(d.paidSoFarCents)} testId="date-change-paid" />
        <Line label="New dates cost today" value={fmtEuro(newPrice)} testId="date-change-price" />
      </Lines>
      {givesUp != null && (
        <p className="m-0 mt-5 text-[16px] leading-[1.5]" data-testid="date-change-gives-up">
          If you accept, {name} still pays {euroWhole(total)}. You give up {euroWhole(givesUp)}.
        </p>
      )}
      {r.decisionNotification?.status && <Note title="Guest email">{r.decisionNotification.status}</Note>}
    </Shell>
  );
}

function CreditRequest({ r, back, heading, act, busy, error }) {
  const name = r.booking?.guestFirstName || r.booking?.guestName || 'The guest';
  const leaseActive = r.status === 'processing' && r.processing?.leaseExpiresAt && new Date(r.processing.leaseExpiresAt) > new Date();
  const open = ['pending', 'processing', 'needs_review'].includes(r.status);
  const amount = r.approvedAmounts?.totalRecoverableCents ?? r.recoverable?.totalRecoverableCents;
  return (
    <Shell
      back={back}
      heading={heading}
      title={`${name} wants credit`}
      subtitle={[r.booking?.propertyName, nightsLabel(r.booking?.nights)].filter(Boolean).join(', ')}
      error={error}
      actions={open ? (
        <>
          <OpsButton className={actionCls} disabled={busy} onClick={() => act('approve')} data-testid="credit-approve">Approve credit</OpsButton>
          <OpsButton variant="secondary" className={actionCls} disabled={busy || r.status !== 'pending'} onClick={() => act('deny')} data-testid="credit-deny">Deny</OpsButton>
          {r.status === 'processing' && (
            <OpsButton variant="secondary" className={actionCls} disabled={busy || leaseActive} onClick={() => act('recover')} data-testid="credit-recover">Recover expired lease</OpsButton>
          )}
        </>
      ) : null}
      footer={open ? `${name} gets an email either way.` : null}
    >
      <Box>
        <Field label="Stay">{weekdayRange(r.booking?.stay)}</Field>
        <Field label="Credit" big><span data-testid="credit-amount">{fmtEuro(amount)}</span></Field>
        <BoxNote tone={r.eligibility?.eligible ? 'success' : 'warning'}>
          {r.eligibility?.eligible ? <><Check />Still eligible</> : 'Not eligible now'}
          {r.origin === 'winter_choice' ? ' · winter choice' : ''}
        </BoxNote>
      </Box>
      <Lines>
        <Line label="New credit" value={fmtEuro(r.recoverable?.newCreditCents)} />
        <Line label="Restored credit" value={fmtEuro(r.recoverable?.restorationCents)} />
        <Line label="Reservation status" value={r.booking?.status || '—'} />
      </Lines>
      {r.approvedAmounts && (
        <Note title="Persisted approval decision" testId="credit-approved-amounts">
          New credit {fmtEuro(r.approvedAmounts.newCreditCents)} · restored {fmtEuro(r.approvedAmounts.restorationCents)} · total {fmtEuro(r.approvedAmounts.totalRecoverableCents)}
        </Note>
      )}
      {r.execution?.blockedCode && <Note tone="warning" title="Parked for review" testId="credit-blocked-reason">{r.execution.blockedCode}</Note>}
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
  const wide = useWideLayout();
  const [items, setItems] = useState([]);
  const [waiting, setWaiting] = useState(0);
  const [showAnswered, setShowAnswered] = useState(false);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState(null);
  const [kept, setKept] = useState(null);
  // The request the user picked, and the loaded data for exactly that request.
  const [selectedId, setSelectedId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [detailError, setDetailError] = useState(null);
  const [actionBusy, setActionBusy] = useState(false);
  const wantedId = useRef(null);
  const autoOpened = useRef(false);
  const [searchParams] = useSearchParams();
  const deepLinkId = searchParams.get('requestId');

  const loadList = useCallback(async () => {
    setListLoading(true);
    setListError(null);
    try {
      const res = await api.get('/ops/reservations/credit-requests', {
        params: { status: showAnswered ? 'all' : 'actionable' },
        headers: authHeaders()
      });
      const data = res.data?.data || {};
      setItems(data.items || []);
      setWaiting(data.pendingCount || 0);
      return data.items || [];
    } catch (err) {
      setListError(err?.response?.status === 404 ? 'Guest requests are not enabled.' : 'Could not load guest requests.');
      return null;
    } finally {
      setListLoading(false);
    }
  }, [showAnswered]);

  useEffect(() => {
    api.get('/ops/reservations/winter-acknowledgements', { headers: authHeaders() })
      .then((res) => setKept(res.data?.data?.items || []))
      .catch(() => setKept(null));
  }, []);

  const openDetail = useCallback(async (id) => {
    wantedId.current = id;
    setSelectedId(id);
    setDetail(null);
    setDetailError(null);
    try {
      const res = await api.get(`/ops/reservations/credit-requests/${id}`, { headers: authHeaders() });
      // A slower answer for a request that is no longer selected is ignored.
      if (wantedId.current !== id) return;
      setDetail(res.data?.data || null);
      if (!wide) window.scrollTo?.(0, 0);
    } catch {
      if (wantedId.current === id) setDetailError('Could not load request.');
    }
  }, [wide]);

  const closeDetail = useCallback(() => {
    wantedId.current = null;
    setSelectedId(null);
    setDetail(null);
    setDetailError(null);
  }, []);

  // List load; on PC the first load opens the alert-link request or the first waiting one.
  useEffect(() => {
    let active = true;
    loadList().then((list) => {
      if (!active || autoOpened.current || !list) return;
      autoOpened.current = true;
      if (deepLinkId) return;
      if (wide) {
        const first = list.find((item) => item.status === 'pending');
        if (first) openDetail(first.id);
      }
    });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadList]);

  // OPS alert links open the request directly.
  useEffect(() => { if (deepLinkId) openDetail(deepLinkId); }, [deepLinkId, openDetail]);

  const act = async (action) => {
    const id = detail?.id;
    if (!id || actionBusy || id !== wantedId.current) return;
    setActionBusy(true);
    setDetailError(null);
    try {
      await api.post(`/ops/reservations/credit-requests/${id}/${action}`, {}, { headers: authHeaders() });
      // Never open the next request by itself: the next click must be a deliberate choice.
      closeDetail();
      await loadList();
    } catch (err) {
      if (wantedId.current === id) setDetailError(ERRORS[err?.response?.data?.code] || 'Action failed.');
    } finally {
      setActionBusy(false);
    }
  };

  const renderDetail = (heading, back) => {
    if (!selectedId) return null;
    if (!detail) {
      return detailError
        ? <OpsBanner tone="danger" body={detailError} />
        : <OpsLoadingState label="Loading request…" />;
    }
    const props = { r: detail, back, heading, act, busy: actionBusy, error: detailError };
    return detail.requestType === 'date_change'
      ? <div data-testid="date-change-detail"><DateChangeRequest {...props} /></div>
      : <div data-testid="credit-request-detail"><CreditRequest {...props} /></div>;
  };

  const list = (
    <RequestList
      items={items}
      kept={kept}
      showAnswered={showAnswered}
      setShowAnswered={setShowAnswered}
      open={openDetail}
      selectedId={selectedId}
      loading={listLoading}
    />
  );

  if (wide) {
    return (
      <OpsPage width="wide">
        <OpsPageHeader title="Guest requests" description={waitingText(waiting)} />
        {listError && <OpsBanner tone="danger" body={listError} className="mt-4" />}
        <div className="mt-6 grid grid-cols-[minmax(320px,400px)_minmax(0,1fr)]">
          <div className="border-r border-ops-border pr-8">{list}</div>
          <section aria-label="Selected request" className="min-w-0 pl-12" data-testid="request-pane">
            {selectedId ? renderDetail('h2', null) : (
              <p className="m-0 pt-2 text-[15px] text-ops-text-secondary" data-testid="request-pane-empty">
                {items.length ? 'Choose a request on the left.' : ''}
              </p>
            )}
          </section>
        </div>
      </OpsPage>
    );
  }

  return (
    <OpsPage width="wide">
      {selectedId ? renderDetail('h1', closeDetail) : (
        <>
          <OpsPageHeader title="Guest requests" description={waitingText(waiting)} />
          {listError && <OpsBanner tone="danger" body={listError} className="mt-4" />}
          <div className="-mx-4 mt-4">{list}</div>
        </>
      )}
    </OpsPage>
  );
}
