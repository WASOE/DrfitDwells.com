'use strict';

const {
  resolveCancellationPolicyDocument
} = require('../cancellationPolicyDocumentResolver');

const WINTER_POLICY_VERSION = '2026-12-01-v3';
const WINTER_POLICY_DOCUMENT_URL = resolveCancellationPolicyDocument(
  'normal-stay-standard',
  3
).url;

/** Shared contractual rights across both destinations. */
const SHARED_WINTER_TERMS = Object.freeze({
  intro: 'Winter operations at Drift & Dwells destinations may involve off-grid and weather-dependent conditions. Destination-specific conditions are disclosed at checkout and in the guest preparation materials.',
  nonQualifying: 'Disclosed winter conditions form part of the winter accommodation experience and do not, in themselves, constitute grounds for additional refunds or compensation where the agreed accommodation remains deliverable.',
  weather: 'Drift & Dwells reserves the right to postpone or reschedule reservations when weather, accessibility or environmental conditions make hosting or travelling unsuitable or unsafe.',
  weatherResolution: 'Where postponement is necessary, alternative dates or stay credit representing eligible settled payments will be offered without an administration fee.',
  credit: 'Guests who prefer not to proceed with their winter stay may request conversion of their reservation into stay credit before scheduled check-in. Requests are subject to approval by Drift & Dwells. An approved conversion represents 100% of eligible settled payments without an administration fee. Submitting a request does not cancel the reservation or modify existing payment obligations.',
  rights: 'Mandatory consumer rights and applicable booking-platform conditions remain unaffected.',
  creditUse: 'Stay credit may be used towards a future Drift & Dwells reservation, subject to availability.'
});

/** Destination-specific operational conditions (not contractual refund rules). */
const DESTINATION_CONTENT = Object.freeze({
  valley: {
    disclosure: {
      en: 'Winter at The Valley is truly off-grid. Running water and hot showers may be unavailable, solar electricity is limited, and access depends on weather conditions. Please read our winter conditions before booking.',
      bg: 'Зимата в The Valley е наистина офгрид. Течащата вода и топлите душове може да не са налични, слънчевата енергия е ограничена, а достъпът зависи от метеорологичните условия. Моля, прочетете зимните условия преди резервация.'
    },
    conditions: {
      en: {
        title: 'Winter and off-grid conditions at The Valley',
        intro: 'The Valley is an authentic off-grid mountain destination operating independently of conventional utility infrastructure.',
        items: [
          'Frozen pipes and limited or unavailable running water.',
          'Limited or unavailable hot showers.',
          'Alternative washing and toilet facilities.',
          'Limited solar electricity and internet connectivity.',
          'Snow-covered or icy access routes.',
          'Weather-dependent transportation.',
          'Reduced availability of facilities and outdoor activities.'
        ],
        water: 'Natural water for washing and cleaning may be collected from surrounding creeks where safely accessible, or obtained by melting clean snow.',
        preparation: 'Bring drinking water, warm layers, a torch, and suitable footwear.'
      },
      bg: {
        title: 'Зимни и офгрид условия в The Valley',
        intro: 'The Valley е автентична офгрид планинска дестинация, която работи независимо от конвенционалната комунална инфраструктура.',
        items: [
          'Замръзнали тръби и ограничена или недостъпна течаща вода.',
          'Ограничени или недостъпни топли душове.',
          'Алтернативни съоръжения за миене и тоалет.',
          'Ограничена слънчева енергия и интернет свързаност.',
          'Заснежени или заледени пътища за достъп.',
          'Транспорт, зависещ от метеорологичните условия.',
          'Намалена наличност на удобства и дейности на открито.'
        ],
        water: 'Природна вода за миене и почистване може да се събира от околните потоци, когато достъпът е безопасен, или чрез топене на чист сняг.',
        preparation: 'Носете питейна вода, топли дрехи, фенерче и подходящи обувки.'
      }
    }
  },
  cabin: {
    disclosure: {
      en: 'Winter at The Cabin is remote and off-grid. The Cabin already operates without running water, and hot showers are not part of a normal stay. Solar electricity is limited and winter access depends on weather and road conditions. Please read our winter conditions before booking.',
      bg: 'Зимата в The Cabin е отдалечена и офгрид. The Cabin поначало работи без течаща вода и топлите душове не са част от обичайния престой. Слънчевата енергия е ограничена, а зимният достъп зависи от времето и пътните условия. Моля, прочетете зимните условия преди резервация.'
    },
    conditions: {
      en: {
        title: 'Winter and off-grid conditions at The Cabin',
        intro: 'The Cabin operates off-grid without running water and with limited solar power. Winter adds weather-dependent access and preparation requirements.',
        items: [
          'No running water and no hot shower — this is normal for The Cabin year-round.',
          'Limited solar electricity and internet connectivity.',
          'Snow-covered or icy forest access; SUV/jeep may be required.',
          'Weather-dependent transport and arrival timing.',
          'Reduced availability of outdoor activities and facilities.'
        ],
        water: 'The Cabin does not have running water. Bring drinking water and any water needed for personal use; do not rely on plumbing.',
        preparation: 'Bring drinking water, warm layers, a torch, suitable footwear and a vehicle suitable for winter forest access.'
      },
      bg: {
        title: 'Зимни и офгрид условия в The Cabin',
        intro: 'The Cabin работи офгрид без течаща вода и с ограничена слънчева енергия. Зимата добавя зависим от времето достъп и изисквания за подготовка.',
        items: [
          'Без течаща вода и без топъл душ — това е нормално за The Cabin през цялата година.',
          'Ограничена слънчева енергия и интернет свързаност.',
          'Заснежен или заледен горски достъп; може да е необходим SUV/джип.',
          'Транспорт и време на пристигане, зависими от времето.',
          'Намалена наличност на дейности и удобства на открито.'
        ],
        water: 'The Cabin няма течаща вода. Носете питейна вода и вода за лична употреба; не разчитайте на водопровод.',
        preparation: 'Носете питейна вода, топли дрехи, фенерче, подходящи обувки и автомобил, подходящ за зимен горски достъп.'
      }
    }
  }
});

