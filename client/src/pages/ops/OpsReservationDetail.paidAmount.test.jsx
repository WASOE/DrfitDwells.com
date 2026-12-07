import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import OpsReservationDetail from './OpsReservationDetail';
import { OPS_RESERVATION_ACTIONS } from './utils/opsReservationPermissions';

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useParams: () => ({ id: '507f1f77bcf86cd799439011' })
  };
});

vi.mock('../../context/OpsSessionContext', () => ({
  useOpsSession: vi.fn()
}));

vi.mock('../../services/opsApi', () => ({
  opsReadAPI: {
    reservationDetail: vi.fn(),
    reservationEmailEvents: vi.fn(),
    reservationMessagingSummary: vi.fn()
  },
  opsWriteAPI: {}
}));

vi.mock('../../services/api', () => ({
  default: {
    patch: vi.fn()
  }
}));

import { useOpsSession } from '../../context/OpsSessionContext';
import { opsReadAPI } from '../../services/opsApi';

const ID = '507f1f77bcf86cd799439011';

function detailPayload({ financialSummary = null, cancellationSettlement = null } = {}) {
  return {
    data: {
      data: {
        reservation: {
          reservationId: ID,
          reservationStatus: 'confirmed',
          checkInDateOnly: '2026-07-01',
          checkOutDateOnly: '2026-07-05',
          guest: { email: 'guest@example.com' },
          cabinId: '507f1f77bcf86cd7994390cc',
          cabinTypeId: null,
          unitId: null
        },
        cabinSummary: {
          cabinId: '507f1f77bcf86cd7994390cc',
          cabinTypeId: null,
          unitId: null,
          name: 'Lux Cabin',
          unitLabel: null,
          displayName: 'Lux Cabin',
          location: 'Valley'
        },
        guestDetail: {
          firstName: 'Test',
          lastName: 'Guest',
          email: 'guest@example.com',
          phone: ''
        },
        financialSummary,
        cancellationSettlement,
        stayPropertyKind: 'cabin'
      }
    }
  };
}

async function renderDetail(payload) {
  opsReadAPI.reservationDetail.mockResolvedValue(payload);
  opsReadAPI.reservationEmailEvents.mockResolvedValue({
    data: { data: { events: [], pagination: { page: 1, totalPages: 1 } } }
  });
  opsReadAPI.reservationMessagingSummary.mockResolvedValue({
    data: { data: { jobs: [] } }
  });

  render(
    <MemoryRouter>
      <OpsReservationDetail />
    </MemoryRouter>
  );

  await waitFor(() => {
    expect(screen.getByRole('button', { name: 'Cancel reservation' })).toBeTruthy();
  });
}

async function openCancelModalWithOutcome(label) {
  fireEvent.click(screen.getByRole('button', { name: 'Cancel reservation' }));
  const radio = await screen.findByRole('radio', { name: label });
  fireEvent.click(radio);
  return radio;
}

describe('OpsReservationDetail paid amount visibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useOpsSession.mockReturnValue({ actions: [OPS_RESERVATION_ACTIONS.CANCEL] });
  });

  afterEach(() => {
    cleanup();
  });

  it('shows the guest paid amount in the cancel modal and prefills the stay credit amount', async () => {
    await renderDetail(
      detailPayload({
        financialSummary: { currency: 'EUR', totalCents: 48000, paidCents: 32000, remainingCents: 16000 }
      })
    );

    await openCancelModalWithOutcome('Issue stay credit now');

    const note = await screen.findByTestId('cancel-paid-amount');
    expect(note.textContent).toContain('Guest paid €320.00');

    await waitFor(() => {
      expect(screen.getByLabelText('Stay credit amount (EUR) *').value).toBe('320.00');
    });
  });

  it('prefills the cash refund amount with the paid amount', async () => {
    await renderDetail(
      detailPayload({
        financialSummary: { currency: 'EUR', totalCents: 48000, paidCents: 15000, remainingCents: 33000 }
      })
    );

    await openCancelModalWithOutcome('Cash refund pending');

    await waitFor(() => {
      expect(screen.getByLabelText('Refund amount (EUR)').value).toBe('150.00');
    });
  });

  it('does not prefill or advertise a paid amount when nothing has been paid', async () => {
    await renderDetail(
      detailPayload({
        financialSummary: { currency: 'EUR', totalCents: 48000, paidCents: 0, remainingCents: 48000 }
      })
    );

    await openCancelModalWithOutcome('Issue stay credit now');

    await waitFor(() => {
      expect(screen.queryByTestId('cancel-paid-amount')).toBeNull();
    });
    expect(screen.getByLabelText('Stay credit amount (EUR) *').value).toBe('');
  });

  it('falls back to the split payment paidCents when financialSummary is absent', async () => {
    const payload = detailPayload();
    payload.data.data.splitPayment = {
      paymentSettlementStatus: 'partial',
      paymentChoice: 'split',
      totalCents: 48000,
      paidCents: 24000,
      remainingCents: 24000
    };
    await renderDetail(payload);

    await openCancelModalWithOutcome('Issue stay credit now');

    const note = await screen.findByTestId('cancel-paid-amount');
    expect(note.textContent).toContain('Guest paid €240.00');
  });

  it('surfaces the guest paid amount on the settlement facts panel', async () => {
    await renderDetail(
      detailPayload({
        financialSummary: { currency: 'EUR', totalCents: 48000, paidCents: 32000, remainingCents: 16000 },
        cancellationSettlement: {
          outcome: 'credits_issued',
          creditAmountCents: 32000
        }
      })
    );

    await waitFor(() => {
      expect(screen.getByText('Guest paid')).toBeTruthy();
    });
    const paidValue = screen.getByText('Guest paid').parentElement.querySelector(
      '.ops-rd-fact__value'
    );
    expect(paidValue.textContent).toBe('€320.00');
  });
});
