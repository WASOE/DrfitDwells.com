import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import api from '../services/api';
import winterPreparation from '@shared/valley/winterPreparation.json';

/*
 * Valley winter booking choices: the approved guest screens (Main, Dates,
 * Credit, Kept, Sent) on the secure booking link. Nothing changes until
 * Drift & Dwells confirms a date change or credit by email.
 */

const INK = '#24332b';
const LINE = '#dde2de';
const HERO_BG = '#2c3a44';
const MAX_MONTHS_AHEAD = 12;
const WEEKDAYS = {
  en: ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'],
  bg: ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Нд']
};

/* Small optimized versions only (AVIF / WebP, 480-960 px). */
const PHOTOS = {
  stone: { name: 'stone-house-winter-village-dusk', widths: [480, 720, 960, 1200], altKey: 'photoStone' },
  aframe: { name: 'winter-aframe-cabin-interior-fireplace', widths: [480, 720], altKey: 'photoAframe' },
  lux: { name: 'luxury-cabin-winter-fireside-sunset', widths: [480, 720, 960], altKey: 'photoLux' }
};

function photoForStay(family) {
  if (family === 'a_frame') return 'aframe';
  if (family === 'lux_cabin') return 'lux';
  return 'stone';
}

const PANEL_SIZES = '(min-width: 1024px) 56vw, (min-width: 640px) 560px, 100vw';

function Photo({ photo, t, className = '', style, sizes = PANEL_SIZES, eager = false }) {
  const p = PHOTOS[photo];
  const set = (ext) => p.widths.map((w) => `/media/winter/${p.name}-${w}w.${ext} ${w}w`).join(', ');
  return (
    <picture>
      <source type="image/avif" srcSet={set('avif')} sizes={sizes} />
      <source type="image/webp" srcSet={set('webp')} sizes={sizes} />
      <img
        src={`/media/winter/${p.name}-${p.widths.filter((w) => w <= 960).pop()}w.webp`}
        alt={t(`winterChoice.${p.altKey}`)}
        className={className}
        style={style}
        loading={eager ? 'eager' : 'lazy'}
        decoding="async"
      />
    </picture>
  );
}

function Logo() {
  return (
    <picture>
      <source type="image/webp" srcSet="/media/branding/logo-header-white.webp" />
      <img src="/media/branding/logo-header-white.png" alt="Drift & Dwells" className="h-auto w-[92px] lg:w-[124px]" />
    </picture>
  );
}

/* ---------- dates ---------- */

const utc = (dateOnly) => new Date(`${dateOnly}T00:00:00Z`);
function addDays(dateOnly, n) {
  const d = utc(dateOnly);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function fmt(dateOnly, lang, options) {
  return new Intl.DateTimeFormat(lang === 'bg' ? 'bg-BG' : 'en-GB', { ...options, timeZone: 'UTC' }).format(utc(dateOnly));
}
const weekday = (d, lang) => fmt(d, lang, { weekday: 'long' });
const dayNum = (d) => String(utc(d).getUTCDate());
const monthName = (d, lang) => fmt(d, lang, { month: 'long' });

/** "Friday 15 to Sunday 17 January" (EN) / "петък, 15 – неделя, 17 януари" (BG). */
function longRange(from, to, lang) {
  const sameMonth = from.slice(0, 7) === to.slice(0, 7);
  if (lang === 'bg') {
    const a = `${weekday(from, lang)}, ${dayNum(from)}${sameMonth ? '' : ` ${monthName(from, lang)}`}`;
    return `${a} – ${weekday(to, lang)}, ${dayNum(to)} ${monthName(to, lang)}`;
  }
  const a = `${weekday(from, lang)} ${dayNum(from)}${sameMonth ? '' : ` ${monthName(from, lang)}`}`;
  return `${a} to ${weekday(to, lang)} ${dayNum(to)} ${monthName(to, lang)}`;
}

/** "15 to 17 January" (EN) / "15 – 17 януари" (BG). */
function shortRange(from, to, lang) {
  const sameMonth = from.slice(0, 7) === to.slice(0, 7);
  const a = `${dayNum(from)}${sameMonth ? '' : ` ${monthName(from, lang)}`}`;
  return `${a}${lang === 'bg' ? ' – ' : ' to '}${dayNum(to)} ${monthName(to, lang)}`;
}

const dayMonth = (d, lang) => `${dayNum(d)}\u00a0${monthName(d, lang)}`;
const monthKey = (dateOnly) => dateOnly.slice(0, 7);
function shiftMonth(key, delta) {
  const d = utc(`${key}-01`);
  d.setUTCMonth(d.getUTCMonth() + delta);
  return d.toISOString().slice(0, 7);
}
function sofiaToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Sofia' }).format(new Date());
}
const euro = (cents) => {
  const v = Number(cents || 0) / 100;
  return Number.isInteger(v) ? String(v) : v.toFixed(2);
};

