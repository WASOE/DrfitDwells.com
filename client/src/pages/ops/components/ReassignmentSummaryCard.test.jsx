import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import ReassignmentSummaryCard from './ReassignmentSummaryCard';
import { opsWriteAPI } from '../../../services/opsApi';

vi.mock('../../../services/opsApi', () => ({
  opsWriteAPI: { markRebookDifferencePaid: vi.fn() }
}));

const replacement = {
  role: 'replacement', stayChangeId: 'sc1', originalBookingId: 'orig', replacementBookingId: 'repl',
  settlementType: 'paid_upgrade', originalPriceCents: 20000, destinationPriceCents: 30000,
  differenceCents: 10000, transferredValueCents: 20000, waivedUpgradeCents: 0,
  additionalChargeCents: 10000, additionalChargeMethod: 'bank_transfer', notRefundedCents: 0,
  newTotalCents: 30000,
  difference: { amountCents: 10000, agreedMethod: 'bank_transfer', paid: false, outstandingCents: 10000 }
};

function renderCard(props) {
  return render(<MemoryRouter><ReassignmentSummaryCard reservationId="repl" {...props} /></MemoryRouter>);
}

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe('reassignment summary', () => {
  it('shows prices, links the original reservation and records the outstanding difference', async () => {
    opsWriteAPI.markRebookDifferencePaid.mockResolvedValue({ data: { data: {} } });
    const onRecorded = vi.fn();
    renderCard({ reassignment: replacement, canRecordPayment: true, onRecorded });
    expect(screen.getByText(/Upgrade difference outstanding/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'original reservation' })).toHaveAttribute('href', '/ops/reservations/orig');
    expect(screen.getByTestId('reassignment-summary')).toHaveTextContent(/Original booking price.*200/);
    fireEvent.click(screen.getByRole('button', { name: 'Mark difference as paid' }));
    expect(screen.getByLabelText('Received via')).toHaveValue('bank_transfer');
    fireEvent.change(screen.getByLabelText('Received via'), { target: { value: 'revolut' } });
    fireEvent.change(screen.getByLabelText('Reference (optional)'), { target: { value: 'R-123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Record payment' }));
    await waitFor(() => expect(opsWriteAPI.markRebookDifferencePaid).toHaveBeenCalledWith('repl', {
      method: 'revolut', reference: 'R-123'
    }));
    expect(onRecorded).toHaveBeenCalledOnce();
  });

  it('offers no payment action once paid, without permission, or on the original side', () => {
    const paid = { ...replacement, difference: { ...replacement.difference, paid: true, outstandingCents: 0, paidMethod: 'revolut' } };
    const { unmount } = renderCard({ reassignment: paid, canRecordPayment: true });
    expect(screen.queryByRole('button', { name: 'Mark difference as paid' })).toBeNull();
    expect(screen.getByText(/paid via Revolut/)).toBeInTheDocument();
    unmount();
    renderCard({ reassignment: replacement, canRecordPayment: false });
    expect(screen.queryByRole('button', { name: 'Mark difference as paid' })).toBeNull();
    cleanup();
    renderCard({ reassignment: { ...replacement, role: 'original', difference: null }, canRecordPayment: true });
    expect(screen.queryByRole('button', { name: 'Mark difference as paid' })).toBeNull();
    expect(screen.getByRole('link', { name: 'replacement reservation' })).toHaveAttribute('href', '/ops/reservations/repl');
  });

  it('offers no payment action on a cancelled replacement', () => {
    renderCard({ reassignment: replacement, reservationStatus: 'cancelled', canRecordPayment: true });
    expect(screen.queryByRole('button', { name: 'Mark difference as paid' })).toBeNull();
  });
});
