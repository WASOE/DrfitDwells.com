const nodemailer = require('nodemailer');
const { formatSofiaDisplayDate } = require('../utils/dateTime');
const { resolveGuideUrl, isPdfUrl } = require('../utils/arrivalGuideUrl');
const { htmlEscape } = require('../utils/htmlEscape');
const {
  BRAND_SAGE,
  buildDetailRowsTable,
  buildGuestTransactionalHtml,
  buildInternalNotificationHtml,
  GUEST_LIFECYCLE_RECEIVED_EXTRA_CSS,
  GUEST_LIFECYCLE_CONFIRMED_EXTRA_CSS,
  GUEST_LIFECYCLE_CANCELLED_EXTRA_CSS,
  INTERNAL_NOTIFICATION_EXTRA_CSS
} = require('./emailTemplates/guestLifecycleLayout');

const SUPPORT_CONTACT_EMAIL = process.env.CONTACT_EMAIL || 'jose@driftdwells.com';

const EMAIL_SITE_ORIGIN = (process.env.APP_URL || 'https://driftdwells.com').replace(/\/$/, '');
const INSTAGRAM_URL = (process.env.INSTAGRAM_URL || 'https://www.instagram.com/driftdwells/').trim();
const FACEBOOK_URL = (
  process.env.FACEBOOK_URL || 'https://www.facebook.com/profile.php?id=61569960933269'
).trim();

function isLocalOrUnroutableOrigin(origin) {
  try {
    const u = new URL(origin);
    const h = u.hostname.toLowerCase();
    if (u.protocol === 'file:') return true;
    return (
      h === 'localhost' ||
      h === '127.0.0.1' ||
      h === '0.0.0.0' ||
      h === '[::1]' ||
      h.endsWith('.local')
    );
  } catch {
    return true;
  }
}

function upgradeToHttpsIfRemote(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' && !isLocalOrUnroutableOrigin(url)) {
      u.protocol = 'https:';
      return u.href;
    }
  } catch {
    return url;
  }
  return url;
}

/**
 * Absolute URL for `<img src>` in lifecycle email HTML.
 * Uses EMAIL_BRAND_LOGO_URL when set; else joins EMAIL_BRAND_LOGO_PATH to a public origin.
 * When APP_URL points at localhost (typical dev), uses EMAIL_PUBLIC_ASSET_ORIGIN or EMAIL_LOGO_FALLBACK_ORIGIN
 * so previews and mail clients load a real HTTPS asset instead of a broken localhost URL.
 */
function resolveBrandLogoAbsoluteUrl() {
  const disable = process.env.EMAIL_BRAND_LOGO_DISABLE;
  if (disable === '1' || disable === 'true' || disable === 'yes') {
    return '';
  }
  const explicit = (process.env.EMAIL_BRAND_LOGO_URL || '').trim();
  if (explicit === '0' || explicit.toLowerCase() === 'off' || explicit.toLowerCase() === 'false') {
    return '';
  }
  if (explicit.startsWith('https://')) {
    return explicit;
  }
  if (explicit.startsWith('http://')) {
    return upgradeToHttpsIfRemote(explicit);
  }

  const path = (process.env.EMAIL_BRAND_LOGO_PATH || '/uploads/Logo/DRIFTS-01.png').trim();
  const normalized = path.startsWith('/') ? path : `/${path}`;

  const publicOrigin = (process.env.EMAIL_PUBLIC_ASSET_ORIGIN || '').trim().replace(/\/$/, '');
  if (publicOrigin.startsWith('https://') || publicOrigin.startsWith('http://')) {
    return `${upgradeToHttpsIfRemote(publicOrigin)}${normalized}`;
  }

  const fallbackOrigin = (process.env.EMAIL_LOGO_FALLBACK_ORIGIN || 'https://driftdwells.com')
    .trim()
    .replace(/\/$/, '');

  if (isLocalOrUnroutableOrigin(EMAIL_SITE_ORIGIN)) {
    return `${fallbackOrigin}${normalized}`;
  }

  let origin = EMAIL_SITE_ORIGIN;
  try {
    const u = new URL(origin);
    if (u.protocol === 'http:') {
      origin = upgradeToHttpsIfRemote(origin);
    }
  } catch {
    return `${fallbackOrigin}${normalized}`;
  }
  return `${String(origin).replace(/\/$/, '')}${normalized}`;
}

function copyrightYear() {
  return new Date().getFullYear();
}

function guestEmailFooterHtml() {
  const terms = `${EMAIL_SITE_ORIGIN}/terms`;
  const privacy = `${EMAIL_SITE_ORIGIN}/privacy`;
  const y = copyrightYear();
  return `
          <div class="footer">
            <p class="footer-tagline">Off-grid eco-retreat · Bulgaria</p>
            <p class="footer-home"><a href="${htmlEscape(EMAIL_SITE_ORIGIN)}">driftdwells.com</a></p>
            <p><a href="${htmlEscape(terms)}">Terms</a> · <a href="${htmlEscape(privacy)}">Privacy</a> · <a href="${htmlEscape(INSTAGRAM_URL)}">Instagram</a> · <a href="${htmlEscape(FACEBOOK_URL)}">Facebook</a></p>
            <p class="footer-legal">© ${y} Drift &amp; Dwells</p>
          </div>`;
}

function guestEmailFooterText() {
  return `driftdwells.com · Off-grid eco-retreat · Bulgaria
Terms: ${EMAIL_SITE_ORIGIN}/terms
Privacy: ${EMAIL_SITE_ORIGIN}/privacy
Instagram: ${INSTAGRAM_URL}
Facebook: ${FACEBOOK_URL}`;
}

function internalEmailSocialFooterHtml() {
  const y = copyrightYear();
  return `
          <div class="footer">
            <p class="footer-legal">© ${y} Drift &amp; Dwells. Internal notification.</p>
            <p><a href="${htmlEscape(INSTAGRAM_URL)}">Instagram</a> | <a href="${htmlEscape(FACEBOOK_URL)}">Facebook</a></p>
          </div>`;
}

/**
 * In-memory dedupe reservation store.
 * Entries: { status: 'inFlight'|'definitivelySent'|'ambiguous', at: number }
 * Only `definitivelySent` causes skipped-duplicate.
 */
const sentEvents = new Map();
const EVENT_TTL_MS = 10 * 60 * 1000;

function isEmailDeliveryRequired() {
  return process.env.EMAIL_DELIVERY_REQUIRED === '1' || process.env.EMAIL_DELIVERY_REQUIRED === 'true';
}

function parseBooleanEnv(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'yes') return true;
  if (normalized === '0' || normalized === 'false' || normalized === 'no') return false;
  return fallback;
}