/* ---------- shared pieces ---------- */

const focusRing = 'focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[#81887a]';
const primaryBtn =
  `flex min-h-[58px] w-full items-center justify-center rounded-[6px] bg-[#24332b] px-4 text-[18px] font-semibold text-white no-underline hover:bg-[#33463b] disabled:opacity-60 ${focusRing}`;
const textLink = `font-medium text-[#24332b] underline underline-offset-4 hover:text-[#4c5c50] ${focusRing}`;

function Chevron({ back = false, color = INK }) {
  return (
    <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke={color} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
      <path d={back ? 'M13 4l-6 6 6 6' : 'M7 4l6 6-6 6'} />
    </svg>
  );
}

/*
 * Phone: one centered column (unchanged). From 1024 px: a two-sided page, the
 * photo fixed on the left (PANEL) at full window height and the choices on the
 * right, centred vertically and scrolling when the window is low.
 */
const PANEL = 'lg:fixed lg:inset-y-0 lg:left-0 lg:z-0 lg:h-auto lg:w-[55.5%]';
const PANEL_LOGO = 'absolute left-6 top-[26px] lg:left-16 lg:top-11';

function Column({ children, className = '', style }) {
  return (
    <div
      className={`relative mx-auto flex min-h-[100svh] w-full max-w-[560px] flex-col bg-white text-[#24332b] lg:mx-0 lg:ml-[55.5%] lg:w-[44.5%] lg:max-w-none lg:px-[clamp(32px,5vw,72px)] lg:pt-10 lg:[--column-pb:48px] ${className}`}
      style={{ fontFamily: 'Inter, system-ui, sans-serif', paddingBottom: 'calc(var(--column-pb, 0px) + var(--consent-compact-height, 0px))', ...style }}
    >
      <div className="flex flex-1 flex-col lg:mx-auto lg:w-full lg:max-w-[560px]">{children}</div>
    </div>
  );
}

/** PC only: the guest's stay on the photo, large (Main and Dates). */
function StayOverlay({ winter, lang, t, as: Tag = 'p', headingRef }) {
  const name = winter.guest?.firstName;
  const { stay } = winter;
  return (
    <div className="absolute bottom-7 left-6 right-6 flex flex-col gap-3 text-white lg:bottom-[60px] lg:left-16 lg:right-16 lg:gap-[18px]">
      <Tag ref={headingRef} tabIndex={headingRef ? -1 : undefined} className="m-0 font-serif text-[42px] font-medium leading-[1.08] outline-none lg:text-[clamp(48px,4.7vw,68px)] lg:leading-[1.04]">
        {name ? t('winterChoice.mainTitle', { name }) : t('winterChoice.mainTitleNoName')}
      </Tag>
      <p className="m-0 text-[18px] leading-[1.45] lg:text-[21px]">
        {stay.wholeValley ? t('winterChoice.wholeValley') : stay.propertyName}
        <br />
        {longRange(stay.checkIn, stay.checkOut, lang)}
      </p>
    </div>
  );
}

const HERO_SHADE = 'linear-gradient(to bottom, rgba(20,28,32,0.5) 0%, rgba(20,28,32,0) 26%, rgba(20,28,32,0) 46%, rgba(20,28,32,0.86) 100%)';

/** PC only: a photo panel for screens that have no photo on the phone. */
function PcPanel({ photo, t, objectPosition, children }) {
  return (
    <div className={`hidden overflow-hidden lg:block ${PANEL}`} style={{ background: HERO_BG }} data-testid="winter-pc-panel">
      <Photo photo={photo} t={t} className="absolute inset-0 h-full w-full object-cover" style={{ objectPosition }} />
      <div className="absolute inset-0" style={{ background: HERO_SHADE }} />
      <div className={PANEL_LOGO}><Logo /></div>
      {children}
    </div>
  );
}

function useHeadingFocus(screen) {
  const ref = useRef(null);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    ref.current?.focus();
  }, [screen]);
  return ref;
}

