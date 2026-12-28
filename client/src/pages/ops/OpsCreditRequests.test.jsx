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

const LIST = {
  pendingCount: 2, processingCount: 0, needsReviewCount: 0,
  items: [
    { id: 'r1', requestType: 'date_change', origin: 'winter_choice', status: 'pending', guestName: 'Ada Guest',
      stay: { checkIn: '2027-01-15', checkOut: '2027-01-17' }, requestedDates: { checkIn: '2027-01-22', checkOut: '2027-01-24' } },
    { id: 'r2', requestType: 'credit', origin: 'winter_choice', status: 'pending', guestName: 'Bob Guest',
      stay: { checkIn: '2027-02-01', checkOut: '2027-02-03' }, requestedDates: null }
  ]
};
const DETAIL = {
  id: 'r1', requestType: 'date_change', status: 'pending',
  booking: { guestName: 'Ada Guest', status: 'confirmed' },
  dateChange: {
    propertyName: 'Stone House', oldDates: { checkIn: '2027-01-15', checkOut: '2027-01-17' },
    newDates: { checkIn: '2027-01-22', checkOut: '2027-01-24' }, bookingTotalCents: 20000, paidSoFarCents: null, newDatesPriceCents: 24000, availableNow: true
  }
};

function mockGets({ detail = DETAIL } = {}) {
  getMock.mockImplementation((url) => {
    if (url === '/ops/reservations/credit-requests') return Promise.resolve({ data: { data: LIST } });
    if (url === '/ops/reservations/winter-acknowledgements') {
      return Promise.resolve({ data: { data: { items: [{ bookingId: 'b9', guestName: 'Cara', propertyName: 'Lux Cabin', checkIn: '2027-01-10', checkOut: '2027-01-12', acknowledgedAt: '2026-12-29T10:00:00Z', textVersion: 1, locale: 'bg' }] } } });
    }
    return Promise.resolve({ data: { data: detail } });
  });
}

beforeEach(() => { getMock.mockReset(); postMock.mockReset(); });
afterEach(() => cleanup());

describe('OPS guest requests', () => {
  it('one list for date changes and credit, with the kept winter bookings', async () => {
    mockGets();
    render(<MemoryRouter><OpsCreditRequests /></MemoryRouter>);
    const types = await screen.findAllByTestId('request-type');
    expect(types.map((n) => n.textContent)).toEqual(['Date change · winter', 'Credit · winter']);
    expect(screen.getByText(/Ada Guest/)).toHaveTextContent('→ 22 Jan 2027 – 24 Jan 2027');
    expect(await screen.findByTestId('winter-kept-list')).toHaveTextContent('Cara');
  });

  it('opens from the alert link and accepts a date change; taken dates are explained', async () => {
    mockGets();
    postMock.mockRejectedValueOnce({ response: { data: { code: 'DATES_UNAVAILABLE' } } });
    render(<MemoryRouter initialEntries={['/ops/credit-requests?requestId=r1']}><OpsCreditRequests /></MemoryRouter>);
    const detail = await screen.findByTestId('date-change-detail');
    expect(screen.getByTestId('date-change-old')).toHaveTextContent('15 Jan 2027 – 17 Jan 2027');
    expect(screen.getByTestId('date-change-new')).toHaveTextContent('22 Jan 2027 – 24 Jan 2027');
    expect(screen.getByTestId('date-change-price')).toHaveTextContent('€240.00');
    // Booking total and paid amount are separate; an unproven payment is "Unknown".
    expect(screen.getByTestId('date-change-total')).toHaveTextContent('€200.00');
    expect(screen.getByTestId('date-change-paid')).toHaveTextContent('Unknown');
    expect(detail).not.toHaveTextContent(/total paid/i);
    expect(detail).toHaveTextContent('No extra charge and no refund');
    fireEvent.click(screen.getByTestId('date-change-accept'));
    await waitFor(() => expect(postMock).toHaveBeenCalledWith('/ops/reservations/credit-requests/r1/approve', {}, expect.anything()));
    expect(await screen.findByText(/no longer available\. Nothing was changed/)).toBeInTheDocument();
  });
});