function buildSmtpTransportConfig() {
  const smtpHost = (process.env.SMTP_HOST || '').trim();
  const tlsServername = (process.env.SMTP_TLS_SERVERNAME || '').trim();

  if (smtpHost) {
    const smtpPort = Number.parseInt(process.env.SMTP_PORT || '587', 10);
    const secure = parseBooleanEnv(process.env.SMTP_SECURE, smtpPort === 465);
    const smtpUser = process.env.SMTP_USER;
    const smtpPass = process.env.SMTP_PASS;
    const config = {
      host: smtpHost,
      port: Number.isFinite(smtpPort) ? smtpPort : 587,
      secure
    };
    if (smtpUser || smtpPass) {
      config.auth = { user: smtpUser || '', pass: smtpPass || '' };
    }
    if (tlsServername) {
      config.tls = { servername: tlsServername };
    }
    return { config, source: 'SMTP_HOST' };
  }

  const smtpUrl = (process.env.SMTP_URL || '').trim();
  if (!smtpUrl) return null;

  const config = { url: smtpUrl };
  if (tlsServername) {
    config.tls = { servername: tlsServername };
  }
  return { config, source: 'SMTP_URL' };
}

function cleanupSentEvents() {
  const now = Date.now();
  for (const [k, entry] of sentEvents) {
    const at = entry && typeof entry === 'object' ? entry.at : entry;
    if (typeof at === 'number' && now - at >= EVENT_TTL_MS) sentEvents.delete(k);
  }
}

const _cleanupInterval = setInterval(cleanupSentEvents, EVENT_TTL_MS);
if (_cleanupInterval.unref) _cleanupInterval.unref();

function getDedupeEntry(key) {
  const entry = sentEvents.get(key);
  if (!entry) return null;
  // Legacy numeric timestamp = definitivelySent
  if (typeof entry === 'number') {
    if (Date.now() - entry >= EVENT_TTL_MS) {
      sentEvents.delete(key);
      return null;
    }
    return { status: 'definitivelySent', at: entry };
  }
  if (typeof entry === 'object' && entry.at != null) {
    if (Date.now() - entry.at >= EVENT_TTL_MS) {
      sentEvents.delete(key);
      return null;
    }
    return entry;
  }
  return null;
}

/**
 * Reserve in-flight or detect definitive prior send.
 * @returns {'ok'|'definitivelySent'|'inFlight'}
 */
function reserveSendAttempt(key) {
  const existing = getDedupeEntry(key);
  if (existing?.status === 'definitivelySent') return 'definitivelySent';
  if (existing?.status === 'inFlight') return 'inFlight';
  // ambiguous does not block a new attempt as "sent"
  sentEvents.set(key, { status: 'inFlight', at: Date.now() });
  return 'ok';
}

function markDefinitivelySent(key) {
  sentEvents.set(key, { status: 'definitivelySent', at: Date.now() });
}

function releaseSendReservation(key) {
  const existing = getDedupeEntry(key);
  if (!existing || existing.status === 'inFlight' || existing.status === 'ambiguous') {
    sentEvents.delete(key);
  }
}

function markAmbiguousReservation(key) {
  sentEvents.set(key, { status: 'ambiguous', at: Date.now() });
}

/** @deprecated — kept for any external callers; prefers definitive-sent check only */
function markAndCheckEventRecentlySent(key) {
  const existing = getDedupeEntry(key);
  if (existing?.status === 'definitivelySent') return true;
  sentEvents.set(key, { status: 'inFlight', at: Date.now() });
  return false;
}

function __resetEmailDedupeForTesting() {
  sentEvents.clear();
}

class EmailService {
  constructor() {
    this.transporter = null;
    this.isConfigured = false;
    this.lastInitError = null;
    this.initPromise = this.init();
  }

  async init() {
    const transportConfig = buildSmtpTransportConfig();

    if (!transportConfig) {
      this.lastInitError = 'SMTP transport not configured';
      if (isEmailDeliveryRequired()) {
        console.error('📧 EMAIL DELIVERY REQUIRED but SMTP transport is missing');
      } else {
        console.log('📧 SMTP transport not configured - emails will be logged instead of sent');
      }
      return;
    }

    try {
      this.transporter = nodemailer.createTransport(transportConfig.config);
      this.isConfigured = true;
      this.lastInitError = null;
      console.log(`📧 Email service configured with SMTP (${transportConfig.source})`);
      if (process.env.NODE_ENV === 'production') {
        try {
          await this.transporter.verify();
          console.log('📧 Email transporter verified');
        } catch (verifyErr) {
          // Keep singleton transporter; temporary verify failure must not discard it.
          console.error('📧 Email transporter verification failed:', verifyErr.message);
          this.lastInitError = verifyErr.message || 'SMTP verify failed';
          if (isEmailDeliveryRequired()) {
            console.error('📧 EMAIL DELIVERY REQUIRED and transporter verification failed');
          }
        }
      }
    } catch (error) {
      console.error('📧 Failed to configure email service:', error.message);
      this.lastInitError = error.message || 'SMTP transport init failed';
    }
  }