function BackLink({ onClick, label }) {
  return (
    <div className="flex items-center pl-3 pr-6 pt-[10px] lg:-ml-1.5 lg:px-0 lg:pt-0">
      <button type="button" onClick={onClick} className={`flex min-h-[48px] items-center gap-1.5 pl-1.5 pr-3 text-[16px] font-medium ${focusRing}`}>
        <Chevron back />
        {label}
      </button>
    </div>
  );
}

/* ---------- loading / invalid (exported for the page shell) ---------- */

export function WinterStatusScreen({ language, title, busy = false, whatsappUrl = winterPreparation.whatsappUrl, t }) {
  return (
    <Column>
      <div className={`relative h-[330px] overflow-hidden ${PANEL}`} style={{ background: HERO_BG }}>
        <div className={PANEL_LOGO}><Logo /></div>
      </div>
      <div className="flex flex-col gap-6 px-6 pt-[30px] lg:my-auto lg:gap-8 lg:px-0 lg:pt-0" lang={language}>
        <h1 className="m-0 font-serif text-[34px] font-medium leading-[1.12] lg:text-[48px] lg:leading-[1.1]" aria-live={busy ? 'polite' : undefined}>{title}</h1>
        {!busy && (
          <p className="m-0 text-[15px] leading-[1.5] text-[#56615a] lg:text-[16px]">
            {t('winterChoice.talk')}{' '}
            <a href={whatsappUrl} className={textLink}>{t('winterChoice.talkLink')}</a>
          </p>
        )}
      </div>
    </Column>
  );
}

/* ---------- screens ---------- */

function MainScreen({ ctx, go, keep, busy, notice }) {
  const { t, lang, winter, otherLangHref, guidePath, creditCents, headingRef } = ctx;
  const { stay, choices, whatsappUrl } = winter;
  return (
    <Column>
      <div className={`relative h-[508px] overflow-hidden ${PANEL}`} style={{ background: HERO_BG }}>
        <Photo photo={photoForStay(stay.family)} t={t} eager className="absolute inset-0 h-full w-full object-cover" style={{ objectPosition: '78% 40%' }} />
        <div className="absolute inset-0" style={{ background: HERO_SHADE }} />
        <div className="absolute left-6 top-5 flex min-h-[49.5px] items-center lg:left-16 lg:top-11"><Logo /></div>
        <StayOverlay winter={winter} lang={lang} t={t} as="h1" headingRef={headingRef} />
      </div>
      {/* One language link: over the photo on the phone, top right of the choices on PC. */}
      <a href={otherLangHref} lang={lang === 'bg' ? 'en' : 'bg'} className={`absolute right-4 top-5 z-10 px-2 py-3 text-[15px] font-medium text-white no-underline lg:static lg:self-end lg:px-0 lg:text-[16px] lg:text-[#24332b] lg:hover:text-[#4c5c50] ${focusRing}`}>
        {t('winterChoice.otherLanguage')}
      </a>

      <div className="flex flex-col lg:my-auto lg:gap-11 lg:py-6">
      <div className="flex flex-col gap-[22px] px-6 pt-7 lg:gap-[26px] lg:px-0 lg:pt-0">
        {notice && <p className="m-0 rounded-[6px] bg-[#eef1ee] px-4 py-3 text-[16px] leading-[1.5]" role="status">{notice}</p>}
        <p className="m-0 text-[17px] leading-[1.55] lg:text-[20px]">
          {t('winterChoice.mainIntro')}{' '}
          <a href={guidePath} className={textLink}>{t('winterChoice.prepareLink')}</a>
        </p>
        {choices.keep.available && (
          <div className="flex flex-col gap-3 lg:gap-3.5">
            <button type="button" className={primaryBtn} onClick={keep} disabled={busy} aria-describedby="winter-keep-note" data-testid="winter-keep">
              {t('winterChoice.keepCta')}
            </button>
            <p id="winter-keep-note" className="m-0 text-[14px] leading-[1.5] text-[#56615a] lg:text-[15px]" data-testid="winter-keep-note">
              {winterPreparation.choices[lang].keepStatement}
            </p>
          </div>
        )}
      </div>

      <div className="flex flex-col px-6 pt-[34px] lg:px-0 lg:pt-0">
        <h2 className="m-0 mb-2.5 font-serif text-[25px] font-medium leading-[1.2] lg:mb-3 lg:text-[32px]">{t('winterChoice.otherTime')}</h2>
        {choices.changeDates.available ? (
          <button type="button" onClick={() => go('dates')} className={`flex items-center justify-between gap-4 border-b py-4 text-left lg:py-5 ${focusRing}`} style={{ borderColor: LINE }} data-testid="winter-dates-open">
            <span className="flex flex-col gap-[3px] lg:gap-1">
              <span className="text-[17px] font-semibold lg:text-[18px]">{t('winterChoice.chooseDates')}</span>
              <span className="text-[15px] text-[#56615a] lg:text-[16px]">{t('winterChoice.chooseDatesSub')}</span>
            </span>
            <Chevron />
          </button>
        ) : (
          <p className="m-0 border-b py-4 text-[16px] leading-[1.5] lg:py-5 lg:text-[17px]" style={{ borderColor: LINE }} data-testid="winter-dates-whatsapp">
            {t('winterChoice.datesWhatsapp')}{' '}
            <a href={whatsappUrl} className={textLink}>{t('winterChoice.talkLink')}</a>
          </p>
        )}
        {choices.credit.available && (
          <button type="button" onClick={() => go('credit')} className={`flex items-center justify-between gap-4 border-b py-4 text-left lg:py-5 ${focusRing}`} style={{ borderColor: LINE }} data-testid="winter-credit-open">
            <span className="flex flex-col gap-[3px] lg:gap-1">
              <span className="text-[17px] font-semibold lg:text-[18px]">{t('winterChoice.creditRow')}</span>
              <span className="text-[15px] text-[#56615a] lg:text-[16px]">{t('winterChoice.creditRowSub', { amount: euro(creditCents) })}</span>
            </span>
            <Chevron />
          </button>
        )}
      </div>
      </div>

      <p className="m-0 px-6 pb-8 pt-[26px] text-[15px] leading-[1.5] text-[#56615a] lg:px-0 lg:pb-0 lg:pt-0 lg:text-[16px]">
        {t('winterChoice.talk')}{' '}
        <a href={whatsappUrl} className={textLink}>{t('winterChoice.talkLink')}</a>
      </p>
    </Column>
  );
}

