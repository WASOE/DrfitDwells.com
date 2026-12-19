/**
 * Central Winter Village configuration.
 * Sales rates and copy for Winter 2026/27 — does not affect live accommodation pricing.
 */
import { STAY_CARDS } from '../the-valley/data';
import { VALLEY_STAY_SELECTOR_META } from '../../data/valleyStaySelectorMeta';

const stayBySlug = Object.fromEntries(
  STAY_CARDS.filter((card) => card.listingSlug).map((card) => [card.listingSlug, card])
);

const metaBySlug = Object.fromEntries(
  VALLEY_STAY_SELECTOR_META.map((meta) => [meta.listingSlug, meta])
);

/** @typedef {'a-frame' | 'lux-cabin' | 'stone-house'} AccommodationId */
/** @typedef {'stay' | 'parent-child' | 'christmas'} ProductId */

export const WINTER_VILLAGE_SEO = Object.freeze({
  title: 'Winter Cabins, Sauna & Family Christmas in Bulgaria | Drift & Dwells',
  description:
    "Book a winter cabin, Parent & Child weekend or family Christmas with sauna and hot tubs at The Valley in Bulgaria's Rhodope Mountains.",
  ogTitle: 'Winter in The Valley | Drift & Dwells',
  ogDescription:
    "Private winter cabins, wood fires, sauna, hot tubs and hosted family stays at 1,550m in Bulgaria's Rhodope Mountains.",
  canonicalPath: '/winter-village',
  ogImage: '/media/winter/rhodope-winter-valley-aerial.jpg'
});

export const WINTER_VILLAGE_HERO = Object.freeze({
  eyebrow: 'Winter cabins in the Rhodope Mountains · December 2026 to March 2027',
  headline: 'A winter village above the clouds.',
  copy: 'Private cabins, wood fires, a sauna and two hot tubs at 1,550m. Choose your own mountain escape, a hosted weekend with your child, or an unforgettable Christmas in The Valley.',
  primaryCta: 'Reserve your winter stay',
  trustLine: '4.95 on Airbnb · Top 1% of Homes · 9.8 on Booking.com',
  ratingsNote: 'Ratings across Drift & Dwells stays.',
  directBookingLine: 'Book direct · No platform fees',
  selectorTitle: 'Choose your winter stay',
  selectorCtaStay: 'Check availability',
  selectorCtaParent: 'Reserve the weekend',
  selectorCtaChristmas: 'Reserve Christmas',
  selectorFooter: 'Limited first-release dates · Winter 2026/27'
});

export const WINTER_VILLAGE_PAYMENT = Object.freeze({
  termsHeading: 'How payment works',
  termsBody: 'Pay the full amount securely to confirm your booking.',
  payFullLabel: 'Pay the full amount securely to confirm your booking.',
  checkoutSummary: 'You are paying the complete price for this booking.',
  cancellationLinkLabel: 'Cancellation policy',
  cancellationPath: '/cancellation-policy',
  bookAndPayPrefix: 'Book and pay',
  totalToPayLabel: 'Total to pay',
  successMessage:
    'Your payment was successful. We are confirming your booking now.'
});

export const WINTER_VILLAGE_CHECKOUT_MODAL = Object.freeze({
  title: 'Confirm your winter stay',
  body: 'Review your stay, enter your details and continue to secure payment.',
  continueLabel: 'Continue to payment',
  continuingLabel: 'Opening checkout…',
  closeLabel: 'Close',
  errorLabel: 'Something went wrong. Please try again.',
  summaryHeading: 'Your selection',
  totalLabel: 'Total to pay',
  inclusionsHeading: 'Confirmed inclusions',
  cancellationHeading: 'Cancellation terms',
  cancellationBody:
    'The applicable cancellation and refund terms are shown clearly before payment and included in your booking confirmation.',
  checkoutSummary: 'You are paying the complete price for this booking.',
  dateLabel: 'Dates'
});