  async sendEmail({
    to,
    subject,
    html,
    text,
    trigger,
    bookingId,
    skipIdempotencyWindow = false,
    omitBodyFromLogs = false,
    // Batch 9 — optional additive parameters used ONLY by the message-automation
    // realEmailProvider. If neither is supplied, legacy behaviour is byte-
    // identical to before Batch 9. If supplied, the legacy `booking:*` header
    // pair is NOT also stamped (custom tag/metadata takes full ownership of
    // the Postmark header namespace for that send) — this is what lets the
    // webhook router cleanly route dispatch events to MessageDeliveryEvent
    // instead of EmailEvent.
    postmarkTag = null,
    postmarkMetadata = null,
    /** Optional: called exactly once immediately before transporter.sendMail */
    onProviderAttemptStarted = null
  } = {}) {
    if (this.initPromise) {
      await this.initPromise;
    }

    const dedupeKey =
      !skipIdempotencyWindow && bookingId && trigger
        ? `${bookingId}:${trigger}`
        : null;
    let reserved = false;
    let providerAttemptInvoked = false;

    if (dedupeKey) {
      const reserve = reserveSendAttempt(dedupeKey);
      if (reserve === 'definitivelySent') {
        console.log('📧 Skipping duplicate email (idempotency):', { bookingId, trigger });
        return { success: true, method: 'skipped-duplicate' };
      }
      if (reserve === 'inFlight') {
        console.log('📧 Skipping duplicate email (in-flight):', { bookingId, trigger });
        return { success: true, method: 'skipped-duplicate' };
      }
      reserved = true;
    }

    const emailData = {
      from: process.env.EMAIL_FROM || 'Drift & Dwells <bookings@driftdwells.com>',
      to,
      subject,
      html,
      text,
      trigger,
      bookingId,
      timestamp: new Date().toISOString()
    };

    if (!this.isConfigured || !this.transporter) {
      const missingTransportError = this.lastInitError || 'SMTP transport unavailable';
      if (reserved && dedupeKey) releaseSendReservation(dedupeKey);
      if (isEmailDeliveryRequired()) {
        console.error('📧 Required email delivery failed before send:', {
          trigger,
          bookingId,
          to,
          error: missingTransportError
        });
        return { success: false, method: 'unavailable', error: missingTransportError };
      }
      if (omitBodyFromLogs) {
        console.log('📧 EMAIL LOG (body redacted):', JSON.stringify({
          to: emailData.to,
          subject: emailData.subject,
          trigger: emailData.trigger,
          bookingId: emailData.bookingId,
          timestamp: emailData.timestamp,
          body: '[redacted]'
        }, null, 2));
      } else {
        console.log('📧 EMAIL LOG:', JSON.stringify(emailData, null, 2));
      }
      return { success: true, method: 'logged' };
    }

    try {
      const mailOptions = {
        from: emailData.from,
        to: emailData.to,
        subject: emailData.subject,
        html: emailData.html,
        text: emailData.text
      };

      const hasCustomTag = typeof postmarkTag === 'string' && postmarkTag.trim().length > 0;
      const hasCustomMetadata = postmarkMetadata
        && typeof postmarkMetadata === 'object'
        && !Array.isArray(postmarkMetadata)
        && Object.keys(postmarkMetadata).length > 0;
      if (hasCustomTag || hasCustomMetadata) {
        const headers = {};
        if (hasCustomTag) headers['X-PM-Tag'] = postmarkTag;
        if (hasCustomMetadata) headers['X-PM-Metadata'] = JSON.stringify(postmarkMetadata);
        mailOptions.headers = headers;
      } else if (emailData.bookingId) {
        mailOptions.headers = {
          'X-PM-Tag': `booking:${emailData.bookingId}`,
          'X-PM-Metadata': JSON.stringify({
            bookingId: emailData.bookingId,
            trigger: emailData.trigger
          })
        };
      }

      if (typeof onProviderAttemptStarted === 'function') {
        await onProviderAttemptStarted();
      }
      providerAttemptInvoked = true;

      const info = await this.transporter.sendMail(mailOptions);

      console.log('📧 Email sent successfully:', {
        messageId: info.messageId,
        trigger,
        bookingId,
        to
      });

      if (reserved && dedupeKey) markDefinitivelySent(dedupeKey);
      return { success: true, method: 'sent', messageId: info.messageId };
    } catch (error) {
      console.error('📧 Failed to send email:', {
        error: error.message,
        trigger,
        bookingId,
        to
      });

      if (reserved && dedupeKey) {
        if (providerAttemptInvoked) markAmbiguousReservation(dedupeKey);
        else releaseSendReservation(dedupeKey);
      }

      const err = error instanceof Error ? error : new Error(String(error));
      // Callback threw before sendMail — pre-provider failure for callers using the seam.
      if (!providerAttemptInvoked && typeof onProviderAttemptStarted === 'function') {
        err.code = err.code || 'PROVIDER_ATTEMPT_CALLBACK_FAILED';
        throw err;
      }
      // After boundary callback, sendMail rejection is uncertain for confirmation SM.
      if (providerAttemptInvoked && typeof onProviderAttemptStarted === 'function') {
        err.code = err.code || 'SMTP_SEND_THROW';
        throw err;
      }

      if (isEmailDeliveryRequired()) {
        return { success: false, method: 'failed', error: error.message };
      }
      console.log('📧 EMAIL LOG (failed to send):', JSON.stringify(emailData, null, 2));
      return { success: false, method: 'logged', error: error.message };
    }
  }

  /**
   * Readiness verify for the singleton transporter. No sendMail. No MRI.
   * Does not null the transporter on temporary verify failure.
   */
  async verifyTransportReady(options = {}) {
    if (typeof this._verifyTransportReadyForTesting === 'function') {
      return this._verifyTransportReadyForTesting(options);
    }

    const timeoutMs = Number.isFinite(Number(options.timeoutMs))
      ? Math.max(1, Number(options.timeoutMs))
      : 15_000;
    const checkedAt = new Date();
    const generation = (this._verifyGeneration = (this._verifyGeneration || 0) + 1);

    if (this.initPromise) {
      try {
        await this.initPromise;
      } catch {
        /* init errors are reflected on instance fields */
      }
    }

    const transportConfig = buildSmtpTransportConfig();
    if (!transportConfig) {
      this.lastInitError = 'SMTP transport not configured';
      return {
        ok: false,
        configured: false,
        verified: false,
        checkedAt,
        errorCode: 'SMTP_NOT_CONFIGURED',
        error: 'SMTP transport not configured',
        source: null,
        diagnostics: {
          configured: false,
          host: null,
          port: null,
          secure: null,
          tlsServername: null,
          source: null,
          hasAuth: false
        }
      };
    }

    if (!this.transporter) {
      try {
        this.transporter = nodemailer.createTransport(transportConfig.config);
        this.isConfigured = true;
        this.lastInitError = null;
      } catch (err) {
        const message = String(err?.message || 'SMTP transport init failed').slice(0, 500);
        this.lastInitError = message;
        return {
          ok: false,
          configured: true,
          verified: false,
          checkedAt,
          errorCode: 'SMTP_INIT_FAILED',
          error: message,
          source: transportConfig.source,
          diagnostics: {
            configured: true,
            host: transportConfig.config.host || null,
            port: transportConfig.config.port || null,
            secure: Boolean(transportConfig.config.secure),
            tlsServername: transportConfig.config.tls?.servername || null,
            source: transportConfig.source,
            hasAuth: Boolean(transportConfig.config.auth)
          }
        };
      }
    }

    let timeoutHandle = null;
    let settled = false;
    const diagnostics = {
      configured: true,
      host: transportConfig.config.host || null,
      port: transportConfig.config.port || null,
      secure: Boolean(transportConfig.config.secure),
      tlsServername: transportConfig.config.tls?.servername || null,
      source: transportConfig.source,
      hasAuth: Boolean(transportConfig.config.auth)
    };

    try {
      const verifyFn =
        typeof options.verifyFn === 'function'
          ? options.verifyFn
          : () => this.transporter.verify();

      const verifyPromise = Promise.resolve()
        .then(() => verifyFn())
        .then((value) => {
          if (settled || this._verifyGeneration !== generation) return null;
          return { ok: true, value };
        })
        .catch((err) => {
          if (settled || this._verifyGeneration !== generation) return null;
          return { ok: false, err };
        });

      const timeoutPromise = new Promise((resolve) => {
        timeoutHandle = setTimeout(() => {
          if (settled || this._verifyGeneration !== generation) {
            resolve(null);
            return;
          }
          const err = new Error(`SMTP verify timed out after ${timeoutMs}ms`);
          err.code = 'SMTP_VERIFY_TIMEOUT';
          resolve({ ok: false, err });
        }, timeoutMs);
      });

      const outcome = await Promise.race([verifyPromise, timeoutPromise]);
      settled = true;

      if (!outcome || this._verifyGeneration !== generation) {
        return {
          ok: false,
          configured: true,
          verified: false,
          checkedAt,
          errorCode: 'SMTP_VERIFY_SUPERSEDED',
          error: 'SMTP verify superseded',
          source: transportConfig.source,
          diagnostics
        };
      }

      if (outcome.ok) {
        this.isConfigured = true;
        this.lastInitError = null;
        return {
          ok: true,
          configured: true,
          verified: true,
          checkedAt,
          errorCode: null,
          error: null,
          source: transportConfig.source,
          diagnostics
        };
      }

      const message = String(outcome.err?.message || 'SMTP verify failed').slice(0, 500);
      this.lastInitError = message;
      return {
        ok: false,
        configured: true,
        verified: false,
        checkedAt,
        errorCode: outcome.err?.code || 'SMTP_VERIFY_FAILED',
        error: message,
        source: transportConfig.source,
        diagnostics
      };
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      settled = true;
    }
  }

