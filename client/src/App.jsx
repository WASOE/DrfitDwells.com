import { Suspense, lazy } from 'react'
import { Routes, Route, Navigate, Outlet, useParams, useLocation } from 'react-router-dom'
import { BookingProvider } from './context/BookingContext'
import BookingProviderLayout from './layouts/BookingProviderLayout'
import ScrollToTop from './components/ScrollToTop'
import {
  OPS_CALENDAR_BASE_PATH,
  OPS_CALENDAR_CABIN_PARAM_PATH,
  OPS_WORK_WINDOWS_SEGMENT
} from './layouts/ops/opsCalendarRoutes'

/** Guest shell (header, outlet, modals) — lazy so admin/ops layouts stay out of the initial graph. */
const SiteLayout = lazy(() => import('./layouts/SiteLayout'))
const AdminLayout = lazy(() => import('./layouts/AdminLayout'))
const OpsLayout = lazy(() => import('./layouts/OpsLayout'))
const MaintenanceLayout = lazy(() => import('./layouts/MaintenanceLayout'))
const EmbeddedLayout = lazy(() => import('./layouts/EmbeddedLayout'))
const NotFoundLayout = lazy(() => import('./layouts/NotFoundLayout'))

const Home = lazy(() => import('./pages/Home'))
const SearchResults = lazy(() => import('./pages/SearchResults'))
const StayDetails = lazy(() => import('./pages/StayDetails'))
const CabinIdRedirect = lazy(() => import('./pages/CabinIdRedirect'))
const BookingSuccess = lazy(() => import('./pages/BookingSuccess'))
const ValleyGuide = lazy(() => import('./pages/ValleyGuide'))
const ValleyPublicGuide = lazy(() => import('./pages/guides/ValleyPublicGuide'))
const TheCabinPublicGuide = lazy(() => import('./pages/guides/TheCabinPublicGuide'))
const ValleyStayPublicGuide = lazy(() => import('./pages/guides/ValleyStayPublicGuide'))
const ValleyWinterGuide = lazy(() => import('./pages/guides/ValleyWinterGuide'))
const TheCabin = lazy(() => import('./pages/TheCabin'))
const CabinFaqPage = lazy(() => import('./pages/CabinFaqPage'))
const TheValleyPage = lazy(() => import('./pages/the-valley/TheValleyPage'))
const TheValleyRetreatPage = lazy(() => import('./pages/retreats/the-valley/TheValleyRetreatPage'))
const About = lazy(() => import('./pages/About'))
const Build = lazy(() => import('./pages/Build'))
const Land = lazy(() => import('./pages/Land'))
const Terms = lazy(() => import('./pages/legal/Terms'))
const Privacy = lazy(() => import('./pages/legal/Privacy'))
const CommunicationPreferences = lazy(() => import('./pages/CommunicationPreferences'))
const CabinPriorityUnsubscribe = lazy(() => import('./pages/CabinPriorityUnsubscribe'))
const BookingContinuation = lazy(() => import('./pages/BookingContinuation'))
const ReservationCreditRequest = lazy(() => import('./pages/ReservationCreditRequest'))
const ReservationCreditRequestLookup = lazy(() => import('./pages/ReservationCreditRequestLookup'))
const CancellationPolicy = lazy(() => import('./pages/legal/CancellationPolicy'))
const Career = lazy(() => import('./pages/legal/Career'))
const Press = lazy(() => import('./pages/legal/Press'))
const Step1TripType = lazy(() => import('./pages/craft/Step1TripType'))
const Step2ArrivalMethod = lazy(() => import('./pages/craft/Step2ArrivalMethod'))
const Step3GuestDetails = lazy(() => import('./pages/craft/Step3GuestDetails'))
const Step4Summary = lazy(() => import('./pages/craft/Step4Summary'))

