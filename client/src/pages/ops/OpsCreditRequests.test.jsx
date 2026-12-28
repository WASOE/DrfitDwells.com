// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const getMock = vi.fn();
const postMock = vi.fn();
vi.mock('../../services/api', () => ({
  default: { get: (...a) => getMock(...a), post: (...a) => postMock(...a) }
}));

import OpsCreditRequests from './OpsCreditRequests';

const NOW = new Date('2026-12-28T12:00:00Z');
const LIST = {
  pendingCount: 2, processingCount: 0, needsReviewCount: 0,
  items: [
    { id: 'r1', requestType: 'date_change', origin: 'winter_choice', status: 'pending', guestFirstName: 'Ada', propertyName: 'Stone House',
      requestedAt: new Date(NOW.getTime() - 12 * 60000).toISOString(),
      stay: { checkIn: '2027-01-15', checkOut: '2027-01-17' }, requestedDates: { checkIn: '2027-01-22', checkOut: '2027-01-24' } },
    { id: 'r2', requestType: 'credit', origin: 'winter_choice', status: 'needs_review', blockedCode: 'RESTORATION_TOTAL_MISMATCH', guestFirstName: 'Boris', propertyName: 'Lux Cabin',
      requestedAt: new Date(NOW.getTime() - 2 * 3600000).toISOString(), creditCents: 24000,
      stay: { checkIn: '2027-01-22', checkOut: '2027-01-25' }, requestedDates: null }
  ]
};
const dateDetail = (over = {}) => ({
  id: 'r1', requestType: 'date_change', status: 'pending',
  booking: { guestName: 'Ada Example', status: 'confirmed' },
  dateChange: {
    propertyName: 'Stone House', nights: 2, guest: { firstName: 'Ada' },
    oldDates: { checkIn: '2027-01-15', checkOut: '2027-01-17' }, newDates: { checkIn: '2027-01-22', checkOut: '2027-01-24' },
    bookingTotalCents: 18000, paidSoFarCents: null, newDatesPriceCents: 19000, availableNow: true, ...over
  }
});
const creditDetail = {
  id: 'r2', requestType: 'credit', origin: 'winter_choice', status: 'needs_review',
  booking: { guestFirstName: 'Boris', propertyName: 'Lux Cabin', nights: 3, status: 'confirmed', stay: { checkIn: '2027-01-22', checkOut: '2027-01-25' } },
  eligibility: { eligible: true }, recoverable: { newCreditCents: 24000, restorationCents: 0, totalRecoverableCents: 24000 },
  execution: { blockedCode: 'RESTORATION_TOTAL_MISMATCH' }, processing: {}
};

function mockGets(detail) {
  getMock.mockImplementation((url) => {
    if (url === '/ops/reservations/credit-requests') return Promise.resolve({ data: { data: LIST } });
    if (url === '/ops/reservations/winter-acknowledgements') {
      return Promise.resolve({ data: { data: { items: [{ bookingId: 'b9', guestName: 'Cara Example', propertyName: 'Lux Cabin', checkIn: '2027-01-08', checkOut: '2027-01-10' }] } } });
    }
    return Promise.resolve({ data: { data: url.endsWith('/r2') ? creditDetail : detail } });
  });
}

beforeEach(() => {
  getMock.mockReset(); postMock.mockReset();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  window.scrollTo = vi.fn();
});
afterEach(() => { vi.useRealTimers(); cleanup(); });