  generateBookingReceivedEmail(booking, cabin) {
    const checkIn = new Date(booking.checkIn);
    const checkOut = new Date(booking.checkOut);
    const nights = Math.ceil((checkOut - checkIn) / (1000 * 3600 * 24));

    const FALLBACK_STAY_ENTITY = {
      name: 'Your stay',
      location: '',
      arrivalWindowDefault: '',
      meetingPoint: undefined,
      packingList: [],
      arrivalGuideUrl: '',
      safetyNotes: '',
      emergencyContact: ''
    };
    let stay;
    if (cabin != null && typeof cabin === 'object') {
      stay = cabin;
    } else {
      console.warn('[email] generateBookingReceivedEmail: missing cabin/cabinType entity; using placeholder', {
        bookingId: booking?._id != null ? String(booking._id) : undefined
      });
      stay = FALLBACK_STAY_ENTITY;
    }

    const bookingDetailRows = [
      { label: 'Cabin', valueHtml: `${htmlEscape(stay.name)} • ${htmlEscape(stay.location)}` },
      {
        label: 'Check-in',
        valueHtml: `${htmlEscape(formatSofiaDisplayDate(checkIn, 'en-GB'))} (${htmlEscape(stay.arrivalWindowDefault || 'TBD')})`
      },
      { label: 'Check-out', valueHtml: htmlEscape(formatSofiaDisplayDate(checkOut, 'en-GB')) },
      {
        label: 'Duration',
        valueHtml: htmlEscape(`${nights} night${nights !== 1 ? 's' : ''}`)
      },
      {
        label: 'Guests',
        valueHtml: htmlEscape(
          `${booking.adults} adult${booking.adults !== 1 ? 's' : ''}${
            booking.children > 0
              ? `, ${booking.children} child${booking.children !== 1 ? 'ren' : ''}`
              : ''
          }`
        )
      },
      { label: 'Trip type', valueHtml: htmlEscape(booking.tripType || 'Custom Experience') }
    ];
    if (booking.transportMethod && booking.transportMethod !== 'Not selected') {
      bookingDetailRows.push({ label: 'Transport', valueHtml: htmlEscape(booking.transportMethod) });
    }
    bookingDetailRows.push({
      label: 'Total',
      valueHtml: `<span class="total-accent">€${htmlEscape(String(booking.totalPrice))}</span>`
    });
    const receivedDetailsTable = buildDetailRowsTable(bookingDetailRows);

    const bodyHtml = `
            <h2 class="email-heading">Hello ${htmlEscape(booking.guestInfo?.firstName)}</h2>
            <p class="lede">Thank you for choosing Drift &amp; Dwells. We've received your booking request and will confirm your stay as soon as we can—usually within 24 hours. This email is not a final confirmation yet.</p>

            <div class="booking-details">
              <h3>Your request</h3>
              ${receivedDetailsTable}
            </div>

            ${stay.meetingPoint?.googleMapsUrl ? `
            <div class="guidance-section">
              <h3>Directions</h3>
              <p><strong>Meeting point:</strong> ${htmlEscape(stay.meetingPoint.label || stay.location)}</p>
              <a href="${stay.meetingPoint.googleMapsUrl}" class="btn btn-brand" target="_blank" rel="noopener noreferrer">Open in Google Maps</a>
              ${stay.meetingPoint.what3words ? `<a href="https://what3words.com/${stay.meetingPoint.what3words}" class="btn btn-brand" target="_blank" rel="noopener noreferrer">///${stay.meetingPoint.what3words}</a>` : ''}
              ${stay.meetingPoint.lat && stay.meetingPoint.lng ? `<p style="margin: 10px 0 0; font-family: ui-monospace, monospace; background: #fff; padding: 8px 10px; border-radius: 6px; font-size: 14px;">GPS: ${stay.meetingPoint.lat}, ${stay.meetingPoint.lng}</p>` : ''}
            </div>
            ` : ''}

            ${stay.packingList && stay.packingList.length > 0 ? `
            <div class="packing-list">
              <h3>Packing list</h3>
              <ul>
                ${stay.packingList.slice(0, 5).map(item => `<li>${htmlEscape(item)}</li>`).join('')}
                ${stay.packingList.length > 5 ? `<li><em>... and ${stay.packingList.length - 5} more items</em></li>` : ''}
              </ul>
              ${stay.packingList.length > 5 ? '<p><em>See full packing list in your booking confirmation email.</em></p>' : ''}
            </div>
            ` : ''}

            ${stay.location && (stay.location.toLowerCase().includes('valley') || stay.location.toLowerCase().includes('the valley')) ? `
            <div class="guidance-section valley">
              <h3>Welcome guide</h3>
              <p>Use your trip guide to complete checklists, choose your arrival route, and prepare for The Valley.</p>
              <a href="${process.env.APP_URL || 'http://localhost:5173'}/my-trip/${booking._id}/valley-guide" class="btn btn-secondary" target="_blank" rel="noopener noreferrer">Open welcome guide</a>
              <p style="margin-top: 10px; font-size: 14px; color: #5a5a54;">Please complete your trip checklist at least 24 hours before arrival.</p>
            </div>
            ` : ''}

            ${stay.arrivalGuideUrl ? `
            <div class="guidance-section">
              <h3>Arrival guide</h3>
              <p>Open practical route and arrival instructions (save offline before travel):</p>
              <a href="${resolveGuideUrl(stay.arrivalGuideUrl, process.env.APP_URL)}" class="btn btn-brand" target="_blank" rel="noopener noreferrer">${isPdfUrl(stay.arrivalGuideUrl) ? 'Download PDF guide' : 'Open arrival guide'}</a>
            </div>
            ` : ''}

            ${stay.safetyNotes ? `
            <div class="safety-notes">
              <h3>Safety &amp; house rules</h3>
              <p>${htmlEscape(stay.safetyNotes)}</p>
            </div>
            ` : ''}

            ${stay.emergencyContact ? `
            <div class="contact-info">
              <h3>Emergency contact</h3>
              <p><strong>${htmlEscape(stay.emergencyContact)}</strong></p>
            </div>
            ` : ''}

            <div class="guidance-section">
              <h3>Payment</h3>
              <p>If your booking is confirmed, <strong>€${booking.totalPrice}</strong> is due on arrival unless we tell you otherwise. We accept cash and major cards.</p>
            </div>

            <p style="margin-top: 26px;">Once your stay is confirmed, we'll follow up with a confirmation email. Closer to your dates, we'll send practical arrival instructions.</p>

            <p>Questions? Reply to this email or write to ${htmlEscape(SUPPORT_CONTACT_EMAIL)}.</p>

            <p>With warm regards,<br>The Drift &amp; Dwells team</p>
    `;

    const html = buildGuestTransactionalHtml({
      title: 'Booking request received — Drift & Dwells',
      preheader: `We received your request for ${htmlEscape(stay.name)} — check-in ${formatSofiaDisplayDate(checkIn, 'en-GB')}`,
      logoUrl: resolveBrandLogoAbsoluteUrl(),
      siteHomeUrl: EMAIL_SITE_ORIGIN,
      headerAccentColor: BRAND_SAGE,
      headerLogoWidth: 208,
      headerTagline:
        '<span class="email-kicker">Request received</span><span class="email-tagline-lead">We will confirm your stay by email.</span>',
      bodyHtml,
      extraHeadCss: GUEST_LIFECYCLE_RECEIVED_EXTRA_CSS,
      footerHtml: guestEmailFooterHtml()
    });

    const text = `
Drift & Dwells — Booking request received

Hello ${booking.guestInfo.firstName},

Thank you for choosing Drift & Dwells. We've received your booking request (this is not a final confirmation yet). We usually confirm within 24 hours.

YOUR REQUEST:
- Cabin: ${stay.name} • ${stay.location}
- Check-in: ${formatSofiaDisplayDate(checkIn, 'en-GB')} (${stay.arrivalWindowDefault || 'TBD'})
- Check-out: ${formatSofiaDisplayDate(checkOut, 'en-GB')}
- Duration: ${nights} night${nights !== 1 ? 's' : ''}
- Guests: ${booking.adults} adult${booking.adults !== 1 ? 's' : ''}${booking.children > 0 ? `, ${booking.children} child${booking.children !== 1 ? 'ren' : ''}` : ''}
- Trip Type: ${booking.tripType || 'Custom Experience'}
${booking.transportMethod && booking.transportMethod !== 'Not selected' ? `- Transport: ${booking.transportMethod}` : ''}
- Total: €${booking.totalPrice}

${stay.meetingPoint?.googleMapsUrl ? `
DIRECTIONS:
Meeting Point: ${stay.meetingPoint.label || stay.location}
Google Maps: ${stay.meetingPoint.googleMapsUrl}
${stay.meetingPoint.what3words ? `What3Words: ///${stay.meetingPoint.what3words}` : ''}
${stay.meetingPoint.lat && stay.meetingPoint.lng ? `GPS: ${stay.meetingPoint.lat}, ${stay.meetingPoint.lng}` : ''}
` : ''}

${stay.packingList && stay.packingList.length > 0 ? `
PACKING LIST:
${stay.packingList.slice(0, 5).map(item => `- ${item}`).join('\n')}
${stay.packingList.length > 5 ? `... and ${stay.packingList.length - 5} more items` : ''}
` : ''}

${stay.location && (stay.location.toLowerCase().includes('valley') || stay.location.toLowerCase().includes('the valley')) ? `
INTERACTIVE WELCOME GUIDE:
Open your trip guide: ${process.env.APP_URL || 'http://localhost:5173'}/my-trip/${booking._id}/valley-guide
Complete your trip checklist 24 hours before arrival.
` : ''}

${stay.arrivalGuideUrl ? `
ARRIVAL GUIDE: ${resolveGuideUrl(stay.arrivalGuideUrl, process.env.APP_URL)}
` : ''}

${stay.safetyNotes ? `
SAFETY & HOUSE RULES:
${stay.safetyNotes}
` : ''}

${stay.emergencyContact ? `
EMERGENCY CONTACT: ${stay.emergencyContact}
` : ''}

PAYMENT: If confirmed, €${booking.totalPrice} is due on arrival unless we tell you otherwise (cash or major cards).

Once your stay is confirmed, we'll email you again. Closer to your trip, we'll send arrival instructions.

Questions? ${SUPPORT_CONTACT_EMAIL}

Warm regards,
The Drift & Dwells team

${guestEmailFooterText()}
    `;

    return {
      subject: `Booking request received — ${stay.name} (${formatSofiaDisplayDate(checkIn, 'en-GB')})`,
      html,
      text
    };
  }