const AdminLogin = lazy(() => import('./pages/admin/AdminLogin'))
const CabinEdit = lazy(() => import('./pages/admin/CabinEdit'))
const CabinTypesList = lazy(() => import('./pages/admin/CabinTypesList'))
const CabinTypeEdit = lazy(() => import('./pages/admin/CabinTypeEdit'))
const OpsDashboard = lazy(() => import('./pages/ops/OpsDashboard'))
const OpsCalendarIndex = lazy(() => import('./pages/ops/calendar/OpsCalendarIndex'))
const OpsWorkWindows = lazy(() => import('./pages/ops/calendar/OpsWorkWindows'))
const OpsCalendarMonth = lazy(() => import('./pages/ops/calendar/OpsCalendarMonth'))
const OpsReservations = lazy(() => import('./pages/ops/OpsReservations'))
const OpsCreditRequests = lazy(() => import('./pages/ops/OpsCreditRequests'))
const OpsReservationDetail = lazy(() => import('./pages/ops/OpsReservationDetail'))
const OpsPayments = lazy(() => import('./pages/ops/OpsPayments'))
const OpsSyncCenter = lazy(() => import('./pages/ops/OpsSyncCenter'))
const OpsPromoCodes = lazy(() => import('./pages/ops/OpsPromoCodes'))
const OpsRatePlans = lazy(() => import('./pages/ops/OpsRatePlans'))
const OpsPaymentTerms = lazy(() => import('./pages/ops/OpsPaymentTerms'))
const OpsPricingCalendar = lazy(() => import('./pages/ops/OpsPricingCalendar'))
const OpsCreatorPartners = lazy(() => import('./pages/ops/OpsCreatorPartners'))
const OpsCabinsDetail = lazy(() => import('./pages/ops/OpsCabins'))
const OpsCabinsList = lazy(() => import('./pages/ops/OpsCabinsList'))
const OpsReviews = lazy(() => import('./pages/ops/OpsReviews'))
const OpsCommunicationOversight = lazy(() => import('./pages/ops/OpsCommunicationOversight'))
const OpsMessaging = lazy(() => import('./pages/ops/OpsMessaging'))
const OpsManualReviewBacklog = lazy(() => import('./pages/ops/OpsManualReviewBacklog'))
const OpsReadiness = lazy(() => import('./pages/ops/OpsReadiness'))
const OpsCleaningCalendar = lazy(() => import('./pages/ops/cleaning/OpsCleaningCalendar'))
const OpsCleaningSettings = lazy(() => import('./pages/ops/cleaning/OpsCleaningSettings'))
const OpsUsers = lazy(() => import('./pages/ops/OpsUsers'))
const OpsDesignSystemPage = lazy(() => import('./ops/pages/OpsDesignSystemPage'))
const OpsGiftVouchers = lazy(() => import('./pages/ops/OpsGiftVouchers'))
const OpsGiftVoucherDetail = lazy(() => import('./pages/ops/OpsGiftVoucherDetail'))
const OpsInsights = lazy(() => import('./pages/ops/OpsInsights'))
const OpsInsightsPerformance = lazy(() => import('./pages/ops/OpsInsightsPerformance'))
const OpsConversion = lazy(() => import('./pages/ops/OpsConversion'))
const OpsConversionRecovery = lazy(() => import('./pages/ops/OpsConversionRecovery'))
const OpsBuildEnquiries = lazy(() => import('./pages/ops/OpsBuildEnquiries'))
const OpsBuildEnquiryDetail = lazy(() => import('./pages/ops/OpsBuildEnquiryDetail'))
const OpsCorporateGiftLeads = lazy(() => import('./pages/ops/OpsCorporateGiftLeads'))
const MaintenanceHome = lazy(() => import('./pages/maintenance/MaintenanceHome'))
const MaintenanceCabins = lazy(() => import('./pages/maintenance/MaintenanceCabins'))
const MaintenanceReservations = lazy(() => import('./pages/maintenance/MaintenanceReservations'))
const MaintenanceSync = lazy(() => import('./pages/maintenance/MaintenanceSync'))
const MaintenanceCleanup = lazy(() => import('./pages/maintenance/MaintenanceCleanup'))
const MaintenanceArchived = lazy(() => import('./pages/maintenance/MaintenanceArchived'))

const CraftEmbedded = lazy(() => import('./pages/embedded/CraftEmbedded'))

