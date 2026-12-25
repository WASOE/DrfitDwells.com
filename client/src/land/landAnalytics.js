import { readConsentChoice } from '../tracking/consent';

/**
 * The only event names landGame.js emits (see landGame.port.md). Checked
 * here too, so a future edit to the game can't widen what reaches analytics
 * without a matching change in this file.
 */
const ALLOWED_EVENTS = new Set([
  'land_game_started',
  'land_plot_bought',
  'land_year_finished',
  'land_own_started',
  'land_contact_clicked'
]);

/**
 * Consent-gated dataLayer/gtag push for /land events, following the pattern
 * in hooks/useTrack404Hit.js. Never the visitor's own place name or answers:
 * every payload here is one of the game's fixed, fictional values (a plot's
 * in-game name, or which contact action was used), not what the own-land
 * check's /text field or questions.
 */
export function trackLandEvent(name, data = {}) {
  if (!ALLOWED_EVENTS.has(name)) return;
  try {
    const consent = readConsentChoice();
    if (!consent?.analytics) return;
    if (Array.isArray(window.dataLayer)) {
      window.dataLayer.push({ event: name, ...data });
    }
    if (typeof window.gtag === 'function') {
      window.gtag('event', name, data);
    }
  } catch {
    /* tracking never breaks the game */
  }
}
