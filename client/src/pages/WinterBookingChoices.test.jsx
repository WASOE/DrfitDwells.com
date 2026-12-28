// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import en from '../i18n/locales/en/booking.json';
import bg from '../i18n/locales/bg/booking.json';
import winterPreparation from '@shared/valley/winterPreparation.json';

const getMock = vi.fn();
const postMock = vi.fn();
vi.mock('../services/api', () => ({
  default: { get: (...a) => getMock(...a), post: (...a) => postMock(...a) }
}));

import WinterBookingChoices from './WinterBookingChoices';

const TOKEN = 'T'.repeat(43);
const BASE = `/public/reservation-credit-request/${TOKEN}`;

/** i18next compatibilityJSON v3: `key` (one) and `key_plural`; `ns.key` lookups. */
function translator(dicts) {
  return (key, vars = {}) => {
    const [ns, ...rest] = key.split('.');
    const dict = dicts[ns] ? dicts[ns] : dicts.booking;
    const path = dicts[ns] ? rest : key.split('.');
    let node = dict;
    const leaf = path.pop();
    for (const p of path) node = node[p];
    let value = (vars.count != null && vars.count !== 1 ? node[`${leaf}_plural`] : node[leaf]) ?? node[leaf] ?? key;
    for (const [k, v] of Object.entries(vars)) value = value.replace(`{{${k}}}`, v);
    return value;
  };
}

function payload(overrides = {}, extra = {}) {
  return {
    booking: { reference: 'DW-1', checkIn: '2027-01-15', checkOut: '2027-01-17' },
    eligibility: { eligible: true, eligibleCreditCents: 18000 },
    ...extra,
    winter: {
      stay: { propertyName: 'Stone House', family: 'stone_house', checkIn: '2027-01-15', checkOut: '2027-01-17', nights: 2, wholeValley: false },
      guest: { firstName: 'Maria', email: 'maria@example.com' },
      acknowledgement: null,
      choices: { keep: { available: true }, changeDates: { available: true, blockedReason: null }, credit: { available: true } },
      textVersion: 2,
      whatsappUrl: 'https://wa.me/359876342540',
      openRequest: null,
      latestRequest: null,
      ...overrides
    }
  };
}

function renderPage(data = payload(), language = 'en') {
  const reload = vi.fn().mockResolvedValue(undefined);
  const dict = language === 'bg' ? bg : en;
  render(<WinterBookingChoices token={TOKEN} data={data} language={language} t={translator({ booking: dict, creditRequest: dict.creditRequest, winterChoice: dict.winterChoice })} reload={reload} />);
  return reload;
}