const ConfirmBooking = lazy(() => import('./pages/ConfirmBooking'))
const BookingRefundResolution = lazy(() => import('./pages/BookingRefundResolution'))
const GiftVouchers = lazy(() => import('./pages/GiftVouchers'))
const CorporateWishlist = lazy(() => import('./pages/CorporateWishlist'))
const GiftVoucherSuccess = lazy(() => import('./pages/GiftVoucherSuccess'))
const GiftVoucherRedeem = lazy(() => import('./pages/GiftVoucherRedeem'))
const NotFoundPage = lazy(() => import('./pages/NotFoundPage'))

const RhodopesCabinRetreat = lazy(() => import('./pages/seo/RhodopesCabinRetreat'))
const BanskoRemoteWorkRetreat = lazy(() => import('./pages/seo/BanskoRemoteWorkRetreat'))
const RetreatVenueBulgaria = lazy(() => import('./pages/seo/RetreatVenueBulgaria'))
const OffGridStaysBulgaria = lazy(() => import('./pages/seo/OffGridStaysBulgaria'))
const DigitalDetoxBulgaria = lazy(() => import('./pages/seo/DigitalDetoxBulgaria'))
const Enduro = lazy(() => import('./pages/seo/Enduro'))
const CommercialSeoLanding = lazy(() => import('./pages/seo/CommercialSeoLanding'))
const WinterVillagePage = lazy(() => import('./pages/winter-village/WinterVillagePage'))
const CreatorPortal = lazy(() => import('./pages/creator/CreatorPortal'))

const PageLoader = () => (
  <div className="min-h-[100svh] bg-stone-900" aria-hidden="true" />
)

const AdminBookingDetailRedirect = () => {
  const { id } = useParams()
  return <Navigate to={`/ops/reservations/${id}`} replace />
}

const AdminReviewDetailRedirect = () => {
  const { id } = useParams()
  return <Navigate to={`/ops/reviews?reviewId=${id}`} replace />
}

const AdminReviewCreateRedirect = () => {
  const location = useLocation()
  const sourceParams = new URLSearchParams(location.search)
  const nextParams = new URLSearchParams()
  nextParams.set('create', '1')
  const cabinId = sourceParams.get('cabinId')
  if (cabinId) nextParams.set('cabinId', cabinId)
  return <Navigate to={`/ops/reviews?${nextParams.toString()}`} replace />
}

