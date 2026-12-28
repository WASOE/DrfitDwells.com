import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

afterEach(() => cleanup());

const getMock = vi.fn();
const postMock = vi.fn();

vi.mock('../services/api', () => ({
  default: {
    get: (...args) => getMock(...args),
    post: (...args) => postMock(...args)
  }
}));

vi.mock('react-router-dom', () => ({
  useParams: () => ({ token: 'T'.repeat(43) }),
  useOutletContext: () => null
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key) => key, i18n: { resolvedLanguage: 'en' } })
}));

vi.mock('../hooks/useSiteLanguage', () => ({
  useSiteLanguage: () => ({ language: 'en' })
}));

import ReservationCreditRequest from './ReservationCreditRequest';
import ReservationCreditRequestLookup from './ReservationCreditRequestLookup';

const TOKEN_PATH = `/public/reservation-credit-request/${encodeURIComponent('T'.repeat(43))}`;

function eligiblePayload(overrides = {}) {
  return {
    success: true,
    data: {
      booking: { reference: 'DW-20261215-ABC', checkIn: '2026-12-15', checkOut: '2026-12-18', destinationKey: 'cabin' },
      eligibility: { eligible: true, eligibleCreditCents: 20000, reasons: [] },
      ctaEnabled: true,
      request: { status: 'none' },
      ...overrides
    }
  };
}

describe('ReservationCreditRequest (guest token page)', () => {
  beforeEach(() => {
    getMock.mockReset();
    postMock.mockReset();
  });

  it('shows the convert CTA when eligible and creates a pending request', async () => {
    getMock
      .mockResolvedValueOnce({ data: eligiblePayload() })
      .mockResolvedValueOnce({ data: eligiblePayload({ ctaEnabled: false, request: { status: 'pending' } }) });

    render(<ReservationCreditRequest />);
    const cta = await screen.findByTestId('credit-request-convert');
    expect(cta).toBeInTheDocument();

    postMock.mockResolvedValueOnce({ data: { success: true, data: { status: 'pending' } } });
    fireEvent.click(cta);

    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(TOKEN_PATH, { reasonNote: null });
    });
    expect(await screen.findByTestId('credit-request-status')).toHaveTextContent('creditRequest.requested');
    expect(screen.getByTestId('credit-request-withdraw')).toBeInTheDocument();
  });

  it('shows withdraw control for a pending request and withdraws', async () => {
    getMock
      .mockResolvedValueOnce({ data: eligiblePayload({ ctaEnabled: false, request: { status: 'pending' } }) })
      .mockResolvedValueOnce({ data: eligiblePayload({ request: { status: 'withdrawn' } }) });

    render(<ReservationCreditRequest />);
    const withdraw = await screen.findByTestId('credit-request-withdraw');
    postMock.mockResolvedValueOnce({ data: { success: true, data: { status: 'withdrawn' } } });
    fireEvent.click(withdraw);

    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(`${TOKEN_PATH}/withdraw`);
    });
    expect(await screen.findByTestId('credit-request-status')).toHaveTextContent('creditRequest.withdrawn');
  });

  it('shows invalid state for an invalid token', async () => {
    getMock.mockRejectedValueOnce({ response: { status: 400, data: { reason: 'invalid_token' } } });
    render(<ReservationCreditRequest />);
    expect(await screen.findByText('creditRequest.invalid')).toBeInTheDocument();
  });

  it('shows disabled state when the service returns 404', async () => {
    getMock.mockRejectedValueOnce({ response: { status: 404 } });
    render(<ReservationCreditRequest />);
    expect(await screen.findByText('creditRequest.disabled')).toBeInTheDocument();
  });

  it('hides the CTA and reports ineligibility when not eligible', async () => {
    getMock.mockResolvedValueOnce({
      data: eligiblePayload({ eligibility: { eligible: false, eligibleCreditCents: 0, reasons: ['NO_ELIGIBLE_VALUE'] }, ctaEnabled: false })
    });
    render(<ReservationCreditRequest />);
    expect(await screen.findByText('creditRequest.notEligible')).toBeInTheDocument();
    expect(screen.queryByTestId('credit-request-convert')).not.toBeInTheDocument();
  });
});

describe('ReservationCreditRequestLookup (manual fallback)', () => {
  beforeEach(() => {
    postMock.mockReset();
  });

  it('submits identification details and shows the generic response', async () => {
    postMock.mockResolvedValueOnce({ data: { success: true } });
    render(<ReservationCreditRequestLookup />);

    fireEvent.change(screen.getByLabelText('creditRequest.reservationReference'), {
      target: { value: 'DW-20261215-ABC' }
    });
    fireEvent.change(screen.getByLabelText('creditRequest.fullName'), {
      target: { value: 'Ada Lovelace' }
    });
    fireEvent.change(screen.getByLabelText('creditRequest.bookingEmail'), {
      target: { value: 'ada@example.test' }
    });
    fireEvent.change(screen.getByLabelText('creditRequest.arrivalDate'), {
      target: { value: '2026-12-15' }
    });
    fireEvent.click(screen.getByText('creditRequest.sendLink'));

    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith('/public/reservation-credit-request/lookup', {
        reservationReference: 'DW-20261215-ABC',
        fullName: 'Ada Lovelace',
        bookingEmail: 'ada@example.test',
        arrivalDate: '2026-12-15',
        language: 'en'
      });
    });
    expect(await screen.findByTestId('credit-lookup-sent')).toHaveTextContent('creditRequest.lookupGeneric');
  });
});
