import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import api from '../services/api';
import { useSiteLanguage } from '../hooks/useSiteLanguage';

export default function ReservationCreditRequestLookup() {
  const { t } = useTranslation('booking');
  const { language } = useSiteLanguage();
  const [form, setForm] = useState({
    reservationReference: '',
    fullName: '',
    bookingEmail: '',
    arrivalDate: ''
  });
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState(null);

  const update = (key) => (e) => setForm((prev) => ({ ...prev, [key]: e.target.value }));

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post('/public/reservation-credit-request/lookup', { ...form, language });
      setSent(true);
    } catch {
      setError(t('creditRequest.error'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="mx-auto w-full max-w-xl px-4 py-12 md:py-24">
      <h1 className="text-2xl font-semibold text-stone-900 md:text-3xl">
        {t('creditRequest.lookupTitle')}
      </h1>
      <p className="mt-3 max-w-prose text-stone-700">{t('creditRequest.lookupIntro')}</p>

      {sent ? (
        <p className="mt-6 rounded-md bg-stone-100 px-4 py-3 text-stone-800" data-testid="credit-lookup-sent">
          {t('creditRequest.lookupGeneric')}
        </p>
      ) : (
        <form onSubmit={submit} className="mt-6 space-y-4">
          <div>
            <label className="block text-sm font-medium text-stone-700" htmlFor="cr-ref">
              {t('creditRequest.reservationReference')}
            </label>
            <input
              id="cr-ref"
              value={form.reservationReference}
              onChange={update('reservationReference')}
              required
              className="mt-1 w-full rounded-md border border-stone-300 px-3 py-2 text-stone-900 focus:border-stone-500 focus:outline-none"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-stone-700" htmlFor="cr-name">
              {t('creditRequest.fullName')}
            </label>
            <input
              id="cr-name"
              value={form.fullName}
              onChange={update('fullName')}
              required
              className="mt-1 w-full rounded-md border border-stone-300 px-3 py-2 text-stone-900 focus:border-stone-500 focus:outline-none"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-stone-700" htmlFor="cr-email">
              {t('creditRequest.bookingEmail')}
            </label>
            <input
              id="cr-email"
              type="email"
              value={form.bookingEmail}
              onChange={update('bookingEmail')}
              required
              className="mt-1 w-full rounded-md border border-stone-300 px-3 py-2 text-stone-900 focus:border-stone-500 focus:outline-none"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-stone-700" htmlFor="cr-arrival">
              {t('creditRequest.arrivalDate')}
            </label>
            <input
              id="cr-arrival"
              type="date"
              value={form.arrivalDate}
              onChange={update('arrivalDate')}
              required
              className="mt-1 w-full rounded-md border border-stone-300 px-3 py-2 text-stone-900 focus:border-stone-500 focus:outline-none"
            />
          </div>
          {error && <p className="text-red-700">{error}</p>}
          <button
            type="submit"
            disabled={busy}
            className="inline-flex w-full justify-center rounded-md bg-stone-900 px-6 py-3 font-medium text-white hover:bg-stone-800 disabled:opacity-60"
          >
            {t('creditRequest.sendLink')}
          </button>
        </form>
      )}
    </main>
  );
}
