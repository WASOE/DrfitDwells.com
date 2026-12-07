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

function financialSummary(overrides = {}) {
  return {
    currency: 'EUR',
    totalCents: 50000,
    originalCashPaidCents: 50000,
    nonCashCoverageCents: 0,
    previouslyRefundedCents: 0,
    maxRefundableCashCents: 50000,
    hasInstallments: false,
    cashPaidEvidence: 'confirmed',
    installmentPaidCents: null,
    refundableCashCappedByPolicy: false,
    ...overrides
  };
}

function detailPayload({ reservationStatus = 'confirmed', financialSummary, cancellationSettlement = null, splitPayment = null } = {}) {
  return {
    data: {
      data: {
        reservation: {
          reservationId: ID,
          reservationStatus,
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
        splitPayment,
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
}

async function openCancelAndChoose(label) {
  await waitFor(() => {
    expect(screen.getByRole('button', { name: 'Cancel reservation' })).toBeTruthy();
  });
  fireEvent.click(screen.getByRole('button', { name: 'Cancel reservation' }));
  const radio = await screen.findByRole('radio', { name: label });
  fireEvent.click(radio);
  return radio;
}

describe('OpsReservationDetail financial summary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useOpsSession.mockReturnValue({ actions: [OPS_RESERVATION_ACTIONS.CANCEL] });
  });

  afterEach(() => {
    cleanup();
  });

  it('renders the four separated financial figures in the cancel modal', async () => {
    await renderDetail(
      detailPayload({
        financialSummary: financialSummary({
          originalCashPaidCents: 32000,
          nonCashCoverageCents: 18000,
          previouslyRefundedCents: 0,
          maxRefundableCashCents: 32000
        })
      })
    );

    await openCancelAndChoose('Issue stay credit now');

    const summary = await screen.findByTestId('cancel-financial-summary');
    expect(summary.textContent).toContain('Original cash paid');
    expect(summary.textContent).toContain('Non-cash coverage');
    expect(summary.textContent).toContain('Previously refunded');
    expect(summary.textContent).toContain('Max refundable cash');
    expect(summary.textContent).toContain('€320.00');
    expect(summary.textContent).toContain('€180.00');
  });

  it('prefills the stay credit amount with original cash paid, not the total', async () => {
    await renderDetail(
      detailPayload({
        financialSummary: financialSummary({
          totalCents: 50000,
          originalCashPaidCents: 32000,
          nonCashCoverageCents: 18000
        })
      })
    );

    await openCancelAndChoose('Issue stay credit now');

    const note = await screen.findByTestId('cancel-paid-amount');
    expect(note.textContent).toContain('Guest paid €320.00 in cash');

    await waitFor(() => {
      expect(screen.getByLabelText('Stay credit amount (EUR) *').value).toBe('320.00');
    });
  });

  it('prefills cash refund with max refundable cash, not the original payment', async () => {
    await renderDetail(
      detailPayload({
        financialSummary: financialSummary({
          originalCashPaidCents: 50000,
          previouslyRefundedCents: 20000,
          maxRefundableCashCents: 30000
        })
      })
    );

    await openCancelAndChoose('Cash refund pending');

    await waitFor(() => {
      expect(screen.getByLabelText('Refund amount (EUR)').value).toBe('300.00');
    });
  });

  it('does not silently raise a below-minimum stay credit to €100', async () => {
    await renderDetail(
      detailPayload({
        financialSummary: financialSummary({
          originalCashPaidCents: 5000,
          maxRefundableCashCents: 5000
        })
      })
    );

    await openCancelAndChoose('Issue stay credit now');

    await waitFor(() => {
      expect(screen.getByLabelText('Stay credit amount (EUR) *').value).toBe('50.00');
    });
    expect(screen.getByTestId('cancel-below-min-warning')).toBeTruthy();
  });

  it('does not prefill or annotate anything when nothing has been paid', async () => {
    await renderDetail(
      detailPayload({
        financialSummary: financialSummary({
          totalCents: 48000,
          originalCashPaidCents: 0,
          maxRefundableCashCents: 0
        })
      })
    );

    await openCancelAndChoose('Issue stay credit now');

    await waitFor(() => {
      expect(screen.queryByTestId('cancel-paid-amount')).toBeNull();
    });
    expect(screen.getByLabelText('Stay credit amount (EUR) *').value).toBe('');
  });

  it('treats legacy payloads without financialSummary as unverified and never prefills', async () => {
    await renderDetail(
      detailPayload({
        financialSummary: null,
        splitPayment: {
          paymentSettlementStatus: 'partial',
          paymentChoice: 'split',
          totalCents: 48000,
          paidCents: 24000,
          remainingCents: 24000
        }
      })
    );

    await openCancelAndChoose('Issue stay credit now');

    expect(screen.getByLabelText('Stay credit amount (EUR) *').value).toBe('');
    expect(screen.queryByTestId('cancel-paid-amount')).toBeNull();
    expect(screen.getByTestId('cancel-financial-summary-note').textContent).toContain(
      'Payment evidence unverified'
    );
  });

  it('surfaces the separated financial figures on the settlement facts panel', async () => {
    await renderDetail(
      detailPayload({
        reservationStatus: 'cancelled',
        financialSummary: financialSummary({
          originalCashPaidCents: 32000,
          nonCashCoverageCents: 8000,
          previouslyRefundedCents: 0,
          maxRefundableCashCents: 32000
        }),
        cancellationSettlement: { outcome: 'credits_issued', creditAmountCents: 32000 }
      })
    );

    await waitFor(() => {
      expect(screen.getByTestId('settlement-financial-summary')).toBeTruthy();
    });
    const summary = screen.getByTestId('settlement-financial-summary');
    expect(summary.textContent).toContain('Original cash paid');
    expect(summary.textContent).toContain('Non-cash coverage');
    expect(summary.textContent).toContain('Previously refunded');
    expect(summary.textContent).toContain('Max refundable cash');
  });
});

describe('OpsReservationDetail resolve settlement financial summary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useOpsSession.mockReturnValue({ actions: [OPS_RESERVATION_ACTIONS.CANCEL] });
  });

  afterEach(() => {
    cleanup();
  });

  async function openResolveModal() {
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Resolve settlement' })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Resolve settlement' }));
    await screen.findByRole('radio', { name: 'Issue stay credit now' });
  }

  it('renders the financial summary and prefills stay credit with original cash paid', async () => {
    await renderDetail(
      detailPayload({
        reservationStatus: 'cancelled',
        cancellationSettlement: { outcome: 'resolution_pending' },
        financialSummary: financialSummary({
          originalCashPaidCents: 32000,
          nonCashCoverageCents: 18000,
          maxRefundableCashCents: 32000
        })
      })
    );

    await openResolveModal();

    const summary = screen.getByTestId('resolve-financial-summary');
    expect(summary.textContent).toContain('Original cash paid');
    expect(summary.textContent).toContain('€320.00');

    fireEvent.click(screen.getByRole('radio', { name: 'Issue stay credit now' }));
    await waitFor(() => {
      expect(screen.getByLabelText('Stay credit amount (EUR) *').value).toBe('320.00');
    });
  });

  it('prefills the resolve cash refund with max refundable cash', async () => {
    await renderDetail(
      detailPayload({
        reservationStatus: 'cancelled',
        cancellationSettlement: { outcome: 'resolution_pending' },
        financialSummary: financialSummary({
          originalCashPaidCents: 50000,
          previouslyRefundedCents: 15000,
          maxRefundableCashCents: 35000
        })
      })
    );

    await openResolveModal();

    fireEvent.click(screen.getByRole('radio', { name: 'Cash refund pending' }));
    await waitFor(() => {
      expect(screen.getByLabelText('Refund amount (EUR)').value).toBe('350.00');
    });
  });
});

