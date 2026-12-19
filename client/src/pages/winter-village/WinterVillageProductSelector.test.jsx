import { describe, expect, it, vi, afterEach, beforeEach } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useState } from 'react';
import WinterVillageProductSelector from './components/WinterVillageProductSelector';
import WinterVillageDates from './components/WinterVillageDates';
import WinterVillagePreviewModal from './components/WinterVillagePreviewModal';
import WinterVillageHero from './components/WinterVillageHero';
import WinterVillageFacilities from './components/WinterVillageFacilities';
import Footer from '../../components/Footer';
import { calculateWinterVillageTotal } from './winterVillageCalculator';
import { WINTER_VILLAGE_PAYMENT, WINTER_VILLAGE_CALCULATOR } from './winterVillageConfig';
import './winter-village.css';

afterEach(() => {
  cleanup();
  document.body.style.overflow = '';
  vi.unstubAllGlobals();
});

function DatesAndSelectorHarness() {
  const [selectedProductId, setSelectedProductId] = useState('stay');
  return (
    <>
      <WinterVillageDates onSelectDate={(productId) => setSelectedProductId(productId)} />
      <WinterVillageProductSelector
        selectedProductId={selectedProductId}
        onSelectProduct={setSelectedProductId}
        onRequestReserve={vi.fn()}
      />
    </>
  );
}

describe('WinterVillageProductSelector', () => {
  it('switches products and updates the panel heading', () => {
    const onSelectProduct = vi.fn();
    const { rerender } = render(
      <WinterVillageProductSelector
        selectedProductId="stay"
        onSelectProduct={onSelectProduct}
        onRequestReserve={vi.fn()}
      />
    );

    expect(screen.getByRole('heading', { level: 3, name: 'Winter Cabin Stay' })).toBeInTheDocument();
    expect(screen.getByText(WINTER_VILLAGE_CALCULATOR.totalLabel).parentElement).toHaveTextContent(
      '€190'
    );

    fireEvent.click(screen.getByRole('tab', { name: /Christmas in The Valley/i }));
    expect(onSelectProduct).toHaveBeenCalledWith('christmas');

    rerender(
      <WinterVillageProductSelector
        selectedProductId="christmas"
        onSelectProduct={onSelectProduct}
        onRequestReserve={vi.fn()}
      />
    );

    expect(
      screen.getByRole('heading', { level: 3, name: 'Christmas in The Valley' })
    ).toBeInTheDocument();
    expect(screen.getByText(WINTER_VILLAGE_CALCULATOR.totalLabel).parentElement).toHaveTextContent(
      '€790'
    );
  });

  it('opens checkout with full-payment BOOK AND PAY CTA', () => {
    const onRequestReserve = vi.fn();
    render(
      <WinterVillageProductSelector
        selectedProductId="parent-child"
        onSelectProduct={vi.fn()}
        onRequestReserve={onRequestReserve}
      />
    );

    expect(screen.getByText(WINTER_VILLAGE_CALCULATOR.totalLabel).parentElement).toHaveTextContent(
      '€420'
    );
    fireEvent.click(screen.getByRole('button', { name: /BOOK AND PAY €420/i }));
    expect(onRequestReserve).toHaveBeenCalledTimes(1);
    expect(onRequestReserve.mock.calls[0][0].quote.total).toBe(420);
    expect(onRequestReserve.mock.calls[0][0].quote.deposit).toBeUndefined();
    expect(screen.queryByText(/deposit/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/reservation request/i)).not.toBeInTheDocument();
  });

  it('shows full-payment explanation copy', () => {
    render(
      <WinterVillageProductSelector
        selectedProductId="stay"
        onSelectProduct={vi.fn()}
        onRequestReserve={vi.fn()}
      />
    );
    expect(screen.getByText(WINTER_VILLAGE_PAYMENT.termsBody)).toBeInTheDocument();
    expect(screen.getByText(WINTER_VILLAGE_PAYMENT.checkoutSummary)).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: /Book your winter stay/i })).toBeInTheDocument();
  });

  it('moves keyboard focus to the selected product tab on arrow keys', async () => {
    const Harness = () => {
      const [selectedProductId, setSelectedProductId] = useState('stay');
      return (
        <WinterVillageProductSelector
          selectedProductId={selectedProductId}
          onSelectProduct={setSelectedProductId}
          onRequestReserve={vi.fn()}
        />
      );
    };

    render(<Harness />);

    const stayTab = screen.getByRole('tab', { name: /Winter Cabin Stay/i });
    stayTab.focus();
    expect(stayTab).toHaveFocus();

    fireEvent.keyDown(stayTab, { key: 'ArrowRight' });

    await waitFor(() => {
      const parentTab = screen.getByRole('tab', { name: /Parent & Child Winter Weekend/i });
      expect(parentTab).toHaveAttribute('aria-selected', 'true');
      expect(parentTab).toHaveFocus();
      expect(parentTab).toHaveAttribute('tabindex', '0');
    });

    expect(
      screen.getByRole('heading', { level: 3, name: 'Parent & Child Winter Weekend' })
    ).toBeInTheDocument();
    expect(screen.getByText(WINTER_VILLAGE_CALCULATOR.totalLabel).parentElement).toHaveTextContent(
      '€420'
    );
  });

  it('exposes stepper groups without invalid htmlFor labels', () => {
    render(
      <WinterVillageProductSelector
        selectedProductId="stay"
        onSelectProduct={vi.fn()}
        onRequestReserve={vi.fn()}
      />
    );

    const nightsGroup = screen.getByRole('group', { name: 'Nights' });
    expect(nightsGroup).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Decrease Nights' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Increase Nights' })).toBeEnabled();
    expect(document.querySelector('label[for]')).toBeNull();
  });

  it('offers purchasable wellness add-on for Winter Cabin Stay', () => {
    render(
      <WinterVillageProductSelector
        selectedProductId="stay"
        onSelectProduct={vi.fn()}
        onRequestReserve={vi.fn()}
      />
    );

    const checkbox = screen.getByRole('checkbox', {
      name: /Add a sauna and hot-tub session/i
    });
    expect(checkbox).toBeInTheDocument();
    fireEvent.click(checkbox);
    expect(screen.getByText(WINTER_VILLAGE_CALCULATOR.totalLabel).parentElement).toHaveTextContent(
      '€235'
    );
  });
});