function DatesScreen({ ctx, go, submit, busy, error }) {
  const { t, lang, winter, base, headingRef } = ctx;
  const { stay } = winter;
  const nights = stay.nights;
  const today = useMemo(() => sofiaToday(), []);
  const firstMonth = monthKey(today);
  const lastMonth = shiftMonth(firstMonth, MAX_MONTHS_AHEAD - 1);
  const [month, setMonth] = useState(null);
  const [cache, setCache] = useState({});
  const [picked, setPicked] = useState(null);
  const [searching, setSearching] = useState(true);

  const load = useCallback(async (key) => {
    if (cache[key]) return cache[key];
    try {
      const res = await api.get(`${base}/date-options`, { params: { month: key } });
      const list = res.data?.data?.available || [];
      setCache((c) => ({ ...c, [key]: list }));
      return list;
    } catch {
      setCache((c) => ({ ...c, [key]: [] }));
      return [];
    }
  }, [base, cache]);

  // Open on the first month with free dates.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      for (let i = 0; i < MAX_MONTHS_AHEAD; i += 1) {
        const key = shiftMonth(firstMonth, i);
        const list = await load(key);
        if (cancelled) return;
        if (list.length) {
          setMonth(key);
          setPicked(list[0]);
          setSearching(false);
          return;
        }
      }
      if (!cancelled) { setMonth(firstMonth); setSearching(false); }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const showMonth = async (key) => {
    setMonth(key);
    await load(key);
  };

  const free = new Set(month ? cache[month] || [] : []);
  const loadingMonth = month && !cache[month];
  const checkout = picked ? addDays(picked, nights) : null;
  const inStay = (d) => picked && d >= picked && d <= checkout;

  const cells = [];
  if (month) {
    const first = utc(`${month}-01`);
    const lead = (first.getUTCDay() + 6) % 7;
    for (let i = 0; i < lead; i += 1) cells.push(null);
    for (let d = first; d.toISOString().slice(0, 7) === month; d = new Date(d.getTime() + 86400000)) {
      cells.push(d.toISOString().slice(0, 10));
    }
  }

  return (
    <Column>
      <PcPanel photo={photoForStay(stay.family)} t={t} objectPosition="78% 40%">
        <StayOverlay winter={winter} lang={lang} t={t} />
      </PcPanel>
      <BackLink onClick={() => go('main')} label={t('winterChoice.back')} />
      <div className="flex flex-1 flex-col lg:my-auto lg:flex-none lg:gap-[22px] lg:py-4">
      <div className="flex flex-col gap-2.5 px-6 pt-2.5 lg:px-0 lg:pt-0">
        <h1 ref={headingRef} tabIndex={-1} className="m-0 font-serif text-[34px] font-medium leading-[1.12] outline-none lg:text-[clamp(32px,2.8vw,40px)]">{t('winterChoice.datesHeading')}</h1>
        <p className="m-0 text-[16px] leading-[1.5] text-[#56615a] lg:text-[17px]">
          {t('winterChoice.datesSub', { place: stay.propertyName || t('winterChoice.wholeValley'), count: nights })}
        </p>
      </div>

      <div className="flex flex-col gap-2.5 px-4 pt-6 lg:gap-2 lg:px-0 lg:pt-0">
        {searching ? (
          <p className="m-0 px-2 text-[16px] text-[#56615a]" role="status">{t('winterChoice.loadingDates')}</p>
        ) : (
          <>
            <div className="flex items-center justify-between pl-2 lg:pl-0">
              <h2 className="m-0 text-[19px] font-semibold lg:text-[20px]" style={{ fontFamily: 'Inter, system-ui, sans-serif' }} aria-live="polite">{fmt(`${month}-01`, lang, { month: 'long', year: 'numeric' })}</h2>
              <div className="flex">
                <button type="button" aria-label={t('winterChoice.prevMonth')} disabled={month <= firstMonth} onClick={() => showMonth(shiftMonth(month, -1))} className={`flex h-12 w-12 items-center justify-center disabled:opacity-30 ${focusRing}`}><Chevron back /></button>
                <button type="button" aria-label={t('winterChoice.nextMonth')} disabled={month >= lastMonth} onClick={() => showMonth(shiftMonth(month, 1))} className={`flex h-12 w-12 items-center justify-center disabled:opacity-30 ${focusRing}`}><Chevron /></button>
              </div>
            </div>
            <div className="grid grid-cols-7 gap-y-1 text-center" data-testid="winter-date-grid">
              {WEEKDAYS[lang].map((n) => <div key={n} className="py-1 text-[13px] text-[#56615a] lg:text-[14px]" aria-hidden="true">{n}</div>)}
              {cells.map((d, i) => {
                if (!d) return <div key={`e${i}`} aria-hidden="true" />;
                const ok = free.has(d);
                const arrival = d === picked;
                const stayDay = inStay(d) && !arrival;
                const last = d === checkout;
                let cls = 'h-12 border-0 p-0 text-[16px] lg:h-[clamp(44px,6.2vh,56px)] lg:text-[17px] ';
                if (arrival) cls += 'rounded-l-[6px] bg-[#24332b] font-semibold text-white';
                else if (stayDay) cls += `bg-[#dfe5df] font-medium text-[#24332b] ${last ? 'rounded-r-[6px]' : ''}`;
                else if (ok) cls += 'bg-transparent font-semibold text-[#24332b]';
                else cls += 'bg-transparent font-normal text-[#737d76]';
                const label = `${weekday(d, lang)} ${dayNum(d)} ${monthName(d, lang)}, ${ok ? t('winterChoice.dayFree') : t('winterChoice.dayTaken')}`;
                return (
                  <button
                    key={d}
                    type="button"
                    disabled={!ok}
                    aria-label={label}
                    aria-pressed={arrival}
                    onClick={() => setPicked(d)}
                    className={`${cls} ${ok ? 'cursor-pointer' : 'cursor-default'} ${focusRing}`}
                  >
                    {dayNum(d)}
                  </button>
                );
              })}
            </div>
            {loadingMonth ? (
              <p className="m-0 mx-2 mt-1 text-[14px] text-[#56615a]" role="status">{t('winterChoice.loadingDates')}</p>
            ) : free.size === 0 ? (
              <p className="m-0 mx-2 mt-1 text-[14px] leading-[1.5] text-[#56615a]" role="status" data-testid="winter-no-dates">{t('winterChoice.noDates')}</p>
            ) : (
              <p className="m-0 mx-2 mt-1 text-[14px] leading-[1.5] text-[#56615a] lg:mx-0 lg:text-[15px]">{t('winterChoice.calendarHint')}</p>
            )}
          </>
        )}
      </div>

      <div className="sticky mt-auto flex flex-col gap-3 border-t bg-white px-6 pb-[26px] pt-[18px] lg:static lg:mt-0 lg:gap-3.5 lg:px-0 lg:pb-0 lg:pt-[22px]" style={{ borderColor: LINE, bottom: 'var(--consent-compact-height, 0px)' }}>
        {picked && <p className="m-0 font-serif text-[22px] leading-[1.25] lg:text-[25px]" data-testid="winter-picked" aria-live="polite">{longRange(picked, checkout, lang)}</p>}
        {error && <p className="m-0 text-[15px] font-medium text-[#8a2f1f]" role="alert">{error}</p>}
        <button type="button" className={primaryBtn} disabled={!picked || busy} onClick={() => submit(picked)} data-testid="winter-dates-submit">
          {t('winterChoice.datesSubmit')}
        </button>
        <p className="m-0 text-[14px] leading-[1.5] text-[#56615a] lg:text-[15px]">{t('winterChoice.datesNote')}</p>
      </div>
      </div>
    </Column>
  );
}

