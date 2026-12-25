import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { trackLandEvent } from './landAnalytics';
import * as consent from '../tracking/consent';

describe('trackLandEvent', () => {
  beforeEach(() => {
    window.dataLayer = [];
    window.gtag = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete window.dataLayer;
    delete window.gtag;
  });

  it('does nothing without analytics consent', () => {
    vi.spyOn(consent, 'readConsentChoice').mockReturnValue({ analytics: false, ads: false });
    trackLandEvent('land_game_started');
    expect(window.dataLayer).toEqual([]);
    expect(window.gtag).not.toHaveBeenCalled();
  });

  it('does nothing when no consent choice has been made', () => {
    vi.spyOn(consent, 'readConsentChoice').mockReturnValue(null);
    trackLandEvent('land_game_started');
    expect(window.dataLayer).toEqual([]);
  });

  it('pushes to dataLayer and gtag once consent is given', () => {
    vi.spyOn(consent, 'readConsentChoice').mockReturnValue({ analytics: true, ads: false });
    trackLandEvent('land_plot_bought', { plot: 'The Stone House' });
    expect(window.dataLayer).toEqual([{ event: 'land_plot_bought', plot: 'The Stone House' }]);
    expect(window.gtag).toHaveBeenCalledWith('event', 'land_plot_bought', { plot: 'The Stone House' });
  });

  it('only accepts the five approved event names', () => {
    vi.spyOn(consent, 'readConsentChoice').mockReturnValue({ analytics: true, ads: false });
    trackLandEvent('land_something_else', { place: 'Secret Village' });
    expect(window.dataLayer).toEqual([]);
    expect(window.gtag).not.toHaveBeenCalled();
  });

  it('never throws, even if dataLayer/gtag are broken', () => {
    vi.spyOn(consent, 'readConsentChoice').mockReturnValue({ analytics: true, ads: false });
    window.gtag = () => { throw new Error('blocked'); };
    expect(() => trackLandEvent('land_game_started')).not.toThrow();
  });
});
