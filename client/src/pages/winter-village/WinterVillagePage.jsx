import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Seo from '../../components/Seo';
import { buildHreflangAlternates } from '../../utils/localizedRoutes';
import { getSiteUrl, toAbsoluteSiteUrl } from '../../utils/siteUrl';
import { WINTER_VILLAGE_HERO_PRELOAD } from './winterVillageMedia';
import { useWinterVillageLocale } from './useWinterVillageLocale';
import WinterVillageHero from './components/WinterVillageHero';
import WinterVillageWays from './components/WinterVillageWays';
import WinterVillageChristmasFeature from './components/WinterVillageChristmasFeature';
import WinterVillageParentFeature from './components/WinterVillageParentFeature';
import WinterVillageFacilities from './components/WinterVillageFacilities';
import WinterVillageWhy from './components/WinterVillageWhy';
import WinterVillageProductSelector from './components/WinterVillageProductSelector';
import WinterVillageDates from './components/WinterVillageDates';
import WinterVillageClose from './components/WinterVillageClose';
import WinterVillageFaq from './components/WinterVillageFaq';
import WinterVillagePreviewModal from './components/WinterVillagePreviewModal';
import './winter-village.css';

export default function WinterVillagePage() {
  const { seo, products, productOrder, dates, faq } = useWinterVillageLocale();
  const packagesRef = useRef(null);
  const [selectedProductId, setSelectedProductId] = useState('stay');
  const [selectedDateId, setSelectedDateId] = useState(null);
  const [checkInDate, setCheckInDate] = useState('2026-12-01');
  const [modalOpen, setModalOpen] = useState(false);
  const [reservationSelection, setReservationSelection] = useState(null);
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false);

  useEffect(() => {
    const mediaQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setPrefersReducedMotion(mediaQuery.matches);
    update();
    mediaQuery.addEventListener('change', update);
    return () => mediaQuery.removeEventListener('change', update);
  }, []);

  const scrollToPackages = useCallback(() => {
    packagesRef.current?.scrollIntoView({
      behavior: prefersReducedMotion ? 'auto' : 'smooth',
      block: 'start'
    });
  }, [prefersReducedMotion]);

  const selectProductAndScroll = useCallback(
    (productId, dateId = null) => {
      setSelectedProductId(productId);
      setSelectedDateId(dateId);
      requestAnimationFrame(() => {
        packagesRef.current?.scrollIntoView({
          behavior: prefersReducedMotion ? 'auto' : 'smooth',
          block: 'start'
        });
      });
    },
    [prefersReducedMotion]
  );

  const handleSelectDate = useCallback(
    (productId, dateId = null) => {
      selectProductAndScroll(productId, dateId);
      if (dateId === 'opening') setCheckInDate('2026-12-11');
      if (dateId === 'christmas') setCheckInDate('2026-12-24');
      if (dateId === 'parent-child-jan') setCheckInDate('2027-01-15');
      if (dateId === 'deep-winter') setCheckInDate('2027-02-12');
      if (dateId === 'private-season') setCheckInDate('2026-12-01');
    },
    [selectProductAndScroll]
  );

  const handleRequestReserve = useCallback(
    (selection) => {
      const dateItem = dates.items.find((item) => item.id === selectedDateId);
      setReservationSelection({
        ...selection,
        dateId: selection.dateId || selectedDateId || null,
        dateLabel: selection.dateLabel || dateItem?.label || null,
        checkIn: selection.checkIn || checkInDate
      });
      setModalOpen(true);
    },
    [dates.items, selectedDateId, checkInDate]
  );

  const jsonLd = useMemo(() => {
    const siteUrl = getSiteUrl();
    const pageUrl = `${siteUrl}${seo.canonicalPath}`;
    const offers = productOrder.flatMap((productId) => {
      const product = products[productId];
      return Object.entries(product.pricing.units).map(([unitId, unit]) => {
        const price =
          unit.packagePrice ??
          unit.ratePerNight ??
          unit.ratePerPersonPerNight ??
          unit.adultPrice ??
          null;
        if (price == null) return null;
        return {
          '@type': 'Offer',
          name: `${product.name} · ${unitId}`,
          priceCurrency: 'EUR',
          price: String(price),
          url: pageUrl,
          availability: 'https://schema.org/PreOrder'
        };
      }).filter(Boolean);
    });

    return [
      {
        '@context': 'https://schema.org',
        '@type': 'WebPage',
        name: seo.title,
        description: seo.description,
        url: pageUrl,
        image: toAbsoluteSiteUrl(seo.ogImage)
      },
      {
        '@context': 'https://schema.org',
        '@type': 'OfferCatalog',
        name: 'Winter Village 2026/27',
        url: pageUrl,
        itemListElement: offers
      },
      {
        '@context': 'https://schema.org',
        '@type': 'FAQPage',
        mainEntity: faq.items.map((item) => ({
          '@type': 'Question',
          name: item.question,
          acceptedAnswer: {
            '@type': 'Answer',
            text: item.answer
          }
        }))
      }
    ];
  }, [faq.items, productOrder, products, seo]);

  return (
    <>
      <Seo
        title={seo.title}
        description={seo.description}
        ogTitle={seo.ogTitle}
        ogDescription={seo.ogDescription}
        canonicalPath={seo.canonicalPath}
        hreflangAlternates={buildHreflangAlternates('/winter-village')}
        ogType="website"
        ogImage={seo.ogImage}
        jsonLd={jsonLd}
        preloadImages={[
          {
            href: WINTER_VILLAGE_HERO_PRELOAD,
            type: 'image/avif',
            fetchPriority: 'high'
          }
        ]}
      />

      <div className="winter-village-page">
        <WinterVillageHero
          onViewPackage={(id) => selectProductAndScroll(id)}
          onExplorePackages={scrollToPackages}
        />

        <WinterVillageWays onChooseWay={(id) => selectProductAndScroll(id)} />

        <WinterVillageChristmasFeature
          onChooseChristmas={() => selectProductAndScroll('christmas', 'christmas')}
        />

        <WinterVillageParentFeature
          onChooseWeekend={() => selectProductAndScroll('parent-child')}
        />

        <WinterVillageFacilities />

        <WinterVillageWhy />

        <WinterVillageProductSelector
          sectionRef={packagesRef}
          selectedProductId={selectedProductId}
          onSelectProduct={setSelectedProductId}
          onRequestReserve={handleRequestReserve}
          selectedDateId={selectedDateId}
          checkInDate={checkInDate}
          onCheckInDateChange={setCheckInDate}
        />

        <WinterVillageDates
          onSelectDate={(productId, dateId) => handleSelectDate(productId, dateId)}
        />

        <WinterVillageClose onChooseWinter={scrollToPackages} />

        <WinterVillageFaq />

        <WinterVillagePreviewModal
          open={modalOpen}
          onClose={() => setModalOpen(false)}
          selection={reservationSelection}
        />
      </div>
    </>
  );
}