/** Fixed package / opening windows (YYYY-MM-DD). */
export const WINTER_VILLAGE_DATE_WINDOWS = Object.freeze({
  opening: Object.freeze({
    productId: 'stay',
    checkIn: '2026-12-11',
    checkOut: '2026-12-13'
  }),
  christmas: Object.freeze({
    productId: 'christmas',
    checkIn: '2026-12-24',
    checkOut: '2026-12-27'
  }),
  'parent-child-jan': Object.freeze({
    productId: 'parent-child',
    checkIn: '2027-01-15',
    checkOut: '2027-01-17'
  }),
  'deep-winter': Object.freeze({
    productId: 'parent-child',
    checkIn: '2027-02-12',
    checkOut: '2027-02-14'
  })
});

export const WINTER_VILLAGE_SEASON = Object.freeze({
  earliestCheckIn: '2026-12-01',
  latestCheckOut: '2027-04-01'
});

/** Child age bands used by hosted Stone House pricing. */
export const CHILD_AGE_RULES = Object.freeze({
  freeUnderAge: 4,
  childMinAge: 4,
  childMaxAge: 12
});

/**
 * Accommodation options reuse Valley stay IDs / routes / images.
 * Winter Village rates are seasonal prices only.
 */
export const WINTER_VILLAGE_ACCOMMODATIONS = Object.freeze([
  {
    id: 'a-frame',
    listingSlug: 'a-frame',
    name: 'A-frame',
    route: metaBySlug['a-frame']?.route || '/stays/a-frame',
    sleepsLabel: 'Sleeps 2',
    sleeps: 2,
    image: metaBySlug['a-frame']?.fallbackImage || stayBySlug['a-frame']?.fallbackImage,
    imagePath: stayBySlug['a-frame']?.imagePath,
    note: '2-night minimum',
    stayRateLabel: '€95 per night'
  },
  {
    id: 'lux-cabin',
    listingSlug: 'lux-cabin',
    name: stayBySlug['lux-cabin']?.title || 'Luxury Cabin',
    route: metaBySlug['lux-cabin']?.route || '/stays/lux-cabin',
    sleepsLabel: 'Sleeps 2',
    sleeps: 2,
    image: metaBySlug['lux-cabin']?.fallbackImage || stayBySlug['lux-cabin']?.fallbackImage,
    imagePath: stayBySlug['lux-cabin']?.imagePath,
    note: '2-night minimum',
    stayRateLabel: '€140 per night'
  },
  {
    id: 'stone-house',
    listingSlug: 'stone-house',
    name: stayBySlug['stone-house']?.title || 'Stone House',
    route: metaBySlug['stone-house']?.route || '/stays/stone-house',
    sleepsLabel: 'Sleeps 3 to 6',
    sleepsMin: 3,
    sleepsMax: 6,
    image: metaBySlug['stone-house']?.fallbackImage || stayBySlug['stone-house']?.fallbackImage,
    imagePath: stayBySlug['stone-house']?.imagePath,
    note: '3-person minimum',
    stayRateLabel: '€30 per person per night'
  }
]);

