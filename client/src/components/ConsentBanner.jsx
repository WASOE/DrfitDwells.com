import { useState, useEffect, useRef } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { applyConsentToTags, readConsentChoice, writeConsentChoice } from '../tracking/consent';
import { loadGtmOnce, loadMetaPixelOnce, loadGoogleAdsGtagOnce } from '../tracking/tagLoader';
import { localizePath } from '../utils/localizedRoutes';

/**
 * Minimal EEA-friendly consent: optional analytics + ads before GTM / Meta load.
 */
/**
 * `compact`: one short row (used only on the secure booking page, where the
 * normal banner would cover the main button). Same text and choices.
 */
export default function ConsentBanner({ compact = false }) {
  const location = useLocation();
  const { t } = useTranslation('common');
  const lang = location.pathname === '/bg' || location.pathname.startsWith('/bg/') ? 'bg' : 'en';
  const [visible, setVisible] = useState(false);
  const compactRef = useRef(null);

  // Compact mode publishes its height so the page can keep its bottom buttons clear.
  useEffect(() => {
    if (!compact || !visible || !compactRef.current || typeof ResizeObserver === 'undefined') return undefined;
    const root = document.documentElement;
    const node = compactRef.current;
    const update = () => root.style.setProperty('--consent-compact-height', `${node.offsetHeight}px`);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => {
      observer.disconnect();
      root.style.removeProperty('--consent-compact-height');
    };
  }, [compact, visible]);

  useEffect(() => {
    setVisible(!readConsentChoice());
  }, []);

  const choose = (choice) => {
    writeConsentChoice(choice);
    applyConsentToTags(choice, {
      loadGtm: loadGtmOnce,
      loadMetaPixel: loadMetaPixelOnce,
      loadGoogleAdsGtag: loadGoogleAdsGtagOnce
    });
    setVisible(false);
  };

  if (!visible) return null;

  if (compact) {
    return (
      <div
        className="fixed bottom-0 left-0 right-0 z-[100] border-t border-stone-200 bg-[#F9F8F6]/95 backdrop-blur-md px-3 py-2"
        role="dialog"
        aria-label={t('consent.ariaLabel')}
        lang={lang}
        data-testid="consent-compact"
        ref={compactRef}
      >
        <div className="mx-auto flex max-w-3xl flex-col gap-1.5">
          <p className="m-0 text-[11px] leading-snug text-stone-700">
            {t('consent.message')}{' '}
            <Link to={localizePath('/privacy', lang)} className="underline text-stone-900 font-medium">
              {t('consent.privacyLink')}
            </Link>
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              className="min-h-[36px] flex-1 px-2 text-[10px] font-semibold uppercase tracking-[0.08em] border border-stone-300 text-stone-800 hover:bg-stone-100"
              onClick={() => choose({ analytics: false, ads: false })}
            >
              {t('consent.decline')}
            </button>
            <button
              type="button"
              className="min-h-[36px] flex-1 px-2 text-[10px] font-semibold uppercase tracking-[0.08em] bg-[#1c1917] text-[#F8F5EF] hover:bg-stone-800"
              onClick={() => choose({ analytics: true, ads: true })}
            >
              {t('consent.accept')}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="fixed bottom-0 left-0 right-0 z-[100] border-t border-stone-200 bg-[#F9F8F6]/95 backdrop-blur-md px-4 py-4 md:py-5 shadow-[0_-8px_30px_rgba(0,0,0,0.08)]"
      role="dialog"
      aria-label={t('consent.ariaLabel')}
      lang={lang}
    >
      <div className="max-w-7xl mx-auto flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <p className="text-sm text-stone-700 max-w-3xl leading-relaxed">
          {t('consent.message')}{' '}
          <Link to={localizePath('/privacy', lang)} className="underline text-stone-900 font-medium">
            {t('consent.privacyLink')}
          </Link>
          .
        </p>
        <div className="flex flex-col sm:flex-row gap-2 sm:gap-3 shrink-0">
          <button
            type="button"
            className="px-4 py-2.5 text-xs font-semibold uppercase tracking-[0.14em] border border-stone-300 text-stone-800 hover:bg-stone-100 transition-colors"
            onClick={() => choose({ analytics: false, ads: false })}
          >
            {t('consent.decline')}
          </button>
          <button
            type="button"
            className="px-4 py-2.5 text-xs font-semibold uppercase tracking-[0.14em] bg-[#1c1917] text-[#F8F5EF] hover:bg-stone-800 transition-colors"
            onClick={() => choose({ analytics: true, ads: true })}
          >
            {t('consent.accept')}
          </button>
        </div>
      </div>
    </div>
  );
}
