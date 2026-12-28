import { useCallback, useEffect, useMemo, useState } from 'react';
import api from '../services/api';
import winterPreparation from '@shared/valley/winterPreparation.json';

const MAX_MONTHS_AHEAD = 12;

function formatDay(dateOnly, language, options = { day: 'numeric', month: 'short', year: 'numeric' }) {
  if (!dateOnly) return '';
  return new Intl.DateTimeFormat(language === 'bg' ? 'bg-BG' : 'en-GB', { ...options, timeZone: 'UTC' })
    .format(new Date(`${dateOnly}T00:00:00Z`));
}

function addDays(dateOnly, days) {
  const d = new Date(`${dateOnly}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function monthKey(date) {
  return date.toISOString().slice(0, 7);
}

function shiftMonth(key, delta) {
  const d = new Date(`${key}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + delta);
  return monthKey(d);
}

const cardClass = 'rounded-2xl border border-stone-200 bg-white p-5 md:p-6';
const primaryButton =
  'inline-flex w-full items-center justify-center rounded-xl bg-stone-900 px-6 py-3.5 text-base font-medium text-white hover:bg-stone-800 disabled:opacity-60 sm:w-auto';
const secondaryButton =
  'inline-flex w-full items-center justify-center rounded-xl border border-stone-300 px-6 py-3.5 text-base font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-60 sm:w-auto';

/**
 * Valley winter booking choices: keep, change dates, or stay credit.
 * Nothing changes until Drift & Dwells confirms a date change or credit.
 */
