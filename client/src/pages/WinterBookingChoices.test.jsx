// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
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

function translator(dict) {
  return (key, vars = {}) => {
    const path = key.split('.');
    let node = dict;
    const leaf = path.pop();
    for (const p of path) node = node[p];
    // i18next compatibilityJSON v3: `key` (one) and `key_plural`.
    let value = (vars.count != null && vars.count !== 1 ? node[`${leaf}_plural`] : node[leaf]) ?? node[leaf] ?? key;
    for (const [k, v] of Object.entries(vars)) value = value.replace(`{{${k}}}`, v);
    return value;
  };
}

function payload(overrides = {}) {
  return {
    booking: { reference: 'DW-1', checkIn: '2027-01-15', checkOut: '2027-01-17' },
    eligibility: { eligible: true, eligibleCreditCents: 5000 },
    winter: {
      stay: { propertyName: 'Stone House', checkIn: '2027-01-15', checkOut: '2027-01-17', nights: 2, wholeValley: false },
      acknowledgement: null,
      choices: { keep: { available: true }, changeDates: { available: true, blockedReason: null }, credit: { available: true } },
      textVersion: 1,
      whatsappUrl: 'https://wa.me/359876342540',
      openRequest: null,
      latestRequest: null,
      ...overrides
    }
  };
}

function renderPage(data = payload(), language = 'en') {
  const reload = vi.fn().mockResolvedValue(undefined);
  render(<WinterBookingChoices token={TOKEN} data={data} language={language} t={translator(language === 'bg' ? bg : en)} reload={reload} />);
  return reload;
}

beforeEach(() => {
  getMock.mockReset();
  postMock.mockReset();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-28T10:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe('Valley winter booking choices', () => {
  it('shows the booking and the three choices', () => {
    renderPage();
    expect(screen.getByTestId('winter-stay')).toHaveTextContent('Stone House');
    expect(screen.getByTestId('winter-stay')).toHaveTextContent('2 nights');
    expect(screen.getByTestId('winter-choice-keep')).toBeInTheDocument();
    expect(screen.getByTestId('winter-choice-dates')).toBeInTheDocument();
    expect(screen.getByTestId('winter-choice-credit')).toHaveTextContent('€50.00');
  });

  it('keep needs the exact statement ticked, posts once and reloads', async () => {
    postMock.mockResolvedValue({ data: { success: true } });
    const reload = renderPage();
    expect(screen.getByText(winterPreparation.choices.en.keepStatement)).toBeInTheDocument();
    const keep = screen.getByTestId('winter-keep');
    expect(keep).toBeDisabled();
    fireEvent.click(screen.getByTestId('winter-keep-confirm'));
    fireEvent.click(keep);
    fireEvent.click(keep);
    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(postMock).toHaveBeenCalledTimes(1);
    expect(postMock).toHaveBeenCalledWith(`${BASE}/keep`, { locale: 'en' });
  });

  it('change dates: only offered days, same nights, then one request', async () => {
    getMock.mockResolvedValue({ data: { data: { available: ['2027-01-20', '2027-01-27'] } } });
    postMock.mockResolvedValue({ data: { success: true } });
    renderPage();
    fireEvent.click(screen.getByTestId('winter-dates-open'));
    await waitFor(() => expect(screen.getByTestId('winter-date-grid')).toBeInTheDocument());
    expect(getMock).toHaveBeenCalledWith(`${BASE}/date-options`, { params: { month: '2026-12' } });
    const buttons = screen.getByTestId('winter-date-grid').querySelectorAll('button');
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[0]);
    expect(screen.getByTestId('winter-picked')).toHaveTextContent('20 Jan 2027 – 22 Jan 2027');
    fireEvent.click(screen.getByTestId('winter-dates-submit'));
    await waitFor(() => expect(postMock).toHaveBeenCalledWith(`${BASE}/date-change`, { checkIn: '2027-01-20' }));
  });

  it('dates taken in the meantime: a clear message, nothing else', async () => {
    getMock.mockResolvedValue({ data: { data: { available: ['2027-01-20'] } } });
    postMock.mockRejectedValue({ response: { status: 409, data: { code: 'DATES_UNAVAILABLE' } } });
    renderPage();
    fireEvent.click(screen.getByTestId('winter-dates-open'));
    await waitFor(() => screen.getByTestId('winter-date-grid'));
    fireEvent.click(screen.getByTestId('winter-date-grid').querySelector('button'));
    fireEvent.click(screen.getByTestId('winter-dates-submit'));
    expect(await screen.findByRole('alert')).toHaveTextContent(en.winterChoice.datesTaken);
  });

  it('credit hidden when not eligible; whole-Valley / installments show Keep + WhatsApp', () => {
    renderPage(payload({
      stay: { propertyName: null, checkIn: '2027-01-15', checkOut: '2027-01-17', nights: 2, wholeValley: true },
      choices: { keep: { available: true }, changeDates: { available: false, blockedReason: 'WHOLE_VALLEY' }, credit: { available: false } }
    }));
    expect(screen.queryByTestId('winter-choice-credit')).toBeNull();
    expect(screen.getByTestId('winter-stay')).toHaveTextContent(en.winterChoice.wholeValley);
    const dates = screen.getByTestId('winter-dates-whatsapp');
    expect(dates.querySelector('a')).toHaveAttribute('href', 'https://wa.me/359876342540');
    expect(screen.getByTestId('winter-keep-confirm')).toBeInTheDocument();
  });

  it('credit through this flow is marked as the winter choice', async () => {
    postMock.mockResolvedValue({ data: { success: true } });
    renderPage();
    fireEvent.click(screen.getByTestId('winter-credit'));
    await waitFor(() => expect(postMock).toHaveBeenCalledWith(BASE, { flow: 'winter_choice' }));
  });

  it('open request: status and withdraw; decided request: result shown', () => {
    renderPage(payload({
      choices: { keep: { available: false }, changeDates: { available: false, blockedReason: null }, credit: { available: false } },
      openRequest: { type: 'date_change', status: 'pending', requestedCheckIn: '2027-01-20', requestedCheckOut: '2027-01-22' }
    }));
    expect(screen.getByTestId('winter-open-request')).toHaveTextContent('20 Jan 2027 – 22 Jan 2027');
    expect(screen.getByTestId('winter-withdraw')).toBeInTheDocument();
    cleanup();
    renderPage(payload({ latestRequest: { type: 'date_change', status: 'denied' } }));
    expect(screen.getByTestId('winter-latest')).toHaveTextContent(en.winterChoice.datesDenied);
  });

  it('Bulgarian page uses the Bulgarian statement and copy', () => {
    renderPage(payload(), 'bg');
    expect(screen.getByText(winterPreparation.choices.bg.keepStatement)).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(bg.winterChoice.title);
    expect(screen.getByTestId('winter-stay')).toHaveTextContent('2 нощувки');
  });
});