describe('OpsReservationDetail financial summary evidence & policy override', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useOpsSession.mockReturnValue({ actions: [OPS_RESERVATION_ACTIONS.CANCEL] });
  });

  afterEach(() => {
    cleanup();
  });

  it('does not prefill and shows Unavailable when payment evidence is missing', async () => {
    await renderDetail(
      detailPayload({
        financialSummary: financialSummary({
          originalCashPaidCents: 0,
          maxRefundableCashCents: 0,
          cashPaidEvidence: 'missing'
        })
      })
    );

    await openCancelAndChoose('Issue stay credit now');

    expect(screen.getByLabelText('Stay credit amount (EUR) *').value).toBe('');
    const summary = screen.getByTestId('cancel-financial-summary');
    expect(summary.textContent).toContain('Unavailable');
    expect(screen.getByTestId('cancel-financial-summary-note').textContent).toContain(
      'No recorded payment evidence'
    );
    expect(screen.queryByTestId('cancel-paid-amount')).toBeNull();
  });

  it('does not prefill and flags a discrepancy between installments and card cash', async () => {
    await renderDetail(
      detailPayload({
        financialSummary: financialSummary({
          originalCashPaidCents: 20000,
          installmentPaidCents: 30000,
          maxRefundableCashCents: 20000,
          cashPaidEvidence: 'discrepant',
          hasInstallments: true
        })
      })
    );

    await openCancelAndChoose('Cash refund pending');

    expect(screen.getByLabelText('Refund amount (EUR)').value).toBe('');
    const note = screen.getByTestId('cancel-financial-summary-note');
    expect(note.textContent).toContain('differ from recorded card cash');
  });

  it('communicates when the settlement policy caps the refundable cash', async () => {
    await renderDetail(
      detailPayload({
        financialSummary: financialSummary({
          originalCashPaidCents: 50000,
          maxRefundableCashCents: 30000,
          refundableCashCappedByPolicy: true
        })
      })
    );

    await openCancelAndChoose('Cash refund pending');

    const note = screen.getByTestId('cancel-financial-summary-note');
    expect(note.textContent).toContain('capped by the settlement policy');
  });

  it('warns about split settlement policy before any settlement cap exists', async () => {
    await renderDetail(
      detailPayload({
        financialSummary: financialSummary({
          originalCashPaidCents: 30000,
          maxRefundableCashCents: 30000,
          hasInstallments: true,
          isSplitPayment: true,
          refundableCashCappedByPolicy: false
        })
      })
    );

    await openCancelAndChoose('Cash refund pending');

    const note = screen.getByTestId('cancel-financial-summary-note');
    expect(note.textContent).toContain('Split-payment booking');
    expect(note.textContent).toContain('may cap or override');
  });

  it('does not prefill when cashPaidEvidence is absent from the payload', async () => {
    const summary = financialSummary({ originalCashPaidCents: 32000 });
    delete summary.cashPaidEvidence;
    await renderDetail(detailPayload({ financialSummary: summary }));

    await openCancelAndChoose('Issue stay credit now');

    expect(screen.getByLabelText('Stay credit amount (EUR) *').value).toBe('');
    expect(screen.queryByTestId('cancel-paid-amount')).toBeNull();
  });
});