describe('WinterVillageDates', () => {
  it('selects the matching product when a date button is clicked', () => {
    const onSelectDate = vi.fn();
    render(<WinterVillageDates onSelectDate={onSelectDate} />);

    fireEvent.click(screen.getByRole('button', { name: /Check availability/i }));
    expect(onSelectDate).toHaveBeenCalledWith('stay', 'private-season');

    fireEvent.click(screen.getByRole('button', { name: /Reserve Christmas/i }));
    expect(onSelectDate).toHaveBeenCalledWith('christmas', 'christmas');

    const weekendButtons = screen.getAllByRole('button', { name: /Reserve the weekend/i });
    expect(weekendButtons).toHaveLength(2);
    fireEvent.click(weekendButtons[0]);
    expect(onSelectDate).toHaveBeenCalledWith('parent-child', 'parent-child-jan');
    fireEvent.click(weekendButtons[1]);
    expect(onSelectDate).toHaveBeenCalledWith('parent-child', 'deep-winter');
  });

  it('Deep Winter Weekend selects Parent & Child and shows package pricing', () => {
    render(<DatesAndSelectorHarness />);

    const deepWinterRow = screen
      .getByRole('heading', { name: 'Deep Winter Parent & Child Weekend' })
      .closest('li');
    fireEvent.click(deepWinterRow.querySelector('button'));

    expect(
      screen.getAllByRole('heading', { level: 3, name: 'Parent & Child Winter Weekend' }).length
    ).toBeGreaterThan(0);
    expect(screen.getByRole('tab', { name: /Parent & Child Winter Weekend/i })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(screen.getByText(WINTER_VILLAGE_CALCULATOR.totalLabel).parentElement).toHaveTextContent(
      '€420'
    );
  });
});

describe('WinterVillagePreviewModal', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            kind: 'cabinType',
            cabinTypeId: 'type1',
            slug: 'a-frame'
          }
        })
      }))
    );
  });

  it('moves focus inside on open, traps Tab, closes on Escape, and restores focus', async () => {
    const quote = calculateWinterVillageTotal({
      productId: 'stay',
      accommodationId: 'a-frame',
      nights: 2
    });

    function ModalHarness() {
      const [open, setOpen] = useState(false);
      return (
        <MemoryRouter>
          <button type="button" onClick={() => setOpen(true)}>
            Open preview
          </button>
          <WinterVillagePreviewModal
            open={open}
            onClose={() => setOpen(false)}
            selection={{
              productId: 'stay',
              accommodationId: 'a-frame',
              nights: 2,
              guests: 2,
              adults: 2,
              children4to12: 0,
              under4: 0,
              wellnessSelected: false,
              quote,
              dateLabel: '11 to 13 December 2026',
              checkIn: '2026-12-11',
              dateId: 'opening'
            }}
          />
        </MemoryRouter>
      );
    }

    render(<ModalHarness />);
    const opener = screen.getByRole('button', { name: 'Open preview' });
    opener.focus();
    fireEvent.click(opener);

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveTextContent(/Confirm your winter stay/i);
    expect(dialog).toHaveTextContent(/Review your stay, enter your details/i);
    expect(dialog).toHaveTextContent(/You are paying the complete price/i);
    expect(dialog).toHaveTextContent(/Total to pay/i);
    expect(dialog).not.toHaveTextContent(/deposit/i);
    expect(dialog).not.toHaveTextContent(/reservation request/i);
    expect(dialog).not.toHaveTextContent(/Bookings are not open yet/i);

    const closeButtons = screen.getAllByRole('button', { name: 'Close' });
    await waitFor(() => {
      expect(closeButtons[0]).toHaveFocus();
    });

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(opener).toHaveFocus();
    });
  });
});

describe('Winter Village sales proof', () => {
  it('shows Drift & Dwells ratings under hero package choices', () => {
    render(<WinterVillageHero onViewPackage={vi.fn()} onExplorePackages={vi.fn()} />);

    expect(screen.getByText(/4\.95 on Airbnb/i)).toBeInTheDocument();
    expect(screen.getByText(/Ratings across Drift & Dwells stays/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Check availability/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Reserve the weekend/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Reserve Christmas/i })).toBeInTheDocument();
  });

  it('presents sauna and hot tubs as committed facilities', () => {
    render(<WinterVillageFacilities />);
    expect(screen.getByRole('heading', { name: /Wood-fired sauna/i })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Two outdoor hot tubs/i })).toBeInTheDocument();
    expect(screen.getByText(/ready before the first winter guests arrive/i)).toBeInTheDocument();
    expect(screen.queryByText(/€15,?000/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/fundraising/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/planned facilities/i)).not.toBeInTheDocument();
  });

  it('renders dynamic copyright year in the footer', () => {
    render(
      <MemoryRouter>
        <Footer />
      </MemoryRouter>
    );
    const year = new Date().getFullYear();
    expect(screen.getByText(new RegExp(`© ${year} Drift & Dwells`, 'i'))).toBeInTheDocument();
  });
});
