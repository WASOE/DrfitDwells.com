import { useCallback, useEffect, useState } from 'react';
import { useOutletContext, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import api from '../services/api';
import { useSiteLanguage } from '../hooks/useSiteLanguage';
import WinterBookingChoices, { WinterStatusScreen } from './WinterBookingChoices';

const TERMINAL_COPY = {
  pending: 'requested',
  processing: 'needsReview',
  needs_review: 'needsReview',
  approved: 'approved',
  denied: 'denied',
  withdrawn: 'withdrawn',
  expired: 'requested'
};

export default function ReservationCreditRequest() {
  const { token } = useParams();
  const { t } = useTranslation('booking');
  const { language } = useSiteLanguage();
  const [state, setState] = useState('loading');
  const [data, setData] = useState(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  // Site chrome: hidden for the winter screens (loading, invalid, choices);
  // restored for the older credit-only view.
  const setSiteChrome = useOutletContext()?.setSiteChrome;
  const legacyView = state === 'ready' && !data?.winter;
  useEffect(() => {
    if (setSiteChrome) setSiteChrome(legacyView ? 'full' : null);
  }, [legacyView, setSiteChrome]);

  const load = useCallback(async () => {
    try {
      const res = await api.get(
        `/public/reservation-credit-request/${encodeURIComponent(token)}`
      );
      if (!res.data?.success) {
        setState(res.data?.reason === 'expired_token' ? 'expired' : 'invalid');
        return;
      }
      setData(res.data.data);
      setState('ready');
    } catch (err) {
      const status = err?.response?.status;
      const reason = err?.response?.data?.reason;
      if (status === 404) setState('disabled');
      else if (reason === 'expired_token') setState('expired');
      else setState('invalid');
    }
  }, [token]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (cancelled) return;
      await load();
    })();
    return () => {
      cancelled = true;
    };
  }, [load]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.post(
        `/public/reservation-credit-request/${encodeURIComponent(token)}`,
        { reasonNote: note ? note.trim() : null }
      );
      if (!res.data?.success) {
        setError(t('creditRequest.notEligible'));
        return;
      }
      await load();
    } catch (err) {
      if (err?.response?.status === 409) setError(t('creditRequest.notEligible'));
      else setError(t('creditRequest.error'));
    } finally {
      setBusy(false);
    }
  };

  const withdraw = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.post(
        `/public/reservation-credit-request/${encodeURIComponent(token)}/withdraw`
      );
      await load();
    } catch {
      setError(t('creditRequest.error'));
    } finally {
      setBusy(false);
    }
  };

  const amountEuro = data?.eligibility?.eligibleCreditCents
    ? (data.eligibility.eligibleCreditCents / 100).toFixed(2)
    : null;

  if (state === 'loading') {
    return <WinterStatusScreen language={language} t={t} busy title={t('creditRequest.loading', { defaultValue: '…' })} />;
  }
  if (state === 'disabled' || state === 'invalid' || state === 'expired') {
    return <WinterStatusScreen language={language} t={t} title={t(`creditRequest.${state === 'expired' ? 'invalid' : state}`)} />;
  }

  if (data?.winter) {
    return <WinterBookingChoices token={token} data={data} language={language} t={t} reload={load} />;
  }

  const requestStatus = data?.request?.status || 'none';
  const copyKey = TERMINAL_COPY[requestStatus];

  return (
    <main className="mx-auto w-full max-w-2xl px-4 py-12 md:py-24">
      <h1 className="text-2xl font-semibold text-stone-900 md:text-3xl">{t('creditRequest.title')}</h1>
      <p className="mt-3 max-w-prose text-stone-700">{t('creditRequest.intro')}</p>

      {data?.booking?.reference && (
        <p className="mt-2 text-sm text-stone-500">
          {t('creditRequest.reference', { reference: data.booking.reference })}
        </p>
      )}
      {data?.booking?.checkIn && data?.booking?.checkOut && (
        <p className="mt-1 text-sm text-stone-500">
          {t('creditRequest.stayDates', { checkIn: data.booking.checkIn, checkOut: data.booking.checkOut })}
        </p>
      )}
      {amountEuro && (
        <p className="mt-1 text-sm text-stone-500">
          {t('creditRequest.eligibleValue', { amount: amountEuro })}
        </p>
      )}

      {copyKey && (
        <p className="mt-6 rounded-md bg-stone-100 px-4 py-3 text-stone-800" data-testid="credit-request-status">
          {t(`creditRequest.${copyKey}`)}
        </p>
      )}

      {!data?.eligibility?.eligible && requestStatus !== 'approved' && (
        <p className="mt-6 text-stone-700">{t('creditRequest.notEligible')}</p>
      )}

      {error && <p className="mt-4 text-red-700">{error}</p>}

      {requestStatus === 'pending' && (
        <button
          type="button"
          onClick={withdraw}
          disabled={busy}
          className="mt-6 inline-flex w-full justify-center rounded-md border border-stone-300 px-6 py-3 font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-60 md:w-auto"
          data-testid="credit-request-withdraw"
        >
          {t('creditRequest.withdraw')}
        </button>
      )}

      {requestStatus !== 'pending' && data?.ctaEnabled && (
        <div className="mt-6 space-y-3">
          <label className="block text-sm font-medium text-stone-700" htmlFor="credit-request-note">
            {t('creditRequest.optionalNote')}
          </label>
          <textarea
            id="credit-request-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={3}
            className="w-full rounded-md border border-stone-300 px-3 py-2 text-stone-900 focus:border-stone-500 focus:outline-none"
          />
          <button
            type="button"
            onClick={submit}
            disabled={busy}
            className="inline-flex w-full justify-center rounded-md bg-stone-900 px-6 py-3 font-medium text-white hover:bg-stone-800 disabled:opacity-60 md:w-auto"
            data-testid="credit-request-convert"
          >
            {t('creditRequest.ctaConvert')}
          </button>
        </div>
      )}
    </main>
  );
}