export const WINTER_VILLAGE_PRODUCTS = Object.freeze({
  stay: {
    id: 'stay',
    name: 'Winter Cabin Stay',
    shortName: 'Cabin Stay',
    kicker: 'Winter Cabin Stay',
    headline: 'Your own cabin in the winter mountains.',
    details: 'Private and self-led · 2-night minimum',
    fromPrice: 'From €190 total · 2 guests · 2 nights',
    commercialLine: 'Self-led · From €95 per night · 2-night minimum',
    shortDescription:
      'Wake above the clouds, make coffee slowly and spend the day walking, reading or exploring the snow. Return to your heated private stay, the communal fire and dark mountain skies.',
    wellnessPitch:
      'Add a scheduled sauna and hot-tub session to your stay and warm up properly after a day outside.',
    purpose:
      'A private accommodation stay inside the winter atmosphere. Meals, transfers and organised activities are not included.',
    description:
      'Wake above the clouds, make coffee slowly and spend the day walking, reading or exploring the snow. Return to your heated private stay, the communal fire and dark mountain skies. Add a scheduled sauna and hot-tub session to your stay and warm up properly after a day outside.',
    durationLabel: 'Flexible stay',
    nightsFixed: null,
    minNights: 2,
    defaultNights: 2,
    included: [
      'Heated private accommodation',
      'Access to the shared outdoor fire',
      'Sledges when snow conditions allow',
      'Self-guided walking routes',
      'Complete winter arrival instructions',
      'Access to the heated shared family room'
    ],
    pricing: {
      type: 'per-night',
      units: {
        'a-frame': { ratePerNight: 95, guestsFixed: 2 },
        'lux-cabin': { ratePerNight: 140, guestsFixed: 2 },
        'stone-house': {
          ratePerPersonPerNight: 30,
          minGuests: 3,
          maxGuests: 6,
          defaultGuests: 3
        }
      },
      wellnessOptional: {
        id: 'private-wellness',
        label: 'Add a sauna and hot-tub session',
        pricePerBooking: 45,
        purchasable: true
      }
    },
    cardCta: 'Check winter availability',
    actionLabel: 'Check availability',
    heroSelectorCtaKey: 'selectorCtaStay'
  },
  'parent-child': {
    id: 'parent-child',
    name: 'Parent & Child Winter Weekend',
    shortName: 'Parent & Child',
    kicker: 'Parent & Child Winter Weekend',
    headline: 'Leave the logistics to us. Keep the weekend for each other.',
    details: 'Hosted · 1 adult + 1 child · 2 nights',
    fromPrice: 'From €420 total',
    commercialLine: 'Hosted · 3 days / 2 nights · From €420 total',
    shortDescription:
      'We bring you from the designated parking area into The Valley, prepare breakfast and dinner and organise the main outdoor activity. You get the part that matters: uninterrupted time together.',
    purpose: 'A hosted weekend designed around the two-person A-frames and Luxury Cabin.',
    description:
      'We bring you from the designated parking area into The Valley, prepare breakfast and dinner and organise the main outdoor activity. You get the part that matters: uninterrupted time together.',
    durationLabel: '3 days and 2 nights',
    nightsFixed: 2,
    minNights: 2,
    defaultNights: 2,
    included: [
      'Two nights in your selected accommodation',
      'Breakfast and dinner',
      'Return mountain transfer between the designated parking area and The Valley',
      'Guided snow or forest activity depending on conditions',
      'Parent-and-child activity',
      'Fireside evening',
      'Sledges and winter equipment',
      'Scheduled sauna and hot-tub session',
      'Access to the heated shared family room'
    ],
    pricing: {
      type: 'package',
      units: {
        'a-frame': { packagePrice: 420, guestsFixed: 2 },
        'lux-cabin': { packagePrice: 520, guestsFixed: 2 },
        'stone-house': {
          adultPrice: 210,
          childPrice: 100,
          under4Free: true,
          minOccupancy: 3,
          maxOccupancy: 6,
          defaultAdults: 2,
          defaultChildren4to12: 1,
          defaultUnder4: 0
        }
      }
    },
    cardCta: 'Reserve the weekend',
    actionLabel: 'Reserve the weekend',
    heroSelectorCtaKey: 'selectorCtaParent'
  },
  christmas: {
    id: 'christmas',
    name: 'Christmas in The Valley',
    shortName: 'Christmas',
    kicker: 'Christmas in The Valley',
    headline: 'A Christmas your child will remember.',
    details: 'Fully hosted · 1 adult + 1 child · 3 nights',
    fromPrice: 'From €790 total',
    commercialLine: 'Fully hosted · 4 days / 3 nights · From €790 total',
    shortDescription:
      'Three nights in the mountains with festive meals, Santa, presents, winter activities, a wood-fired sauna and hot tubs. No hotel crowds and no packed programme. Just a small group of families sharing Christmas in The Valley.',
    purpose: 'The flagship hosted Winter Village event.',
    description:
      'Three nights in the mountains with festive meals, Santa, presents, winter activities, a wood-fired sauna and hot tubs. No hotel crowds and no packed programme. Just a small group of families sharing Christmas in The Valley.',
    durationLabel: '4 days and 3 nights',
    nightsFixed: 3,
    minNights: 3,
    defaultNights: 3,
    included: [
      'Three nights in your selected accommodation',
      'Breakfast and dinner',
      'Christmas Eve feast',
      'Santa visit and presents for the children',
      'Family snow activity when conditions allow',
      'Return mountain transfer between the designated parking area and The Valley',
      'Fireside activities',
      'Shared family film night',
      'Scheduled sauna and hot-tub session',
      'Access to the heated shared family room'
    ],
    pricing: {
      type: 'package',
      units: {
        'a-frame': { packagePrice: 790, guestsFixed: 2 },
        'lux-cabin': { packagePrice: 950, guestsFixed: 2 },
        'stone-house': {
          adultPrice: 320,
          childPrice: 160,
          under4Free: true,
          minOccupancy: 3,
          maxOccupancy: 6,
          defaultAdults: 2,
          defaultChildren4to12: 1,
          defaultUnder4: 0
        }
      }
    },
    cardCta: 'Reserve Christmas',
    actionLabel: 'Reserve Christmas',
    heroSelectorCtaKey: 'selectorCtaChristmas'
  }
});