beforeEach(() => {
  getMock.mockReset();
  postMock.mockReset();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-28T10:00:00Z'));
  window.scrollTo = vi.fn();
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe('Valley winter booking choices (approved design)', () => {
  it('Main: name, stay, dates, Keep without checkbox, two other choices', () => {
    renderPage();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Your winter stay, Maria');
    expect(screen.getByText(/Friday 15 to Sunday 17 January/)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByTestId('winter-keep-note')).toHaveTextContent(winterPreparation.choices.en.keepStatement);
    expect(screen.getByTestId('winter-keep')).toHaveAttribute('aria-describedby', 'winter-keep-note');
    expect(screen.getByTestId('winter-dates-open')).toHaveTextContent('Same place, same price');
    expect(screen.getByTestId('winter-credit-open')).toHaveTextContent('€180 for a future stay');
    expect(screen.getByRole('img', { name: /Stone House at The Valley at dusk/ }).getAttribute('src')).toMatch(/stone-house-winter-village-dusk-960w\.webp$/);
  });

  it('Keep saves once (double tap) and shows the Kept screen', async () => {
    postMock.mockResolvedValue({ data: { success: true } });
    const reload = renderPage();
    fireEvent.click(screen.getByTestId('winter-keep'));
    fireEvent.click(screen.getByTestId('winter-keep'));
    await waitFor(() => expect(screen.getByTestId('winter-screen-kept')).toBeInTheDocument());
    expect(postMock).toHaveBeenCalledTimes(1);
    expect(postMock).toHaveBeenCalledWith(`${BASE}/keep`, { locale: 'en' });
    expect(reload).toHaveBeenCalled();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('See you on 15 January');
    expect(screen.getByText('Thank you, Maria. Your booking is confirmed as it is.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'See what to pack' })).toHaveAttribute('href', '/guides/valley-winter');
  });

  it('Dates: Monday first, opens on the first month with free dates, shows the whole stay, one request', async () => {
    getMock.mockImplementation((_url, { params }) => Promise.resolve({
      data: { data: { available: params.month === '2027-01' ? ['2027-01-22', '2027-01-27'] : [] } }
    }));
    postMock.mockResolvedValue({ data: { success: true } });
    renderPage();
    fireEvent.click(screen.getByTestId('winter-dates-open'));
    await waitFor(() => expect(screen.getByTestId('winter-date-grid')).toBeInTheDocument());
    expect(getMock.mock.calls.map((c) => c[1].params.month)).toEqual(['2026-12', '2027-01']);
    expect(screen.getByText('January 2027')).toBeInTheDocument();
    const grid = screen.getByTestId('winter-date-grid');
    expect(grid.firstChild).toHaveTextContent('Mo');
    // 1 January 2027 is a Friday: four empty cells before it.
    const buttons = within(grid).getAllByRole('button');
    expect(buttons[0]).toHaveTextContent('1');
    expect(buttons[0]).toBeDisabled();
    expect(within(grid).getByRole('button', { name: 'Friday 22 January, free' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(grid).getByRole('button', { name: 'Thursday 21 January, not available' })).toBeDisabled();
    expect(screen.getByTestId('winter-picked')).toHaveTextContent('Friday 22 to Sunday 24 January');
    fireEvent.click(within(grid).getByRole('button', { name: 'Wednesday 27 January, free' }));
    expect(screen.getByTestId('winter-picked')).toHaveTextContent('Wednesday 27 to Friday 29 January');
    fireEvent.click(screen.getByTestId('winter-dates-submit'));
    fireEvent.click(screen.getByTestId('winter-dates-submit'));
    await waitFor(() => expect(postMock).toHaveBeenCalledWith(`${BASE}/date-change`, { checkIn: '2027-01-27' }));
    expect(postMock).toHaveBeenCalledTimes(1);
  });

  it('Dates: no free dates and dates just taken use the existing texts', async () => {
    getMock.mockResolvedValue({ data: { data: { available: [] } } });
    renderPage();
    fireEvent.click(screen.getByTestId('winter-dates-open'));
    expect(await screen.findByTestId('winter-no-dates')).toHaveTextContent(en.winterChoice.noDates);
    expect(screen.getByTestId('winter-dates-submit')).toBeDisabled();
    cleanup();
    getMock.mockResolvedValue({ data: { data: { available: ['2026-12-30'] } } });
    postMock.mockRejectedValue({ response: { status: 409, data: { code: 'DATES_UNAVAILABLE' } } });
    renderPage();
    fireEvent.click(screen.getByTestId('winter-dates-open'));
    await screen.findByTestId('winter-picked');
    fireEvent.click(screen.getByTestId('winter-dates-submit'));
    expect(await screen.findByRole('alert')).toHaveTextContent(en.winterChoice.datesTaken);
  });

  it('Credit: the Credit screen always comes before the request', async () => {
    postMock.mockResolvedValue({ data: { success: true } });
    renderPage();
    fireEvent.click(screen.getByTestId('winter-credit-open'));
    expect(postMock).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Come another time, with €180 to spend');
    expect(screen.getByText('Your stay on 15 to 17 January is then cancelled.')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('winter-credit'));
    await waitFor(() => expect(postMock).toHaveBeenCalledWith(BASE, { flow: 'winter_choice' }));
  });

  it('Sent (request open), accepted and denied versions', () => {
    renderPage(payload({ openRequest: { type: 'date_change', status: 'pending', requestedCheckIn: '2027-01-22', requestedCheckOut: '2027-01-24' } }));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('We have your request');
    expect(screen.getByText('Friday 22 to Sunday 24 January')).toBeInTheDocument();
    expect(screen.getByText('We check the dates and email you at maria@example.com.')).toBeInTheDocument();
    expect(screen.getByTestId('winter-withdraw')).toHaveTextContent('Withdraw request');
    cleanup();
    renderPage(payload({ latestRequest: { type: 'date_change', status: 'approved', requestedCheckIn: '2027-01-15', requestedCheckOut: '2027-01-17' } }));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Your new dates are confirmed: Friday 15 to Sunday 17 January.');
    cleanup();
    renderPage(payload({ latestRequest: { type: 'date_change', status: 'denied' } }));
    expect(screen.getByRole('status')).toHaveTextContent(en.winterChoice.datesDenied);
  });

  it('installments / whole Valley: Keep plus WhatsApp, no credit', () => {
    renderPage(payload({
      stay: { propertyName: null, family: 'whole_valley', checkIn: '2027-01-15', checkOut: '2027-01-17', nights: 2, wholeValley: true },
      choices: { keep: { available: true }, changeDates: { available: false, blockedReason: 'WHOLE_VALLEY' }, credit: { available: false } }
    }));
    expect(screen.queryByTestId('winter-credit-open')).toBeNull();
    expect(screen.queryByTestId('winter-dates-open')).toBeNull();
    expect(screen.getByTestId('winter-dates-whatsapp').querySelector('a')).toHaveAttribute('href', 'https://wa.me/359876342540');
    expect(screen.getByTestId('winter-keep')).toBeInTheDocument();
    expect(screen.getByText(/The whole Valley/)).toBeInTheDocument();
  });

  it('photo per stay: A-frame and Lux Cabin', () => {
    renderPage(payload({ stay: { propertyName: 'A-Frame 2', family: 'a_frame', checkIn: '2027-01-15', checkOut: '2027-01-17', nights: 2, wholeValley: false } }));
    expect(screen.getByRole('img', { name: /Inside an A-frame/ })).toBeInTheDocument();
    cleanup();
    renderPage(payload({ stay: { propertyName: 'Lux Cabin', family: 'lux_cabin', checkIn: '2027-01-15', checkOut: '2027-01-17', nights: 2, wholeValley: false } }));
    expect(screen.getByRole('img', { name: /Two chairs and a lit lantern/ })).toBeInTheDocument();
  });

  it('Bulgarian version', () => {
    renderPage(payload(), 'bg');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Вашият зимен престой, Maria');
    expect(screen.getByTestId('winter-keep-note')).toHaveTextContent(winterPreparation.choices.bg.keepStatement);
    expect(screen.getByTestId('winter-keep')).toHaveTextContent(bg.winterChoice.keepCta);
    expect(screen.getByRole('link', { name: 'English' })).toHaveAttribute('href', `/reservation-credit-request/${TOKEN}`);
    expect(screen.getByText(/петък, 15 – неделя, 17 януари/)).toBeInTheDocument();
  });
});
