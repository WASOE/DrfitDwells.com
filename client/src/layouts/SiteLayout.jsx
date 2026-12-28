import { useEffect, useState } from "react";
import { Outlet, useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import Header from "../components/Header";
import PaidTrafficHeader from "../components/PaidTrafficHeader";
import Footer from "../components/Footer";
import PaidTrafficFooter from "../components/PaidTrafficFooter";
import AudioPlayer from "../components/AudioPlayer";
import BookingModalLazy from "../components/BookingModalLazy";
import AnnouncementBar from "../components/AnnouncementBar";
import ChatWidgetLazy from "../components/ChatWidgetLazy";
import ConsentBanner from "../components/ConsentBanner";
import DeferredIdleSiteChrome from "../components/DeferredIdleSiteChrome";
import { stripLocaleFromPath } from "../utils/localizedRoutes";
import { isPaidTrafficLandingPath } from "../utils/paidTrafficRoutes";
import { useFloatingSafeArea } from "../hooks/useFloatingSafeArea";
import { captureAttributionFromUrl } from "../tracking/attribution";
import { trackPageViewForPath } from "../tracking/funnel";

/** Routes where the first section is a full-bleed hero (content intentionally under the nav). No top padding. */
const HERO_PATHS = ['/', '/cabin', '/valley', '/winter-village'];
const EDITORIAL_PATHS = [
  '/off-grid-cabins-bulgaria', '/digital-detox-bulgaria', '/retreat-venue-bulgaria',
  '/forest-cabin-for-two-bulgaria',
  '/romantic-mountain-getaway-bulgaria',
  '/rhodope-mountain-cabins',
  '/a-frame-cabins-bulgaria',
  '/romantic-cabin-near-bansko',
];

/** Festival/paid landings: keep consent, but don't let it steal first-paint LCP on 3G. */
function PaidTrafficConsentBanner() {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let timeoutId = 0;
    const show = () => setReady(true);
    if (typeof window.requestIdleCallback === 'function') {
      const idleId = window.requestIdleCallback(show, { timeout: 2500 });
      return () => window.cancelIdleCallback(idleId);
    }
    timeoutId = window.setTimeout(show, 2500);
    return () => window.clearTimeout(timeoutId);
  }, []);

  if (!ready) return null;
  return <ConsentBanner />;
}

export default function SiteLayout() {
  const location = useLocation();
  const { t } = useTranslation('nav');
  const { bottomOffset } = useFloatingSafeArea();
  const [siteChrome, setSiteChrome] = useState(null);
  useEffect(() => setSiteChrome(null), [location.pathname]);

  useEffect(() => {
    document.documentElement.style.setProperty('--floating-bottom-offset', `${bottomOffset}px`);
    return () => document.documentElement.style.removeProperty('--floating-bottom-offset');
  }, [bottomOffset]);

  useEffect(() => {
    captureAttributionFromUrl();
    trackPageViewForPath(location.pathname);
  }, [location.pathname, location.search]);

  const basePath = stripLocaleFromPath(location.pathname);
  const isPaidTrafficLanding = isPaidTrafficLandingPath(location.pathname);
  const isEditorialLanding = EDITORIAL_PATHS.includes(basePath);
  /** /land is a full-height immersive box of its own; the floating chrome would overlap it. */
  const isLandPage = basePath === '/land';
  const hideFloatingChrome = isPaidTrafficLanding || isEditorialLanding || isLandPage;
  const isHome = basePath === '/';
  const isSearchPage = basePath === '/search';
  const deferIdleChrome = isHome || isSearchPage;
  const isGuidePage = basePath.startsWith('/guides/');
  const isHeroPage = HERO_PATHS.includes(basePath);
  const isGiftVoucherPage = basePath === '/gift-vouchers';
  const isAppPage = basePath === '/build';
  /**
   * Secure booking page (/reservation-credit-request/<token>): the winter
   * booking choices are a standalone guest screen without site chrome. The page
   * restores full chrome itself for the older credit-only view.
   */
  const isBookingChoiceRoute =
    /^\/reservation-credit-request\/[^/]+$/.test(basePath) && basePath !== '/reservation-credit-request/lookup';
  const bare = isBookingChoiceRoute && siteChrome !== 'full';

  return (
    // Bare mode keeps position: sticky working for the booking page's bottom actions.
    <div className={`relative${bare ? '' : ' overflow-x-hidden'}${isEditorialLanding ? ' ai-search-layout' : ''}`}>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[100] focus:bg-white focus:px-4 focus:py-2 focus:rounded focus:shadow-lg focus:text-sm focus:font-medium"
      >
        {t('skipToContent')}
      </a>
      {bare ? null : <div
        className="pointer-events-none fixed inset-0 z-0 opacity-5 mix-blend-soft-light"
        style={{
          backgroundImage:
            "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.8' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='160' height='160' filter='url(%23n)' opacity='0.5'/%3E%3C/svg%3E\")"
        }}
      />}
      <div className="relative z-10">
        {bare ? null : isPaidTrafficLanding ? <PaidTrafficHeader /> : <Header />}
        <main
          id="main"
          style={isHeroPage || isGiftVoucherPage || bare ? undefined : { paddingTop: 'var(--header-offset)' }}
          className={isHeroPage || isGiftVoucherPage || bare ? '' : 'min-h-0'}
        >
          <Outlet context={{ setSiteChrome }} />
        </main>
        {bare ? (
          <ConsentBanner compact />
        ) : !isHome && !isGuidePage && (
          isAppPage ? (
            <div className="lg:hidden">
              {isPaidTrafficLanding ? <PaidTrafficFooter /> : <Footer />}
            </div>
          ) : (
            isPaidTrafficLanding ? <PaidTrafficFooter /> : <Footer />
          )
        )}
        {bare ? null : deferIdleChrome ? (
          <>
            <BookingModalLazy />
            <ConsentBanner />
            <DeferredIdleSiteChrome />
          </>
        ) : (
          <>
            {!hideFloatingChrome && <AudioPlayer />}
            <BookingModalLazy />
            {!hideFloatingChrome && <AnnouncementBar />}
            {!hideFloatingChrome && <ChatWidgetLazy />}
            {isPaidTrafficLanding ? <PaidTrafficConsentBanner /> : <ConsentBanner />}
          </>
        )}
      </div>
    </div>
  );
}
