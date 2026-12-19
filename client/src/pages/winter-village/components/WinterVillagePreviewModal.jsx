import { createPortal } from 'react-dom';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { X } from 'lucide-react';
import { useWinterVillageLocale } from '../useWinterVillageLocale';
import { formatEuro } from '../winterVillageCalculator';
import { resolveWinterVillageStayDates } from '../winterVillageConfig';
import { CONFIRM_BOOKING_SIMPLE_KEY, buildConfirmSearchParams } from '../../../hooks/useBookingNavigation';
import { stayAPI } from '../../../services/api';
import { localizePath } from '../../../utils/localizedRoutes';
import { useSiteLanguage } from '../../../hooks/useSiteLanguage';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getFocusableElements(root) {
  if (!root) return [];
  return Array.from(root.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.hasAttribute('aria-hidden') && el.getAttribute('tabindex') !== '-1'
  );
}

/**
 * Review modal → existing ConfirmBooking full-payment checkout.
 */
export default function WinterVillagePreviewModal({ open, onClose, selection }) {
  const { previewModal: copy, payment, getProduct, accommodations } = useWinterVillageLocale();
  const { language } = useSiteLanguage();
  const navigate = useNavigate();
  const dialogRef = useRef(null);
  const closeRef = useRef(null);
  const previouslyFocusedRef = useRef(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const product = selection?.productId ? getProduct(selection.productId) : null;
  const accommodation = accommodations.find((item) => item.id === selection?.accommodationId);
  const quote = selection?.quote;

  useEffect(() => {
    if (!open) return undefined;

    setSubmitting(false);
    setError('');

    previouslyFocusedRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const focusTimer = window.setTimeout(() => {
      closeRef.current?.focus({ preventScroll: true });
    }, 0);

    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }

      if (event.key !== 'Tab') return;

      const root = dialogRef.current;
      if (!root) return;
      const focusables = getFocusableElements(root);
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;

      if (event.shiftKey) {
        if (active === first || !root.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !root.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);

    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
      const restore = previouslyFocusedRef.current;
      if (restore && typeof restore.focus === 'function') {
        restore.focus({ preventScroll: true });
      }
    };
  }, [open, onClose]);

  const handleContinue = async () => {
    if (!selection?.quote || !product) {
      setError(copy.errorLabel);
      return;
    }

    setSubmitting(true);
    setError('');

    try {
      const dates = resolveWinterVillageStayDates({
        productId: selection.productId,
        dateId: selection.dateId,
        checkIn: selection.checkIn,
        nights: selection.nights
      });

      const stayRes = await stayAPI.resolve(selection.accommodationId);
      const stayData = stayRes.data?.data || stayRes.data;
      const kind = stayData?.kind || stayData?.entityType;
      const entityId =
        stayData?.cabinTypeId ||
        stayData?.cabinId ||
        stayData?.id ||
        stayData?._id;
      const slug = stayData?.slug || selection.accommodationId;

      if (!entityId || !kind) {
        throw new Error('Unable to resolve accommodation for checkout');
      }

      const bookingEntityType = kind === 'cabinType' || kind === 'cabin-type' ? 'cabinType' : 'cabin';
      const adults = selection.adults;
      const children = Number(selection.children4to12 || 0) + Number(selection.under4 || 0);
      const searchCriteria = {
        checkIn: dates.checkIn,
        checkOut: dates.checkOut,
        adults,
        children
      };
      const confirmPath = localizePath(`/stays/${slug}/confirm`, language);
      const winterVillage = {
        productId: selection.productId,
        dateId: dates.dateId,
        accommodationId: selection.accommodationId,
        adults: selection.adults,
        children4to12: selection.children4to12,
        under4: selection.under4,
        guests: selection.guests,
        wellnessSelected: Boolean(selection.wellnessSelected),
        nights: selection.nights
      };

      const payload = {
        cabinId: entityId,
        bookingEntityId: entityId,
        bookingEntityType,
        bookingEntitySlug: slug,
        confirmPath,
        searchCriteria,
        selectedExpKeys: [],
        winterVillage
      };

      try {
        sessionStorage.setItem(CONFIRM_BOOKING_SIMPLE_KEY, JSON.stringify(payload));
      } catch {
        /* ignore */
      }

      const params = buildConfirmSearchParams(searchCriteria);
      const qs = params.toString();
      onClose();
      navigate(qs ? `${confirmPath}?${qs}` : confirmPath, { state: payload });
    } catch (err) {
      setError(err?.response?.data?.message || err?.message || copy.errorLabel);
      setSubmitting(false);
    }
  };

  if (!open || typeof document === 'undefined') return null;

  const dates = selection
    ? resolveWinterVillageStayDates({
        productId: selection.productId,
        dateId: selection.dateId,
        checkIn: selection.checkIn,
        nights: selection.nights
      })
    : null;

  return createPortal(
    <div className="winter-village-page">
      <div
        className="wv-modal-backdrop"
        role="presentation"
        data-wv-modal-backdrop="true"
        onClick={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="wv-preview-modal-title"
          className="wv-modal wv-modal--wide"
          data-wv-modal="true"
        >
          <div className="wv-modal-head">
            <h2 id="wv-preview-modal-title" className="wv-modal-title">
              {copy.title}
            </h2>
            <button
              ref={closeRef}
              type="button"
              onClick={onClose}
              className="wv-modal-x"
              aria-label={copy.closeLabel}
            >
              <X className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>

          <p className="wv-modal-body">{copy.body}</p>

          {product && quote ? (
            <div className="wv-modal-summary">
              <p className="wv-field-label">{copy.summaryHeading}</p>
              <ul className="wv-modal-summary-list">
                <li>
                  <strong>{product.name}</strong>
                </li>
                <li>{accommodation?.name}</li>
                {dates ? (
                  <li>
                    {copy.dateLabel}: {dates.checkIn} → {dates.checkOut}
                  </li>
                ) : null}
                <li>
                  {copy.totalLabel}: {formatEuro(quote.total)}
                </li>
              </ul>
              <p className="wv-modal-cancel">{copy.checkoutSummary || payment.checkoutSummary}</p>

              <p className="wv-field-label">{copy.inclusionsHeading}</p>
              <ul className="wv-modal-inclusions">
                {product.included.map((entry) => (
                  <li key={entry}>{entry}</li>
                ))}
                {selection.wellnessSelected && product.pricing?.wellnessOptional ? (
                  <li>{product.pricing.wellnessOptional.label}</li>
                ) : null}
              </ul>

              <p className="wv-field-label">{copy.cancellationHeading}</p>
              <p className="wv-modal-cancel">{copy.cancellationBody}</p>
              <p className="wv-modal-cancel">
                <Link to={payment.cancellationPath}>{payment.cancellationLinkLabel}</Link>
              </p>
            </div>
          ) : null}

          {error ? (
            <p className="wv-modal-error" role="alert">
              {error}
            </p>
          ) : null}

          <button
            type="button"
            className="wv-btn wv-btn--solid"
            disabled={submitting || !quote}
            onClick={handleContinue}
          >
            {submitting
              ? copy.continuingLabel
              : `${payment.bookAndPayPrefix} ${formatEuro(quote?.total || 0)}`.toUpperCase()}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