describe('OPS guest requests (approved design)', () => {
  it('list: who wants what, when, and who keeps their booking', async () => {
    mockGets(dateDetail());
    render(<MemoryRouter><OpsCreditRequests /></MemoryRouter>);
    const rows = await screen.findAllByTestId('request-row');
    expect(rows[0]).toHaveTextContent('Ada wants other dates');
    expect(rows[0]).toHaveTextContent('15 to 17 Jan becomes 22 to 24 Jan');
    expect(rows[0]).toHaveTextContent('Stone House, asked 12 minutes ago');
    expect(rows[1]).toHaveTextContent('Boris wants credit');
    expect(rows[1]).toHaveTextContent('€240 for the stay on 22 to 25 Jan');
    expect(rows[1]).toHaveTextContent('needs review · RESTORATION_TOTAL_MISMATCH');
    expect(screen.getByText('2 guests are waiting for your answer')).toBeInTheDocument();
    expect(await screen.findByTestId('winter-kept-list')).toHaveTextContent('Cara, Lux Cabin');
    fireEvent.click(screen.getByTestId('toggle-answered'));
    await waitFor(() => expect(getMock).toHaveBeenCalledWith('/ops/reservations/credit-requests', expect.objectContaining({ params: { status: 'all' } })));
  });

  it('date change: Booking total and Paid so far separately, "You give up" only when the new dates cost more', async () => {
    mockGets(dateDetail());
    render(<MemoryRouter initialEntries={['/ops/credit-requests?requestId=r1']}><OpsCreditRequests /></MemoryRouter>);
    await screen.findByTestId('date-change-detail');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Ada wants other dates');
    expect(screen.getByTestId('date-change-old')).toHaveTextContent('Fri 15 to Sun 17 Jan');
    expect(screen.getByTestId('date-change-new')).toHaveTextContent('Fri 22 to Sun 24 Jan');
    expect(screen.getByText('These dates are still free')).toBeInTheDocument();
    expect(screen.getByTestId('date-change-total')).toHaveTextContent('€180');
    expect(screen.getByTestId('date-change-paid')).toHaveTextContent('Unknown');
    expect(screen.getByTestId('date-change-price')).toHaveTextContent('€190');
    expect(screen.getByTestId('date-change-gives-up')).toHaveTextContent('If you accept, Ada still pays €180. You give up €10.');
    expect(screen.queryByText(/total paid/i)).toBeNull();
    cleanup();
    mockGets(dateDetail({ newDatesPriceCents: 17000 }));
    render(<MemoryRouter initialEntries={['/ops/credit-requests?requestId=r1']}><OpsCreditRequests /></MemoryRouter>);
    await screen.findByTestId('date-change-detail');
    expect(screen.queryByTestId('date-change-gives-up')).toBeNull();
    cleanup();
    mockGets(dateDetail({ newDatesPriceCents: null }));
    render(<MemoryRouter initialEntries={['/ops/credit-requests?requestId=r1']}><OpsCreditRequests /></MemoryRouter>);
    await screen.findByTestId('date-change-detail');
    expect(screen.getByTestId('date-change-price')).toHaveTextContent('Unknown');
    expect(screen.queryByTestId('date-change-gives-up')).toBeNull();
  });

  it('accept: dates taken in the meantime are explained', async () => {
    mockGets(dateDetail());
    postMock.mockRejectedValueOnce({ response: { data: { code: 'DATES_UNAVAILABLE' } } });
    render(<MemoryRouter initialEntries={['/ops/credit-requests?requestId=r1']}><OpsCreditRequests /></MemoryRouter>);
    await screen.findByTestId('date-change-detail');
    fireEvent.click(screen.getByTestId('date-change-accept'));
    await waitFor(() => expect(postMock).toHaveBeenCalledWith('/ops/reservations/credit-requests/r1/approve', {}, expect.anything()));
    expect(await screen.findByRole('alert')).toHaveTextContent('no longer available. Nothing was changed');
  });

  it('credit request in the same style keeps the review information', async () => {
    mockGets(dateDetail());
    render(<MemoryRouter initialEntries={['/ops/credit-requests?requestId=r2']}><OpsCreditRequests /></MemoryRouter>);
    await screen.findByTestId('credit-request-detail');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Boris wants credit');
    expect(screen.getByText('Lux Cabin, 3 nights')).toBeInTheDocument();
    expect(screen.getByText('Fri 22 to Mon 25 Jan')).toBeInTheDocument();
    expect(screen.getByTestId('credit-amount')).toHaveTextContent('€240');
    expect(screen.getByTestId('credit-blocked-reason')).toHaveTextContent('RESTORATION_TOTAL_MISMATCH');
    expect(screen.getByTestId('credit-approve')).toBeEnabled();
    expect(screen.getByTestId('credit-deny')).toBeDisabled();
  });
});