export const WINTER_VILLAGE_PRODUCT_ORDER = Object.freeze([
  'stay',
  'parent-child',
  'christmas'
]);

export const WINTER_VILLAGE_WAYS = Object.freeze({
  eyebrow: 'Three ways to experience winter',
  headline: 'Choose your winter stay.',
  copy: 'Book a private cabin at your own pace, let us organise a weekend for you and your child, or spend Christmas with a small group of families in the mountains.'
});

/** Committed winter facilities for 2026/27 — ready before first winter guests. */
export const WINTER_VILLAGE_FACILITIES = Object.freeze({
  eyebrow: 'Built for winter',
  headline: 'Warm where it matters. Wild everywhere else.',
  copy: 'For winter 2026/27, The Valley is adding a wood-fired sauna, two outdoor hot tubs, a heated shared family room and lit paths between the main guest areas. They are part of the Winter Village experience and will be ready before the first winter guests arrive.',
  items: [
    {
      title: 'Wood-fired sauna',
      copy: 'Warm up slowly after a day outside in the mountains.'
    },
    {
      title: 'Two outdoor hot tubs',
      copy: 'Hot water, cold air and open views across the Valley.'
    },
    {
      title: 'Heated family room',
      copy: 'A warm shared space for breakfast, games, films and time together.'
    },
    {
      title: 'Winter paths and lighting',
      copy: 'Lit routes connecting the main accommodation and shared areas.'
    },
    {
      title: 'Fire and winter play',
      copy: 'Communal fire, sledges and space for children to enjoy the snow.'
    }
  ]
});

/** @deprecated Use WINTER_VILLAGE_FACILITIES */
export const WINTER_VILLAGE_PREPARE = WINTER_VILLAGE_FACILITIES;

export const WINTER_VILLAGE_WHY = Object.freeze({
  eyebrow: 'Why The Valley',
  headline: 'A real mountain winter, without the hotel crowds.',
  copy: 'The Valley is a small off-grid mountain village, not a resort. Every stay combines private accommodation with shared fires, winter wellness and direct access to the landscape.',
  points: [
    {
      title: '1,550m above sea level',
      copy: "High in Bulgaria's Rhodope Mountains."
    },
    {
      title: 'Private accommodation',
      copy: 'Your own A-frame, Luxury Cabin or Stone House.'
    },
    {
      title: 'Sauna and two hot tubs',
      copy: 'Wood-fired winter wellness surrounded by the mountains.'
    },
    {
      title: 'Small number of guests',
      copy: 'No crowds and no large hotel programme.'
    },
    {
      title: 'Winter access',
      copy: 'Hosted packages include the mountain transfer from the designated parking area.'
    }
  ]
});

export const WINTER_VILLAGE_CALCULATOR = Object.freeze({
  eyebrow: 'Winter Village',
  headline: 'Book your winter stay',
  copy: 'Choose your package, accommodation and group size. The total shown is the complete price for your stay.',
  statusNote:
    'Parent & Child and Christmas include a scheduled sauna and hot-tub session. Private Winter Cabin Stays can add a session for €45.',
  summaryLabel: 'Your stay',
  totalLabel: 'Total to pay',
  checkInLabel: 'Check-in',
  nightsLabel: 'Nights'
});