function CreditScreen({ ctx, go, submit, busy, error }) {
  const { t, lang, winter, creditCents, headingRef } = ctx;
  const { stay } = winter;
  const amount = euro(creditCents);
  return (
    <Column>
      <PcPanel photo="aframe" t={t} objectPosition="50% 60%" />
      <BackLink onClick={() => go('main')} label={t('winterChoice.back')} />
      <div className="flex flex-1 flex-col lg:my-auto lg:flex-none lg:gap-[30px] lg:py-6">
      <div className="flex flex-col gap-6 px-6 pt-2.5 lg:gap-[30px] lg:px-0 lg:pt-0">
        <h1 ref={headingRef} tabIndex={-1} className="m-0 font-serif text-[34px] font-medium leading-[1.12] outline-none lg:text-[clamp(38px,3.4vw,48px)] lg:leading-[1.1]">{t('winterChoice.creditHeading', { amount })}</h1>
        <Photo photo="aframe" t={t} sizes="(min-width: 640px) 560px, 100vw" className="h-[232px] w-full rounded-[6px] object-cover lg:hidden" style={{ objectPosition: '50% 74%' }} />
        <div className="flex flex-col gap-3.5 text-[17px] leading-[1.5] lg:gap-4 lg:text-[19px] lg:leading-[1.55]">
          <p className="m-0">{t('winterChoice.creditBody1')}</p>
          <p className="m-0">{t('winterChoice.creditBody2', { dates: shortRange(stay.checkIn, stay.checkOut, lang) })}</p>
        </div>
      </div>
      <div className="sticky mt-auto flex flex-col gap-3 bg-white px-6 pb-[26px] pt-[18px] lg:static lg:mt-0 lg:gap-3.5 lg:px-0 lg:pb-0 lg:pt-1.5" style={{ bottom: 'var(--consent-compact-height, 0px)' }}>
        {error && <p className="m-0 text-[15px] font-medium text-[#8a2f1f]" role="alert">{error}</p>}
        <button type="button" className={primaryBtn} disabled={busy} onClick={submit} data-testid="winter-credit">
          {t('winterChoice.creditAsk', { amount })}
        </button>
        <p className="m-0 text-[14px] leading-[1.5] text-[#56615a] lg:text-[15px]">{t('winterChoice.creditNote')}</p>
      </div>
      </div>
    </Column>
  );
}