  generateBookingConfirmedEmail(booking, cabin) {
    const checkIn = new Date(booking.checkIn);
    const checkOut = new Date(booking.checkOut);
    const nights = Math.ceil((checkOut - checkIn) / (1000 * 3600 * 24));
    const winterVillage = booking.craft?.extras?.winterVillage || null;

    const confirmedDetailRows = [
      { label: 'Cabin', valueHtml: `${htmlEscape(cabin.name)} • ${htmlEscape(cabin.location)}` },
      ...(winterVillage?.productName
        ? [{ label: 'Winter Village package', valueHtml: htmlEscape(winterVillage.productName) }]
        : []),
      {
        label: 'Check-in',
        valueHtml: `${htmlEscape(formatSofiaDisplayDate(checkIn, 'en-GB'))} (${htmlEscape(cabin.arrivalWindowDefault || 'TBD')})`
      },
      { label: 'Check-out', valueHtml: htmlEscape(formatSofiaDisplayDate(checkOut, 'en-GB')) },
      {
        label: 'Duration',
        valueHtml: htmlEscape(`${nights} night${nights !== 1 ? 's' : ''}`)
      },
      ...(winterVillage
        ? [
            {
              label: 'Guests',
              valueHtml: htmlEscape(
                [
                  `${winterVillage.adults || booking.adults || 0} adult${
                    Number(winterVillage.adults || booking.adults || 0) === 1 ? '' : 's'
                  }`,
                  winterVillage.children4to12
                    ? `${winterVillage.children4to12} child${
                        Number(winterVillage.children4to12) === 1 ? '' : 'ren'
                      } aged 4–12`
                    : null,
                  winterVillage.under4
                    ? `${winterVillage.under4} under 4`
                    : null
                ]
                  .filter(Boolean)
                  .join(', ')
              )
            },
            {
              label: 'Sauna & hot tubs',
              valueHtml: htmlEscape(
                winterVillage.wellnessSelected || winterVillage.wellnessIncluded
                  ? 'Scheduled sauna and hot-tub session included'
                  : 'Not selected'
              )
            }
          ]
        : []),
      {
        label: 'Total paid',
        valueHtml: `<span class="total-accent">€${htmlEscape(String(booking.totalPrice))}</span>`
      },
      ...(booking.bookingReference || booking.confirmationCode
        ? [
            {
              label: 'Booking reference',
              valueHtml: htmlEscape(
                String(booking.bookingReference || booking.confirmationCode)
              )
            }
          ]
        : [])
    ];
    const confirmedDetailsTable = buildDetailRowsTable(confirmedDetailRows);

    const inclusionsHtml =
      winterVillage && Array.isArray(winterVillage.inclusions) && winterVillage.inclusions.length
        ? `<ul>${winterVillage.inclusions
            .map((item) => `<li>${htmlEscape(String(item))}</li>`)
            .join('')}</ul>`
        : '';

    const transferNote =
      winterVillage &&
      (winterVillage.productId === 'parent-child' || winterVillage.productId === 'christmas')
        ? '<p>Your hosted package includes the return mountain transfer between the designated parking area and The Valley. Practical arrival details will follow before travel.</p>'
        : '<p>We\'ll send practical arrival instructions and local notes a few days before you travel.</p>';

    const bodyHtml = `
            <div class="confirmed-badge" role="status">Booking confirmed</div>

            <h2 class="email-heading">Hello ${htmlEscape(booking.guestInfo?.firstName)}</h2>
            <p class="lede">Your stay at <strong>${htmlEscape(cabin.name)}</strong> is confirmed. We're glad you'll be with us for a quiet off-grid retreat.</p>

            <div class="booking-details">
              <h3>Confirmed stay</h3>
              ${confirmedDetailsTable}
              ${
                inclusionsHtml
                  ? `<h3>Confirmed inclusions</h3>${inclusionsHtml}`
                  : ''
              }
            </div>

            ${transferNote}

            <p>Reply to this email any time if you have questions or special requests.</p>

            <p>We look forward to hosting you.</p>

            <p>With warm regards,<br>The Drift &amp; Dwells team</p>
    `;

    const html = buildGuestTransactionalHtml({
      title: 'Booking confirmed — Drift & Dwells',
      preheader: `You're confirmed for ${htmlEscape(cabin.name)} — check-in ${formatSofiaDisplayDate(checkIn, 'en-GB')}`,
      logoUrl: resolveBrandLogoAbsoluteUrl(),
      siteHomeUrl: EMAIL_SITE_ORIGIN,
      headerAccentColor: '#6d8f75',
      headerLogoWidth: 208,
      headerTagline:
        '<span class="email-kicker">Confirmed</span><span class="email-tagline-lead">Your stay is on our calendar.</span>',
      bodyHtml,
      extraHeadCss: GUEST_LIFECYCLE_CONFIRMED_EXTRA_CSS,
      footerHtml: guestEmailFooterHtml()
    });

    const textGuests = winterVillage
      ? [
          `${winterVillage.adults || booking.adults || 0} adult(s)`,
          winterVillage.children4to12
            ? `${winterVillage.children4to12} child(ren) aged 4–12`
            : null,
          winterVillage.under4 ? `${winterVillage.under4} under 4` : null
        ]
          .filter(Boolean)
          .join(', ')
      : null;

    const text = `
Drift & Dwells — Booking confirmed

BOOKING CONFIRMED

Hello ${booking.guestInfo.firstName},

Your stay at ${cabin.name} is confirmed. We're glad you'll be with us for a quiet off-grid retreat.

CONFIRMED STAY:
- Cabin: ${cabin.name} • ${cabin.location}
${winterVillage?.productName ? `- Winter Village package: ${winterVillage.productName}\n` : ''}- Check-in: ${formatSofiaDisplayDate(checkIn, 'en-GB')} (${cabin?.arrivalWindowDefault || 'TBD'})
- Check-out: ${formatSofiaDisplayDate(checkOut, 'en-GB')}
- Duration: ${nights} night${nights !== 1 ? 's' : ''}
${textGuests ? `- Guests: ${textGuests}\n` : ''}${
      winterVillage
        ? `- Sauna & hot tubs: ${
            winterVillage.wellnessSelected || winterVillage.wellnessIncluded
              ? 'Scheduled sauna and hot-tub session included'
              : 'Not selected'
          }\n`
        : ''
    }- Total paid: €${booking.totalPrice}
${
  booking.bookingReference || booking.confirmationCode
    ? `- Booking reference: ${booking.bookingReference || booking.confirmationCode}\n`
    : ''
}
${
  winterVillage && Array.isArray(winterVillage.inclusions) && winterVillage.inclusions.length
    ? `INCLUSIONS:\n${winterVillage.inclusions.map((item) => `- ${item}`).join('\n')}\n\n`
    : ''
}${
      winterVillage &&
      (winterVillage.productId === 'parent-child' || winterVillage.productId === 'christmas')
        ? 'Your hosted package includes the return mountain transfer between the designated parking area and The Valley. Practical arrival details will follow before travel.'
        : "We'll send practical arrival instructions and local notes a few days before you travel."
    }

Questions? Reply to this email or ${SUPPORT_CONTACT_EMAIL}

Warm regards,
The Drift & Dwells team

${guestEmailFooterText()}
    `;

    return {
      subject: `Booking confirmed — ${cabin.name} (${formatSofiaDisplayDate(checkIn, 'en-GB')})`,
      html,
      text
    };
  }