function buildWinterConditions() {
  return {
    version: WINTER_POLICY_VERSION,
    documentUrl: WINTER_POLICY_DOCUMENT_URL,
    shared: {
      ...SHARED_WINTER_TERMS
    }
  };
}

function buildWinterPostponementRule() {
  return {
    enabled: true,
    defaultResolution: 'alternative_dates_or_stay_credit',
    adminFeeCents: 0,
    requiresManualExecution: true,
    ordinaryWeatherAutomatic: false,
    mandatoryRightsUnaffected: true
  };
}

function buildWinterPolicyV3Document() {
  return {
    code: 'normal-stay-standard',
    internalName: 'Normal stay standard cancellation policy v3 (winter)',
    version: 3,
    status: 'draft',
    policyType: 'normal_stay',
    // V3 retains the ordinary v2 cancellation mechanics. The sole voluntary
    // cancellation exception is the winter stay-credit rule below.
    correctionWindowHours: 0,
    correctionWindowMinDaysBeforeArrival: 0,
    refundTiers: [
      { minDaysBeforeArrival: 30, maxDaysBeforeArrival: null, refundPercent: 100 },
      { minDaysBeforeArrival: 14, maxDaysBeforeArrival: 29, refundPercent: 50 },
      { minDaysBeforeArrival: 0, maxDaysBeforeArrival: 13, refundPercent: 0 }
    ],
    cashRefundAdminFeeCents: 1500,
    bookingCreditRules: {
      enabled: true,
      minDaysBeforeArrival: 0,
      creditPercent: 100,
      requiresExplicitChoice: true,
      subjectToAvailability: true
    },
    noShowRefundPercent: 0,
    earlyDepartureRefundPercent: 0,
    dateTransferRules: {
      enabled: false,
      maxTransfers: 0,
      minDaysBeforeArrival: null,
      compatibleRatePlanCodes: [],
      subjectToAvailability: true,
      higherPriceDifferencePayable: true,
      replacementBecomesNonRefundable: true
    },
    nameTransferRules: {
      enabled: false,
      maxTransfers: 0,
      minDaysBeforeArrival: null,
      free: true,
      identityOnly: true
    },
    organizerCancellationRule: {
      allowFullRefundOrReplacement: true,
      requiresManualExecution: true,
      ordinaryWeatherNotAutomatic: true,
      statutoryExceptionManualReview: true
    },
    nonQualifyingCancellationReasons: [
      'Disclosed destination-specific winter and off-grid conditions while the accommodation remains deliverable'
    ],
    winterConditions: buildWinterConditions(),
    weatherPostponementRule: buildWinterPostponementRule(),
    travelInsuranceRecommendation: 'Travel insurance is recommended.',
    legalReviewStatus: 'pending',
    legalApprovalMetadata: { reviewedAt: null, reviewedBy: null, notes: null }
  };
}

module.exports = {
  WINTER_POLICY_VERSION,
  WINTER_POLICY_DOCUMENT_URL,
  SHARED_WINTER_TERMS,
  DESTINATION_CONTENT,
  buildWinterConditions,
  buildWinterPostponementRule,
  buildWinterPolicyV3Document
};