function KeptScreen({ ctx, go }) {
  const { t, lang, winter, guidePath, headingRef } = ctx;
  const name = winter.guest?.firstName;
  return (
    <div className="relative min-h-[100svh] w-full overflow-hidden bg-[#2b2a2e] text-white" style={{ fontFamily: 'Inter, system-ui, sans-serif' }} data-testid="winter-kept">
      <Photo photo="lux" t={t} eager sizes="100vw" className="absolute inset-0 h-full w-full object-cover object-[72%_50%] lg:object-[50%_62%]" />
      <div className="absolute inset-0 lg:hidden" style={{ background: 'linear-gradient(to bottom, rgba(24,22,28,0.62) 0%, rgba(24,22,28,0.34) 34%, rgba(24,22,28,0) 56%, rgba(24,22,28,0.3) 74%, rgba(24,22,28,0.86) 100%)' }} />
      <div className="absolute inset-0 hidden lg:block" style={{ background: 'linear-gradient(to right, rgba(24,22,28,0.82) 0%, rgba(24,22,28,0.5) 42%, rgba(24,22,28,0) 74%)' }} />
      <div className="relative mx-auto flex min-h-[100svh] w-full max-w-[560px] flex-col px-6 pt-[26px] lg:mx-0 lg:max-w-none lg:px-16 lg:pt-11 lg:[--kept-pb:72px]" style={{ paddingBottom: 'calc(var(--kept-pb, 26px) + var(--consent-compact-height, 0px))' }}>
        <Logo />
        <div className="mt-12 flex flex-col gap-3.5 lg:mt-auto lg:max-w-[640px] lg:gap-[22px]">
          <h1 ref={headingRef} tabIndex={-1} className="m-0 font-serif text-[46px] font-medium leading-[1.06] outline-none lg:text-[clamp(64px,6.1vw,88px)] lg:leading-[1.02]">{t('winterChoice.keptTitle', { date: dayMonth(winter.stay.checkIn, lang) })}</h1>
          <p className="m-0 text-[18px] leading-[1.45] lg:text-[21px]">{name ? t('winterChoice.keptBody', { name }) : t('winterChoice.keptBodyNoName')}</p>
        </div>
        <div className="mt-auto flex flex-col gap-1.5 lg:mt-[22px] lg:flex-row lg:items-center lg:gap-8 lg:pt-3.5">
          <a href={guidePath} className={`flex min-h-[58px] items-center justify-center rounded-[6px] bg-white text-[18px] font-semibold text-[#24332b] no-underline lg:px-9 ${focusRing}`}>{t('winterChoice.keptPack')}</a>
          <button type="button" onClick={() => go('main')} className={`flex min-h-[48px] items-center justify-center text-[16px] font-medium text-white underline underline-offset-4 lg:text-[17px] ${focusRing}`}>{t('winterChoice.backToBooking')}</button>
        </div>
      </div>
    </div>
  );
}