  generateBookingCancelledEmail(booking, cabin) {
    const checkIn = new Date(booking.checkIn);
    const checkOut = new Date(booking.checkOut);

    const cancelledDetailRows = [
      { label: 'Cabin', valueHtml: `${htmlEscape(cabin.name)} • ${htmlEscape(cabin.location)}` },
      { label: 'Check-in', valueHtml: htmlEscape(formatSofiaDisplayDate(checkIn, 'en-GB')) },
      { label: 'Check-out', valueHtml: htmlEscape(formatSofiaDisplayDate(checkOut, 'en-GB')) },
      { label: 'Total', valueHtml: htmlEscape(`€${booking.totalPrice}`) }
    ];
    const cancelledDetailsTable = buildDetailRowsTable(cancelledDetailRows);

    const bodyHtml = `
            <div class="cancelled-badge" role="status">Booking cancelled</div>

            <h2 class="email-heading">Hello ${htmlEscape(booking.guestInfo?.firstName)}</h2>
            <p class="lede">Your booking for <strong>${htmlEscape(cabin.name)}</strong> has been cancelled. If you were not expecting this, please reach out—we're here to help.</p>

            <div class="booking-details">
              <h3>Cancelled stay</h3>
              ${cancelledDetailsTable}
            </div>

            <p>If you have questions about this cancellation or would like to plan another visit, reply to this email or contact ${htmlEscape(SUPPORT_CONTACT_EMAIL)}.</p>

            <p>We would be glad to host you another time.</p>

            <p>With warm regards,<br>The Drift &amp; Dwells team</p>
    `;

    const html = buildGuestTransactionalHtml({
      title: 'Booking cancelled — Drift & Dwells',
      preheader: `Your stay at ${htmlEscape(cabin.name)} was cancelled — we're here if you need us`,
      logoUrl: resolveBrandLogoAbsoluteUrl(),
      siteHomeUrl: EMAIL_SITE_ORIGIN,
      headerAccentColor: '#a67c7c',
      headerLogoWidth: 208,
      headerTagline:
        '<span class="email-kicker">Cancelled</span><span class="email-tagline-lead">This stay will not go ahead.</span>',
      bodyHtml,
      extraHeadCss: GUEST_LIFECYCLE_CANCELLED_EXTRA_CSS,
      footerHtml: guestEmailFooterHtml()
    });

    const text = `
Drift & Dwells — Booking cancelled

BOOKING CANCELLED

Hello ${booking.guestInfo.firstName},

Your booking for ${cabin.name} has been cancelled. If you were not expecting this, please contact us.

CANCELLED STAY:
- Cabin: ${cabin.name} • ${cabin.location}
- Check-in: ${formatSofiaDisplayDate(checkIn, 'en-GB')}
- Check-out: ${formatSofiaDisplayDate(checkOut, 'en-GB')}
- Total: €${booking.totalPrice}

If you have questions or would like to plan another visit: ${SUPPORT_CONTACT_EMAIL}

Warm regards,
The Drift & Dwells team

${guestEmailFooterText()}
    `;

    return {
      subject: `Booking cancelled — ${cabin.name} (${formatSofiaDisplayDate(checkIn, 'en-GB')})`,
      html,
      text
    };
  }