function App() {
  return (
    <>
      <ScrollToTop />
      <Suspense fallback={<PageLoader />}>
        <Routes>
            {/* Site (guest) layout */}
            <Route element={<SiteLayout />}>
              <Route path="/" element={<Home />} />
              <Route path="/bg" element={<Home />} />
              <Route path="/cabin" element={<TheCabin />} />
              <Route path="/bg/cabin" element={<TheCabin />} />
              <Route path="/cabin/faq" element={<CabinFaqPage />} />
              <Route path="/bg/cabin/faq" element={<CabinFaqPage />} />
              <Route path="/valley" element={<TheValleyPage />} />
              <Route path="/bg/valley" element={<TheValleyPage />} />
              <Route path="/retreats/the-valley" element={<TheValleyRetreatPage />} />
              <Route path="/bg/retreats/the-valley" element={<TheValleyRetreatPage />} />
              <Route path="/about" element={<About />} />
              <Route path="/bg/about" element={<About />} />
              <Route path="/build" element={<Build />} />
              <Route path="/land" element={<Land />} />
              <Route path="/journal" element={<Navigate to="/build" replace />} />
              <Route path="/terms" element={<Terms />} />
              <Route path="/terms-and-conditions-drift-dwells" element={<Navigate to="/terms" replace />} />
              <Route path="/terms-and-conditions-drift-dwells/" element={<Navigate to="/terms" replace />} />
              <Route path="/privacy" element={<Privacy />} />
              <Route
                path="/communication-preferences/:token"
                element={<CommunicationPreferences />}
              />
              <Route path="/bg/communication-preferences/:token" element={<CommunicationPreferences />} />
              <Route path="/cabin-priority/unsubscribe/:token" element={<CabinPriorityUnsubscribe />} />
              <Route path="/bg/cabin-priority/unsubscribe/:token" element={<CabinPriorityUnsubscribe />} />
              <Route path="/booking-continuation/:token" element={<BookingContinuation />} />
              <Route path="/bg/booking-continuation/:token" element={<BookingContinuation />} />
              <Route path="/reservation-credit-request/:token" element={<ReservationCreditRequest />} />
              <Route path="/bg/reservation-credit-request/:token" element={<ReservationCreditRequest />} />
              <Route path="/reservation-credit-request/lookup" element={<ReservationCreditRequestLookup />} />
              <Route path="/bg/reservation-credit-request/lookup" element={<ReservationCreditRequestLookup />} />
              <Route path="/cancellation-policy" element={<CancellationPolicy />} />
              <Route path="/career" element={<Career />} />
              <Route path="/press" element={<Press />} />
              <Route path="/stays/:slug/confirm" element={<ConfirmBooking />} />
              <Route path="/bg/stays/:slug/confirm" element={<ConfirmBooking />} />
              <Route path="/booking-refund" element={<BookingRefundResolution />} />
              <Route path="/bg/booking-refund" element={<BookingRefundResolution />} />
              <Route path="/gift-vouchers" element={<GiftVouchers />} />
              <Route path="/bg/gift-vouchers" element={<GiftVouchers />} />
              <Route path="/wishlist" element={<CorporateWishlist />} />
              <Route path="/bg/wishlist" element={<CorporateWishlist />} />
              <Route path="/gift-vouchers/success" element={<GiftVoucherSuccess />} />
              <Route path="/bg/gift-vouchers/success" element={<GiftVoucherSuccess />} />
              <Route path="/gift-vouchers/redeem" element={<GiftVoucherRedeem />} />
              <Route path="/bg/gift-vouchers/redeem" element={<GiftVoucherRedeem />} />
              <Route path="/booking-success/:id" element={<BookingSuccess />} />
              <Route path="/bg/booking-success/:id" element={<BookingSuccess />} />
              <Route path="/my-trip/:bookingId/valley-guide" element={<ValleyGuide />} />
              <Route path="/bg/my-trip/:bookingId/valley-guide" element={<ValleyGuide />} />
              <Route path="/guides/the-valley" element={<ValleyPublicGuide />} />
              <Route path="/guides/the-valley/:staySlug" element={<ValleyStayPublicGuide />} />
              <Route path="/guides/the-cabin" element={<TheCabinPublicGuide />} />
              {/* Booked Valley guests only: noindex, not in the sitemap, linked from post-booking emails and guides. */}
              <Route path="/guides/valley-winter" element={<ValleyWinterGuide />} />
              <Route path="/bg/guides/valley-winter" element={<ValleyWinterGuide />} />
              <Route path="/guides/cabin/:slug" element={<Navigate to="/guides/the-valley" replace />} />

              {/* SEO landing pages */}
              <Route path="/off-grid-cabins-bulgaria" element={<OffGridStaysBulgaria />} />
              <Route path="/bg/off-grid-cabins-bulgaria" element={<OffGridStaysBulgaria />} />
              <Route path="/rhodopes-cabin-retreat" element={<RhodopesCabinRetreat />} />
              <Route path="/bg/rhodopes-cabin-retreat" element={<RhodopesCabinRetreat />} />
              <Route path="/bansko-remote-work-retreat" element={<BanskoRemoteWorkRetreat />} />
              <Route path="/bg/bansko-remote-work-retreat" element={<BanskoRemoteWorkRetreat />} />
              <Route path="/retreat-venue-bulgaria" element={<RetreatVenueBulgaria />} />
              <Route path="/bg/retreat-venue-bulgaria" element={<RetreatVenueBulgaria />} />
              <Route path="/off-grid-stays-bulgaria" element={<Navigate to="/off-grid-cabins-bulgaria/" replace />} />
              <Route path="/bg/off-grid-stays-bulgaria" element={<Navigate to="/bg/off-grid-cabins-bulgaria/" replace />} />
              <Route path="/digital-detox-bulgaria" element={<DigitalDetoxBulgaria />} />
              <Route path="/bg/digital-detox-bulgaria" element={<DigitalDetoxBulgaria />} />
              <Route path="/enduro" element={<Enduro />} />
              <Route path="/bg/enduro" element={<Enduro />} />
              <Route path="/forest-cabin-for-two-bulgaria" element={<CommercialSeoLanding slug="forest-cabin-for-two-bulgaria" />} />
              <Route path="/bg/forest-cabin-for-two-bulgaria" element={<CommercialSeoLanding slug="forest-cabin-for-two-bulgaria" />} />
              <Route path="/romantic-mountain-getaway-bulgaria" element={<CommercialSeoLanding slug="romantic-mountain-getaway-bulgaria" />} />
              <Route path="/bg/romantic-mountain-getaway-bulgaria" element={<CommercialSeoLanding slug="romantic-mountain-getaway-bulgaria" />} />
              <Route path="/rhodope-mountain-cabins" element={<CommercialSeoLanding slug="rhodope-mountain-cabins" />} />
              <Route path="/bg/rhodope-mountain-cabins" element={<CommercialSeoLanding slug="rhodope-mountain-cabins" />} />
              <Route path="/a-frame-cabins-bulgaria" element={<CommercialSeoLanding slug="a-frame-cabins-bulgaria" />} />
              <Route path="/bg/a-frame-cabins-bulgaria" element={<CommercialSeoLanding slug="a-frame-cabins-bulgaria" />} />
              <Route path="/romantic-cabin-near-bansko" element={<CommercialSeoLanding slug="romantic-cabin-near-bansko" />} />
              <Route path="/bg/romantic-cabin-near-bansko" element={<CommercialSeoLanding slug="romantic-cabin-near-bansko" />} />
              <Route path="/winter-village" element={<WinterVillagePage />} />
              <Route path="/bg/winter-village" element={<WinterVillagePage />} />

              {/* Booking state only where useBookingContext is required */}
              <Route element={<BookingProviderLayout />}>
                <Route path="/search" element={<SearchResults />} />
                <Route path="/bg/search" element={<SearchResults />} />
                <Route path="/stays/:slug" element={<StayDetails />} />
                <Route path="/bg/stays/:slug" element={<StayDetails />} />
                <Route path="/cabin/:id/confirm" element={<ConfirmBooking />} />
                <Route path="/bg/cabin/:id/confirm" element={<ConfirmBooking />} />
                <Route path="/cabin/:id" element={<CabinIdRedirect />} />
                <Route path="/bg/cabin/:id" element={<CabinIdRedirect />} />
                <Route path="/craft/step-1" element={<Step1TripType />} />
                <Route path="/craft/step-2" element={<Step2ArrivalMethod />} />
                <Route path="/craft/step-3" element={<Step3GuestDetails />} />
                <Route path="/craft/step-4" element={<Step4Summary />} />
              </Route>
            </Route>

            {/* Admin layout */}
            <Route element={<AdminLayout />}>
              <Route path="/login" element={<AdminLogin />} />
              <Route path="/admin/login" element={<Navigate to="/login" replace />} />
              <Route path="/admin/bookings" element={<Navigate to="/ops/reservations" replace />} />
              <Route path="/admin/bookings/:id" element={<AdminBookingDetailRedirect />} />
              <Route path="/admin/cabins" element={<Navigate to="/ops/cabins" replace />} />
              <Route path="/admin/cabins/new" element={<CabinEdit />} />
              <Route path="/admin/cabins/:id" element={<CabinEdit />} />
              <Route path="/admin/cabin-types" element={<CabinTypesList />} />
              <Route path="/admin/cabin-types/:id" element={<CabinTypeEdit />} />
              <Route path="/admin/reviews" element={<Navigate to="/ops/reviews" replace />} />
              <Route path="/admin/reviews/new" element={<AdminReviewCreateRedirect />} />
              <Route path="/admin/reviews/:id" element={<AdminReviewDetailRedirect />} />
              <Route path="/admin/promo-codes" element={<Navigate to="/ops/promo-codes" replace />} />
            </Route>

            {/* Embedded layout */}
            <Route element={<EmbeddedLayout />}>
              <Route
                path="/embedded/craft"
                element={
                  <BookingProvider>
                    <CraftEmbedded />
                  </BookingProvider>
                }
              />
            </Route>

            {/* Ops layout */}
            <Route element={<OpsLayout />}>
              <Route path="/ops" element={<OpsDashboard />} />
              {/* Nested calendar: static work-windows sibling so :cabinId never binds reserved segments. */}
              <Route path={OPS_CALENDAR_BASE_PATH} element={<Outlet />}>
                <Route index element={<OpsCalendarIndex />} />
                <Route path={OPS_WORK_WINDOWS_SEGMENT} element={<OpsWorkWindows />} />
                <Route path={OPS_CALENDAR_CABIN_PARAM_PATH} element={<OpsCalendarMonth />} />
              </Route>
              <Route path="/ops/reservations" element={<OpsReservations />} />
              <Route path="/ops/credit-requests" element={<OpsCreditRequests />} />
              <Route path="/ops/reservations/:id" element={<OpsReservationDetail />} />
              <Route path="/ops/payments" element={<OpsPayments />} />
              <Route path="/ops/promo-codes" element={<OpsPromoCodes />} />
              <Route path="/ops/rate-plans" element={<OpsRatePlans />} />
              <Route path="/ops/payment-terms" element={<OpsPaymentTerms />} />
              <Route path="/ops/pricing-calendar" element={<OpsPricingCalendar />} />
              <Route path="/ops/creator-partners" element={<OpsCreatorPartners />} />
              <Route path="/ops/sync" element={<OpsSyncCenter />} />
              <Route path="/ops/cabins" element={<OpsCabinsList />} />
              <Route path="/ops/cabins/:id" element={<OpsCabinsDetail />} />
              <Route path="/ops/reviews" element={<OpsReviews />} />
              <Route path="/ops/communications" element={<OpsCommunicationOversight />} />
              <Route path="/ops/messaging" element={<OpsMessaging />} />
              <Route path="/ops/manual-review" element={<OpsManualReviewBacklog />} />
              <Route path="/ops/gift-vouchers" element={<OpsGiftVouchers />} />
              <Route path="/ops/gift-vouchers/:id" element={<OpsGiftVoucherDetail />} />
              <Route path="/ops/insights" element={<OpsInsights />} />
              <Route path="/ops/insights/performance" element={<OpsInsightsPerformance />} />
              <Route path="/ops/conversion" element={<OpsConversion />} />
              <Route path="/ops/conversion/recovery" element={<OpsConversionRecovery />} />
              <Route path="/ops/build-enquiries" element={<OpsBuildEnquiries />} />
              <Route path="/ops/build-enquiries/:id" element={<OpsBuildEnquiryDetail />} />
              <Route path="/ops/corporate-gift-leads" element={<OpsCorporateGiftLeads />} />
              <Route path="/ops/corporate-gift-leads/:id" element={<OpsCorporateGiftLeads />} />
              <Route path="/ops/readiness" element={<OpsReadiness />} />
              <Route path="/ops/cleaning" element={<OpsCleaningCalendar />} />
              <Route path="/ops/settings/cleaning" element={<OpsCleaningSettings />} />
              <Route path="/ops/users" element={<OpsUsers />} />
              <Route path="/ops/design-system" element={<OpsDesignSystemPage />} />
            </Route>

            <Route element={<MaintenanceLayout />}>
              <Route path="/maintenance" element={<MaintenanceHome />} />
              <Route path="/maintenance/cabins" element={<MaintenanceCabins />} />
              <Route path="/maintenance/reservations" element={<MaintenanceReservations />} />
              <Route path="/maintenance/sync" element={<MaintenanceSync />} />
              <Route path="/maintenance/cleanup" element={<MaintenanceCleanup />} />
              <Route path="/maintenance/archived" element={<MaintenanceArchived />} />
            </Route>

            {/* Creator portal — cookie session, outside SiteLayout / OPS */}
            <Route path="/creator" element={<CreatorPortal />} />
            <Route path="/creator/login" element={<CreatorPortal />} />

            {/* Not found layout */}
            <Route element={<NotFoundLayout />}>
              <Route path="/bg/*" element={<NotFoundPage />} />
              <Route path="/nl/*" element={<NotFoundPage />} />
              <Route path="*" element={<NotFoundPage />} />
            </Route>
        </Routes>
      </Suspense>
    </>
  )
}

export default App