/** Sent (request open) and the accepted / credit variants share this layout. */
function SentScreen({ ctx, title, rows, body, actions }) {
  const { t, winter, headingRef } = ctx;
  return (
    <Column>
      <div className={`relative h-[330px] overflow-hidden ${PANEL}`} style={{ background: HERO_BG }}>
        <Photo photo={photoForStay(winter.stay.family)} t={t} eager className="absolute inset-0 h-full w-full object-cover object-[82%_30%] lg:object-[78%_40%]" />
        <div className="absolute inset-0 lg:hidden" style={{ background: 'linear-gradient(to bottom, rgba(20,28,32,0.5) 0%, rgba(20,28,32,0) 40%)' }} />
        <div className="absolute inset-0 hidden lg:block" style={{ background: HERO_SHADE }} />
        <div className={PANEL_LOGO}><Logo /></div>
      </div>
      <div className="flex flex-col gap-6 px-6 pt-[30px] lg:my-auto lg:gap-[34px] lg:px-0 lg:py-6">
        <h1 ref={headingRef} tabIndex={-1} className="m-0 font-serif text-[34px] font-medium leading-[1.12] outline-none lg:text-[clamp(38px,3.4vw,48px)] lg:leading-[1.1]">{title}</h1>
        {rows.length > 0 && (
          <div className="flex flex-col gap-[18px] lg:gap-6">
            {rows.map((r) => (
              <div key={r.label} className="flex flex-col gap-[3px] lg:gap-[5px]">
                <span className="text-[15px] text-[#56615a] lg:text-[16px]">{r.label}</span>
                <span className={`text-[19px] lg:text-[22px] ${r.strong ? 'font-semibold' : ''}`}>{r.value}</span>
              </div>
            ))}
          </div>
        )}
        {body && <p className="m-0 text-[17px] leading-[1.5] lg:text-[19px] lg:leading-[1.55]">{body}</p>}
      </div>
      <div className="mt-auto flex justify-between gap-4 px-6 pb-6 pt-8 lg:mt-0 lg:gap-6 lg:px-0 lg:pb-0 lg:pt-0">{actions}</div>
    </Column>
  );
}

/* ---------- page ---------- */