  generateCancellationStayCreditEmail(booking, cabin, { code, creditAmountCents, expiresAt, guestFirstName }) {
    const checkIn = new Date(booking.checkIn);
    const amountEuros = Number.isFinite(creditAmountCents)
      ? (creditAmountCents / 100).toFixed(2).replace(/\.00$/, '')
      : '-';
    const firstName = guestFirstName ? String(guestFirstName).trim() : 'there';
    const expiryLabel =
      expiresAt && !Number.isNaN(new Date(expiresAt).getTime())
        ? formatSofiaDisplayDate(new Date(expiresAt), 'en-GB')
        : null;
    const bookUrl = `${EMAIL_SITE_ORIGIN}/`;

    const detailRows = [
      { label: 'Stay', valueHtml: `${htmlEscape(cabin.name)} • ${htmlEscape(cabin.location || '')}` },
      { label: 'Cancelled check-in', valueHtml: htmlEscape(formatSofiaDisplayDate(checkIn, 'en-GB')) },
      { label: 'Stay credit amount', valueHtml: htmlEscape(`€${amountEuros}`) },
      { label: 'Your stay credit code', valueHtml: `<strong style="font-size:18px;letter-spacing:0.06em;">${htmlEscape(code)}</strong>` }
    ];
    if (expiryLabel) {
      detailRows.push({ label: 'Valid until', valueHtml: htmlEscape(expiryLabel) });
    }
    const detailsTable = buildDetailRowsTable(detailRows);

    const bodyHtml = `
            <div class="stay-credit-badge" role="status">Stay credit issued</div>

            <h2 class="email-heading">Hello ${htmlEscape(firstName)}</h2>
            <p class="lede">Following the cancellation of your stay at <strong>${htmlEscape(cabin.name)}</strong>, we have issued you a <strong>stay credit</strong> toward a future visit. This is account credit for a future booking, not a purchased gift card.</p>

            <div class="booking-details">
              <h3>Your stay credit</h3>
              ${detailsTable}
            </div>

            <p><strong>How to use it:</strong> When you book your next stay at <a href="${htmlEscape(bookUrl)}">driftdwells.com</a>, enter your stay credit code at checkout before you pay.</p>

            <p>If you have questions, reply to this email or contact ${htmlEscape(SUPPORT_CONTACT_EMAIL)}.</p>

            <p>We would be glad to host you another time.</p>

            <p>With warm regards,<br>The Drift &amp; Dwells team</p>
    `;

    const html = buildGuestTransactionalHtml({
      title: 'Your stay credit - Drift & Dwells',
      preheader: `Your €${amountEuros} stay credit code for a future Drift & Dwells booking`,
      logoUrl: resolveBrandLogoAbsoluteUrl(),
      siteHomeUrl: EMAIL_SITE_ORIGIN,
      headerAccentColor: BRAND_SAGE,
      headerLogoWidth: 208,
      headerTagline:
        '<span class="email-kicker">Stay credit</span><span class="email-tagline-lead">Credit toward your next off-grid retreat.</span>',
      bodyHtml,
      extraHeadCss: `
  .lede { color: #45443f; font-size: 16px; }
  @media only screen and (min-width: 600px) { .lede { font-size: 17px; } }
  .stay-credit-badge {
    background: #e8efe9;
    color: #2d4a38;
    padding: 8px 14px;
    border-radius: 8px;
    display: inline-block;
    font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
    font-weight: 600;
    margin: 2px 0 18px;
    font-size: 10px;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    border: 1px solid #c5d6c9;
  }
`,
      footerHtml: guestEmailFooterHtml()
    });

    const text = `
Drift & Dwells - Stay credit issued

STAY CREDIT ISSUED

Hello ${firstName},

Following the cancellation of your stay at ${cabin.name}, we have issued you a stay credit toward a future visit. This is account credit for a future booking, not a purchased gift card.

YOUR STAY CREDIT:
- Stay: ${cabin.name}${cabin.location ? ` • ${cabin.location}` : ''}
- Cancelled check-in: ${formatSofiaDisplayDate(checkIn, 'en-GB')}
- Stay credit amount: €${amountEuros}
- Your stay credit code: ${code}
${expiryLabel ? `- Valid until: ${expiryLabel}` : ''}

How to use it: When you book your next stay at ${bookUrl}, enter your stay credit code at checkout before you pay.

Questions? ${SUPPORT_CONTACT_EMAIL}

Warm regards,
The Drift & Dwells team

${guestEmailFooterText()}
    `;

    return {
      subject: `Your stay credit: €${amountEuros} toward a future stay`,
      html,
      text
    };
  }