export const WINTER_VILLAGE_CHRISTMAS_FEATURE = Object.freeze({
  eyebrow: '24 to 27 December 2026',
  headline: 'Christmas morning in the mountains.',
  copy: 'Arrive on Christmas Eve and leave the planning to us. Settle into your accommodation, share dinner by the fire and wake to presents waiting outside the cabins. Christmas Day is for snow, warm food, Santa and time together.',
  moments: [
    'Three nights in your selected accommodation',
    'Breakfast and dinner',
    'Christmas Eve feast',
    'Santa visit and presents for the children',
    'Family snow activity when conditions allow',
    'Return mountain transfer between the designated parking area and The Valley',
    'Fireside activities',
    'Shared family film night',
    'Scheduled sauna and hot-tub session',
    'Access to the heated shared family room'
  ],
  cta: 'Reserve Christmas'
});

export const WINTER_VILLAGE_PARENT_FEATURE = Object.freeze({
  eyebrow: 'Hosted winter weekend',
  headline: 'Leave the logistics to us.',
  copy: 'From the mountain transfer to the meals, winter wellness and main activity, the weekend is organised for you. The rest is deliberately simple: fresh air, fire, play and time with your child.',
  flow: [
    'Friday: Mountain transfer, settle into your accommodation and dinner by the fire.',
    'Saturday: Breakfast, a guided snow or forest activity, time to explore, a sauna and hot-tub session and a shared fireside evening.',
    'Sunday: Slow breakfast, one last walk or play outside, then transfer back to the parking area.'
  ],
  conditionsNote: 'Outdoor activities adapt to the snow and mountain conditions.',
  cta: 'Reserve the weekend'
});

export const WINTER_VILLAGE_CLOSE = Object.freeze({
  eyebrow: 'Limited Winter 2026/27 release',
  headline: 'Choose the winter your family will remember.',
  copy: 'Private cabin, hosted weekend or Christmas in the mountains. Choose your accommodation and book with full payment.',
  cta: 'Reserve your winter stay'
});

export const WINTER_VILLAGE_DATES = Object.freeze({
  eyebrow: 'Winter 2026/27',
  sectionLabel: 'Choose your winter dates.',
  intro:
    'Private winter stays run from December through March. Hosted packages are available only on the dates below.',
  items: [
    {
      id: 'private-season',
      label: 'December 2026 to March 2027',
      title: 'Private Winter Cabin Stays',
      productId: 'stay',
      mode: 'Self-led',
      duration: '2-night minimum',
      fromPrice: 'From €190 total for two nights',
      selectLabel: 'Check availability'
    },
    {
      id: 'opening',
      label: '11 to 13 December 2026',
      title: 'Winter Village Opening Weekend',
      productId: 'stay',
      mode: 'Self-led',
      duration: '2 nights',
      fromPrice: 'From €190 total',
      selectLabel: 'Reserve this stay'
    },
    {
      id: 'christmas',
      label: '24 to 27 December 2026',
      title: 'Christmas in The Valley',
      productId: 'christmas',
      mode: 'Fully hosted',
      duration: '4 days / 3 nights',
      fromPrice: 'From €790 total',
      selectLabel: 'Reserve Christmas'
    },
    {
      id: 'parent-child-jan',
      label: '15 to 17 January 2027',
      title: 'Parent & Child Winter Weekend',
      productId: 'parent-child',
      mode: 'Hosted',
      duration: '3 days / 2 nights',
      fromPrice: 'From €420 total',
      selectLabel: 'Reserve the weekend'
    },
    {
      id: 'deep-winter',
      label: '12 to 14 February 2027',
      title: 'Deep Winter Parent & Child Weekend',
      productId: 'parent-child',
      mode: 'Hosted',
      duration: '3 days / 2 nights',
      fromPrice: 'From €420 total',
      selectLabel: 'Reserve the weekend'
    }
  ]
});