export default function WinterBookingChoices({ token, data, language, t, reload }) {
  const winter = data.winter;
  const lang = language === 'bg' ? 'bg' : 'en';
  const statement = winterPreparation.choices[lang].keepStatement;
  const base = `/public/reservation-credit-request/${encodeURIComponent(token)}`;
  const [open, setOpen] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [confirmKeep, setConfirmKeep] = useState(false);
  const todayMonth = useMemo(() => monthKey(new Date()), []);
  const lastMonth = useMemo(() => shiftMonth(todayMonth, MAX_MONTHS_AHEAD - 1), [todayMonth]);
  const [month, setMonth] = useState(todayMonth);
  const [options, setOptions] = useState({ loading: false, available: [], month: null });
  const [picked, setPicked] = useState(null);

  const { stay, choices, openRequest, latestRequest, acknowledgement, whatsappUrl } = winter;
  const nights = stay.nights;
  const range = (checkIn, checkOut) => `${formatDay(checkIn, lang)} – ${formatDay(checkOut, lang)}`;
  const creditEuro = data?.eligibility?.eligibleCreditCents
    ? (data.eligibility.eligibleCreditCents / 100).toFixed(2)
    : null;

  const loadMonth = useCallback(async (key) => {
    setOptions({ loading: true, available: [], month: key });
    try {
      const res = await api.get(`${base}/date-options`, { params: { month: key } });
      setOptions({ loading: false, available: res.data?.data?.available || [], month: key });
    } catch {
      setOptions({ loading: false, available: [], month: key, failed: true });
    }
  }, [base]);

  useEffect(() => {
    if (open === 'dates' && choices.changeDates.available) loadMonth(month);
  }, [open, month, loadMonth, choices.changeDates.available]);

  const run = async (fn) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await fn();
      setOpen(null);
      setPicked(null);
      await reload();
    } catch (err) {
      const code = err?.response?.data?.code;
      setError(t(code === 'DATES_UNAVAILABLE' ? 'winterChoice.datesTaken' : 'winterChoice.error'));
    } finally {
      setBusy(false);
    }
  };

  const keep = () => run(() => api.post(`${base}/keep`, { locale: lang }));
  const requestDates = () => run(() => api.post(`${base}/date-change`, { checkIn: picked }));
  const requestCredit = () => run(() => api.post(base, { flow: 'winter_choice' }));
  const withdraw = () => run(() => api.post(`${base}/withdraw`));

  const whatsapp = (
    <a href={whatsappUrl} target="_blank" rel="noopener noreferrer" className="font-medium text-stone-900 underline underline-offset-4">
      {t('winterChoice.whatsapp')}
    </a>
  );

  return (
    <main className="mx-auto w-full max-w-2xl px-4 pb-16 pt-10 md:pt-20" lang={lang}>
      <p className="text-xs font-semibold uppercase tracking-[0.16em] text-[#81887A]">{t('winterChoice.eyebrow')}</p>
      <h1 className="mt-2 font-serif text-3xl font-semibold leading-tight text-stone-900 md:text-4xl">{t('winterChoice.title')}</h1>
      <p className="mt-3 text-base leading-relaxed text-stone-700">{t('winterChoice.intro')}</p>

      <section className={`${cardClass} mt-6`} data-testid="winter-stay">
        <p className="text-sm text-stone-500">{stay.wholeValley ? t('winterChoice.wholeValley') : stay.propertyName}</p>
        <p className="mt-1 text-lg font-medium text-stone-900">{range(stay.checkIn, stay.checkOut)}</p>
        <p className="text-sm text-stone-500">{t('winterChoice.nights', { count: nights })}</p>
        {data?.booking?.reference && <p className="mt-2 text-xs text-stone-400">{data.booking.reference}</p>}
      </section>

      {acknowledgement && (
        <p className="mt-4 rounded-xl bg-[#eef0ea] px-4 py-3 text-stone-800" data-testid="winter-kept">{t('winterChoice.kept')}</p>
      )}
      {openRequest && (
        <div className="mt-4 rounded-xl bg-stone-100 px-4 py-3 text-stone-800" data-testid="winter-open-request">
          <p>
            {openRequest.type === 'date_change'
              ? t('winterChoice.datesRequested', { dates: range(openRequest.requestedCheckIn, openRequest.requestedCheckOut) })
              : t('winterChoice.creditRequested')}
          </p>
          {openRequest.status === 'pending' && (
            <button type="button" onClick={withdraw} disabled={busy} className="mt-3 text-sm font-medium text-stone-700 underline underline-offset-4" data-testid="winter-withdraw">
              {t('winterChoice.withdraw')}
            </button>
          )}
        </div>
      )}
      {latestRequest && latestRequest.type === 'date_change' && ['approved', 'denied'].includes(latestRequest.status) && (
        <p className="mt-4 rounded-xl bg-stone-100 px-4 py-3 text-stone-800" data-testid="winter-latest">
          {latestRequest.status === 'approved'
            ? t('winterChoice.datesApproved', { dates: range(latestRequest.requestedCheckIn, latestRequest.requestedCheckOut) })
            : t('winterChoice.datesDenied')}
        </p>
      )}

      {error && <p className="mt-4 text-red-700" role="alert">{error}</p>}

      <div className="mt-6 space-y-4">
        {/* 1. Keep */}
        <section className={cardClass} data-testid="winter-choice-keep">
          <h2 className="text-lg font-semibold text-stone-900">{t('winterChoice.keepTitle')}</h2>
          <p className="mt-1 text-stone-700">{t('winterChoice.keepBody')}</p>
          {acknowledgement ? null : choices.keep.available ? (
            <div className="mt-4 space-y-4">
              <label className="flex items-start gap-3 text-stone-800">
                <input
                  type="checkbox"
                  className="mt-1 h-5 w-5 shrink-0 accent-stone-900"
                  checked={confirmKeep}
                  onChange={(e) => setConfirmKeep(e.target.checked)}
                  data-testid="winter-keep-confirm"
                />
                <span>{statement}</span>
              </label>
              <button type="button" className={primaryButton} disabled={!confirmKeep || busy} onClick={keep} data-testid="winter-keep">
                {t('winterChoice.keepCta')}
              </button>
            </div>
          ) : null}
        </section>

        {/* 2. Change dates */}
        <section className={cardClass} data-testid="winter-choice-dates">
          <h2 className="text-lg font-semibold text-stone-900">{t('winterChoice.datesTitle')}</h2>
          {choices.changeDates.available ? (
            <>
              <p className="mt-1 text-stone-700">{t('winterChoice.datesBody', { count: nights })}</p>
              {open !== 'dates' ? (
                <button type="button" className={`${secondaryButton} mt-4`} onClick={() => setOpen('dates')} data-testid="winter-dates-open">
                  {t('winterChoice.datesCta')}
                </button>
              ) : (
                <div className="mt-4">
                  <div className="flex items-center justify-between">
                    <button type="button" className="rounded-lg px-3 py-2 text-stone-700 disabled:opacity-30" disabled={month <= todayMonth} onClick={() => { setPicked(null); setMonth(shiftMonth(month, -1)); }} aria-label={t('winterChoice.prevMonth')}>‹</button>
                    <p className="font-medium text-stone-900">{formatDay(`${month}-01`, lang, { month: 'long', year: 'numeric' })}</p>
                    <button type="button" className="rounded-lg px-3 py-2 text-stone-700 disabled:opacity-30" disabled={month >= lastMonth} onClick={() => { setPicked(null); setMonth(shiftMonth(month, 1)); }} aria-label={t('winterChoice.nextMonth')}>›</button>
                  </div>
                  {options.loading ? (
                    <p className="mt-3 text-sm text-stone-500">{t('winterChoice.loadingDates')}</p>
                  ) : options.available.length === 0 ? (
                    <p className="mt-3 text-sm text-stone-500">{t('winterChoice.noDates')}</p>
                  ) : (
                    <div className="mt-3 grid grid-cols-4 gap-2 sm:grid-cols-7" data-testid="winter-date-grid">
                      {options.available.map((day) => (
                        <button
                          key={day}
                          type="button"
                          onClick={() => setPicked(day)}
                          aria-pressed={picked === day}
                          className={`rounded-lg border px-2 py-2.5 text-sm ${picked === day ? 'border-stone-900 bg-stone-900 text-white' : 'border-stone-200 text-stone-800 hover:border-stone-400'}`}
                        >
                          {formatDay(day, lang, { day: 'numeric', month: 'short' })}
                        </button>
                      ))}
                    </div>
                  )}
                  {picked && (
                    <div className="mt-4 rounded-xl bg-stone-50 p-4">
                      <p className="font-medium text-stone-900" data-testid="winter-picked">{range(picked, addDays(picked, nights))}</p>
                      <p className="mt-1 text-sm text-stone-600">{t('winterChoice.samePrice')}</p>
                      <button type="button" className={`${primaryButton} mt-3`} disabled={busy} onClick={requestDates} data-testid="winter-dates-submit">
                        {t('winterChoice.datesSubmit')}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </>
          ) : (
            <p className="mt-1 text-stone-700" data-testid="winter-dates-whatsapp">
              {t('winterChoice.datesWhatsapp')} {whatsapp}
            </p>
          )}
        </section>

        {/* 3. Stay credit (only when eligible) */}
        {choices.credit.available && (
          <section className={cardClass} data-testid="winter-choice-credit">
            <h2 className="text-lg font-semibold text-stone-900">{t('winterChoice.creditTitle')}</h2>
            <p className="mt-1 text-stone-700">
              {creditEuro ? t('winterChoice.creditBodyAmount', { amount: creditEuro }) : t('winterChoice.creditBody')}
            </p>
            <button type="button" className={`${secondaryButton} mt-4`} disabled={busy} onClick={requestCredit} data-testid="winter-credit">
              {t('winterChoice.creditCta')}
            </button>
          </section>
        )}
      </div>

      <p className="mt-8 text-sm text-stone-600">
        {t('winterChoice.questions')} {whatsapp}
      </p>
    </main>
  );
}