  generateInternalNotificationEmail(booking, cabin) {
    const checkIn = new Date(booking.checkIn);
    const checkOut = new Date(booking.checkOut);
    const nights = Math.ceil((checkOut - checkIn) / (1000 * 3600 * 24));

    const internalDetailRows = [
      { label: 'Booking ID', valueHtml: htmlEscape(String(booking._id)) },
      { label: 'Cabin', valueHtml: `${htmlEscape(cabin.name)} • ${htmlEscape(cabin.location)}` },
      { label: 'Check-in', valueHtml: htmlEscape(formatSofiaDisplayDate(checkIn, 'en-GB')) },
      { label: 'Check-out', valueHtml: htmlEscape(formatSofiaDisplayDate(checkOut, 'en-GB')) },
      {
        label: 'Duration',
        valueHtml: htmlEscape(`${nights} night${nights !== 1 ? 's' : ''}`)
      },
      {
        label: 'Guest',
        valueHtml: `${htmlEscape(booking.guestInfo?.firstName)} ${htmlEscape(booking.guestInfo?.lastName)}`
      },
      { label: 'Email', valueHtml: htmlEscape(booking.guestInfo?.email) },
      { label: 'Phone', valueHtml: htmlEscape(booking.guestInfo?.phone || '—') },
      {
        label: 'Party',
        valueHtml: htmlEscape(
          `${booking.adults} adult${booking.adults !== 1 ? 's' : ''}${
            booking.children > 0
              ? `, ${booking.children} child${booking.children !== 1 ? 'ren' : ''}`
              : ''
          }`
        )
      },
      { label: 'Trip type', valueHtml: htmlEscape(booking.tripType || 'Custom Experience') }
    ];
    if (booking.transportMethod && booking.transportMethod !== 'Not selected') {
      internalDetailRows.push({ label: 'Transport', valueHtml: htmlEscape(booking.transportMethod) });
    }
    internalDetailRows.push({
      label: 'Total',
      valueHtml: `<span style="font-weight:700;font-size:17px;color:${BRAND_SAGE};">€${htmlEscape(String(booking.totalPrice))}</span>`
    });
    if (booking.specialRequests) {
      internalDetailRows.push({
        label: 'Special requests',
        valueHtml: htmlEscape(booking.specialRequests)
      });
    }
    const internalDetailsTable = buildDetailRowsTable(internalDetailRows);

    const bodyHtml = `
            <div class="new-badge">New booking</div>

            <h2 class="email-heading">New booking received</h2>
            <p>A guest booking has been submitted and may need your review.</p>

            <div class="booking-details">
              <h3>Reservation snapshot</h3>
              ${internalDetailsTable}
            </div>

            <p><strong>Status:</strong> ${htmlEscape(booking.status)}</p>

            <p>Please review and confirm this booking in the admin panel.</p>
    `;

    const html = buildInternalNotificationHtml({
      title: 'New booking — Drift & Dwells Admin',
      preheader: `New booking: ${htmlEscape(cabin.name)} — ${htmlEscape(booking.guestInfo?.email || '')}`,
      logoUrl: resolveBrandLogoAbsoluteUrl(),
      siteHomeUrl: EMAIL_SITE_ORIGIN,
      headerAccentColor: '#b0aea6',
      headerLogoWidth: 160,
      headerTagline:
        '<span class="email-kicker">Inbox</span><span class="email-tagline-lead">Review when you are ready.</span>',
      bodyHtml,
      extraHeadCss: INTERNAL_NOTIFICATION_EXTRA_CSS,
      footerHtml: internalEmailSocialFooterHtml()
    });

    const text = `
Drift & Dwells Admin — New booking

NEW BOOKING

A guest booking has been submitted and may need your review.

BOOKING DETAILS:
- Booking ID: ${booking._id}
- Cabin: ${cabin.name} • ${cabin.location}
- Check-in: ${formatSofiaDisplayDate(checkIn, 'en-GB')}
- Check-out: ${formatSofiaDisplayDate(checkOut, 'en-GB')}
- Duration: ${nights} night${nights !== 1 ? 's' : ''}
- Guest: ${booking.guestInfo.firstName} ${booking.guestInfo.lastName}
- Email: ${booking.guestInfo.email}
- Phone: ${booking.guestInfo.phone}
- Guests: ${booking.adults} adult${booking.adults !== 1 ? 's' : ''}${booking.children > 0 ? `, ${booking.children} child${booking.children !== 1 ? 'ren' : ''}` : ''}
- Trip Type: ${booking.tripType || 'Custom Experience'}
${booking.transportMethod && booking.transportMethod !== 'Not selected' ? `- Transport: ${booking.transportMethod}` : ''}
- Total: €${booking.totalPrice}
${booking.specialRequests ? `- Special Requests: ${booking.specialRequests}` : ''}

Status: ${booking.status}

Please review and confirm this booking in the admin panel.

Instagram: ${INSTAGRAM_URL}
Facebook: ${FACEBOOK_URL}
    `;

    return {
      subject: `New Booking - ${cabin.name} (${booking.guestInfo.firstName} ${booking.guestInfo.lastName})`,
      html,
      text
    };
  }
}

const emailServiceInstance = new EmailService();
emailServiceInstance.buildSmtpTransportConfig = buildSmtpTransportConfig;
emailServiceInstance.parseBooleanEnv = parseBooleanEnv;
emailServiceInstance.__setVerifyTransportReadyForTesting = function setVerifyTransportReadyForTesting(
  fn
) {
  this._verifyTransportReadyForTesting = typeof fn === 'function' ? fn : null;
};
emailServiceInstance.__resetEmailDedupeForTesting = __resetEmailDedupeForTesting;

module.exports = emailServiceInstance;