export default function WinterBookingChoices({ token, data, language, t, reload }) {
  const winter = data.winter;
  const lang = language === 'bg' ? 'bg' : 'en';
  const base = `/public/reservation-credit-request/${encodeURIComponent(token)}`;
  const [view, setView] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const { openRequest, latestRequest, acknowledgement, stay, whatsappUrl } = winter;
  const derived = openRequest
    ? 'sent'
    : latestRequest?.type === 'date_change' && latestRequest.status === 'approved'
      ? 'accepted'
      : acknowledgement ? 'kept' : 'main';
  const screen = view || derived;
  const headingRef = useHeadingFocus(screen);

  useEffect(() => { window.scrollTo?.(0, 0); }, [screen]);

  // The global body overflow makes <body> the sticky container; on this page
  // only, let the viewport scroll so the bottom actions stay above the cookie
  // notice. Restored when leaving the page.
  useEffect(() => {
    const body = document.body;
    const previous = body.style.overflow;
    body.style.overflow = 'visible';
    return () => { body.style.overflow = previous; };
  }, []);

  const ctx = {
    t,
    lang,
    winter,
    base,
    headingRef,
    creditCents: data?.eligibility?.eligibleCreditCents || 0,
    guidePath: winterPreparation.guidePaths[lang],
    otherLangHref: `${lang === 'bg' ? '' : '/bg'}/reservation-credit-request/${encodeURIComponent(token)}`
  };

  const go = (next) => { setError(null); setView(next); };

  const run = async (fn, next) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await fn();
      await reload();
      setView(next);
    } catch (err) {
      const code = err?.response?.data?.code;
      setError(t(code === 'DATES_UNAVAILABLE' ? 'winterChoice.datesTaken' : 'winterChoice.error'));
    } finally {
      setBusy(false);
    }
  };

  const keep = () => run(() => api.post(`${base}/keep`, { locale: lang }), 'kept');
  const askDates = (checkIn) => run(() => api.post(`${base}/date-change`, { checkIn }), null);
  const askCredit = () => run(() => api.post(base, { flow: 'winter_choice' }), null);
  const withdraw = () => run(() => api.post(`${base}/withdraw`), 'main');

  const whatsappLink = <a href={whatsappUrl} className={`flex min-h-[48px] items-center text-[16px] ${textLink}`}>{t('winterChoice.whatsapp')}</a>;

  let content;
  if (screen === 'dates') content = <DatesScreen ctx={ctx} go={go} submit={askDates} busy={busy} error={error} />;
  else if (screen === 'credit') content = <CreditScreen ctx={ctx} go={go} submit={askCredit} busy={busy} error={error} />;
  else if (screen === 'kept') content = <KeptScreen ctx={ctx} go={go} />;
  else if (screen === 'sent') {
    const isDates = openRequest?.type === 'date_change';
    content = (
      <SentScreen
        ctx={ctx}
        title={t('winterChoice.sentTitle')}
        rows={[
          isDates
            ? { label: t('winterChoice.sentAsked'), value: longRange(openRequest.requestedCheckIn, openRequest.requestedCheckOut, lang), strong: true }
            : { label: t('winterChoice.sentAsked'), value: t('winterChoice.creditAmount', { amount: euro(ctx.creditCents) }), strong: true },
          { label: t('winterChoice.sentBooked'), value: longRange(stay.checkIn, stay.checkOut, lang) }
        ]}
        body={isDates
          ? (winter.guest?.email ? t('winterChoice.sentEmail', { email: winter.guest.email }) : null)
          : t('winterChoice.creditRequested')}
        actions={(
          <>
            {openRequest?.status === 'pending' ? (
              <button type="button" onClick={withdraw} disabled={busy} className={`flex min-h-[48px] items-center text-[16px] ${textLink}`} data-testid="winter-withdraw">
                {t('winterChoice.withdrawRequest')}
              </button>
            ) : <span />}
            {whatsappLink}
          </>
        )}
      />
    );
  } else if (screen === 'accepted') {
    content = (
      <SentScreen
        ctx={ctx}
        title={t('winterChoice.datesApproved', { dates: longRange(stay.checkIn, stay.checkOut, lang) })}
        rows={[]}
        body={null}
        actions={(
          <>
            <button type="button" onClick={() => go('main')} className={`flex min-h-[48px] items-center text-[16px] ${textLink}`}>{t('winterChoice.backToBooking')}</button>
            {whatsappLink}
          </>
        )}
      />
    );
  } else {
    const notice = latestRequest?.status === 'denied'
      ? (latestRequest.type === 'date_change' ? t('winterChoice.datesDenied') : t('creditRequest.denied'))
      : error;
    content = <MainScreen ctx={ctx} go={go} keep={keep} busy={busy} notice={notice} />;
  }

  return <div lang={lang} data-testid={`winter-screen-${screen}`}>{content}</div>;
}