export const WINTER_VILLAGE_FAQ = Object.freeze({
  eyebrow: 'Plan your winter stay',
  headline: 'Winter Village questions',
  items: [
    {
      id: 'what-is',
      question: 'What is The Valley Winter Village?',
      answer:
        "The Valley is a small off-grid mountain village at 1,550m in Bulgaria's Rhodope Mountains. During winter, guests can book an independent cabin stay or join one of our limited hosted family weekends."
    },
    {
      id: 'hosted',
      question: 'Is every winter stay hosted?',
      answer:
        'No. Winter Cabin Stays are private and self-led. Parent & Child Weekends and Christmas in The Valley include meals, mountain transfers, organised activities and winter wellness.'
    },
    {
      id: 'accommodation',
      question: 'What accommodation can I book?',
      answer:
        'Choose an A-frame for two, the Luxury Cabin for two or the Stone House for groups of three to six.'
    },
    {
      id: 'access',
      question: 'How do we reach The Valley in winter?',
      answer:
        'Guests drive to the designated winter parking area. Hosted packages include the mountain transfer between the parking area and The Valley. Independent guests receive complete arrival instructions before their stay.'
    },
    {
      id: 'snow',
      question: 'Are snow activities guaranteed?',
      answer:
        'No. Snowfall and mountain weather cannot be guaranteed. Outdoor activities are adapted to the conditions during your stay.'
    },
    {
      id: 'sauna',
      question: 'Are the sauna and hot tubs included?',
      answer:
        'Parent & Child Weekends and Christmas include a scheduled sauna and hot-tub session. Guests booking a private Winter Cabin Stay can add a scheduled session for €45 per stay.'
    },
    {
      id: 'ready',
      question: 'Will the winter facilities be ready?',
      answer:
        'Yes. The wood-fired sauna, two outdoor hot tubs, heated shared family room and main winter paths will be completed before the first Winter Village guests arrive.'
    },
    {
      id: 'parent-included',
      question: 'What is included in the Parent & Child Weekend?',
      answer:
        'Two nights, breakfast, dinner, return mountain transfer, one guided outdoor activity, a parent-and-child activity, fireside evening and a scheduled sauna and hot-tub session.'
    },
    {
      id: 'christmas-included',
      question: 'What is included at Christmas?',
      answer:
        'Three nights, breakfast, dinner, Christmas Eve feast, Santa and presents for the children, return mountain transfer, winter activities, family film night and a scheduled sauna and hot-tub session.'
    },
    {
      id: 'payment',
      question: 'How does payment work?',
      answer:
        'The complete stay price is paid securely when you book. Your booking is confirmed after the payment has been verified, and you will receive the confirmation by email.'
    },
    {
      id: 'cancellation',
      question: 'What are the cancellation terms?',
      answer:
        'The applicable cancellation and refund terms are shown clearly before payment and included in your booking confirmation.'
    }
  ]
});

export function getWinterVillageProduct(productId) {
  return WINTER_VILLAGE_PRODUCTS[productId] || WINTER_VILLAGE_PRODUCTS.stay;
}

export function getWinterVillageAccommodation(accommodationId) {
  return (
    WINTER_VILLAGE_ACCOMMODATIONS.find((item) => item.id === accommodationId) ||
    WINTER_VILLAGE_ACCOMMODATIONS[0]
  );
}

export function addDaysIso(isoDate, days) {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + Number(days));
  return d.toISOString().slice(0, 10);
}

export function resolveWinterVillageStayDates({
  productId,
  dateId,
  checkIn,
  nights
}) {
  if (dateId && WINTER_VILLAGE_DATE_WINDOWS[dateId]) {
    const window = WINTER_VILLAGE_DATE_WINDOWS[dateId];
    return { checkIn: window.checkIn, checkOut: window.checkOut, dateId };
  }
  if (productId === 'christmas') {
    const window = WINTER_VILLAGE_DATE_WINDOWS.christmas;
    return { checkIn: window.checkIn, checkOut: window.checkOut, dateId: 'christmas' };
  }
  if (productId === 'parent-child') {
    const window = WINTER_VILLAGE_DATE_WINDOWS['parent-child-jan'];
    return {
      checkIn: window.checkIn,
      checkOut: window.checkOut,
      dateId: 'parent-child-jan'
    };
  }
  const product = getWinterVillageProduct(productId);
  const safeNights = Math.max(product.minNights || 2, Number(nights) || product.defaultNights || 2);
  const start =
    checkIn && checkIn >= WINTER_VILLAGE_SEASON.earliestCheckIn
      ? checkIn
      : WINTER_VILLAGE_SEASON.earliestCheckIn;
  return {
    checkIn: start,
    checkOut: addDaysIso(start, safeNights),
    dateId: null
  };
}
