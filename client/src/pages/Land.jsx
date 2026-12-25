import { useCallback, useEffect, useRef, useState } from 'react';
import Seo from '../components/Seo';
import '../land/landGame.css';
import { trackLandEvent } from '../land/landAnalytics';

/**
 * /land: "Would you buy this land?" — the approved game (client/src/land/).
 *
 * This page renders the intro screen as real HTML (same markup the game
 * itself would render for that screen, so nothing jumps when it takes over),
 * with a still poster in place of the live model. three.js and the game
 * module load on the first action, never on render or scroll-into-view.
 *
 * `root` (the mount target for mountLandGame) is never given React children:
 * once the game is live it owns that node's contents via direct DOM
 * mutation, which only stays safe if React never reconciles children there.
 */

const POSTER_WEBP = '/media/land/land-poster-1600w.webp';
const POSTER_JPG = '/media/land/land-poster.jpg';

const STEP_LABELS = [
  ['idea', 'Your idea'],
  ['area', 'The region'],
  ['plots', 'Six plots'],
  ['look', 'Look closer'],
  ['build', 'Build'],
  ['year', 'First year']
];

const Land = () => {
  const rootRef = useRef(null);
  const loadedRef = useRef(false);
  const unmountRef = useRef(null);
  const lastStartAtRef = useRef('idea');
  const [phase, setPhase] = useState('static'); // 'static' | 'mounted' | 'error'

  useEffect(() => () => {
    unmountRef.current?.();
  }, []);

  const startGame = useCallback(async (startAt) => {
    if (loadedRef.current) return;
    loadedRef.current = true;
    lastStartAtRef.current = startAt;

    let THREE = null;
    try {
      THREE = await import('three');
    } catch {
      // The prototype already runs without a model when THREE is unavailable.
      THREE = null;
    }

    let mod;
    try {
      mod = await import('../land/landGame.js');
    } catch {
      loadedRef.current = false;
      setPhase('error');
      return;
    }

    if (!rootRef.current) return;
    unmountRef.current = mod.mountLandGame(rootRef.current, { THREE, startAt, onEvent: trackLandEvent });
    setPhase('mounted');
  }, []);

  const handleIntroClick = useCallback((event) => {
    if (loadedRef.current) return;
    const target = event.target.closest('[data-go]');
    if (!target) return;
    const go = target.dataset.go;
    if (go === 'idea' || go === 'own') {
      void startGame(go);
    }
  }, [startGame]);

  const handlePosterActivate = useCallback(() => {
    if (loadedRef.current) return;
    void startGame('intro');
  }, [startGame]);

  const handlePosterKeyDown = useCallback((event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      handlePosterActivate();
    }
  }, [handlePosterActivate]);

  return (
    <>
      <Seo
        title="Would you buy this land? – A game about land | Drift & Dwells"
        description="Six imaginary plots, twelve things that matter, and a model you can turn with your hands. Play the land-buying game from Drift & Dwells, then check your own plot."
        canonicalPath="/land"
        noindex
      />
      {phase !== 'mounted' && (
        <div className="land-game" onClick={handleIntroClick}>
          <header>
            <nav id="steps" aria-label="Steps">
              {STEP_LABELS.map(([id, label], index) => (
                <button key={id} type="button" data-go={id} disabled={index > 0}>
                  {label}
                </button>
              ))}
            </nav>
            <button type="button" id="own" data-go="own">Check my own land</button>
          </header>
          <div id="app">
            <section id="stage" aria-label="Model of the land">
              <div
                role="button"
                tabIndex={0}
                aria-label="Turn the land. Start the interactive model."
                onClick={handlePosterActivate}
                onKeyDown={handlePosterKeyDown}
                style={{ display: 'block', width: '100%', height: '100%', cursor: 'pointer' }}
              >
                <picture>
                  <source srcSet={POSTER_WEBP} type="image/webp" />
                  <img
                    src={POSTER_JPG}
                    alt="A 3D model of an imaginary region: forested hills, a river, a lake and a road, used by the game."
                    style={{ display: 'block', width: '100%', height: '100%', objectFit: 'cover' }}
                  />
                </picture>
              </div>
            </section>
            <section id="pan">
              <p className="lab">A game about land</p>
              <h1>Would you buy this land?</h1>
              <p className="lead">Six plots are for sale. You have 100 to spend and 14 days to look around.</p>
              <p>Read the listings, investigate what they leave out, and choose one. Then you build on it and see how your first year goes.</p>
              <p className="note">
                <b>How it started for us.</b> José saw a piece of land in Bulgaria and bought it almost on the
                spot. No plan. Winter came while he was still building, nights went to minus 25, and the nearest
                signal was twenty minutes up the hill.
              </p>
              {phase === 'error' ? (
                <div className="row" style={{ marginTop: '26px' }}>
                  <p style={{ margin: 0, flexBasis: '100%' }}>The game could not load. Please check your connection.</p>
                  <button type="button" className="pill o" onClick={() => startGame(lastStartAtRef.current)}>
                    Try again
                  </button>
                </div>
              ) : (
                <div className="row" style={{ marginTop: '26px' }}>
                  <button type="button" className="pill" data-go="idea">Start looking</button>
                  <button type="button" className="pill o" data-go="own">I already have land</button>
                </div>
              )}
            </section>
          </div>
          <div id="bar">
            <dl>
              <div><dt>Budget</dt><dd>100</dd></div>
              <div><dt>Time</dt><dd>14 days</dd></div>
              <div className="x"><dt>For sale</dt><dd>6 plots</dd></div>
            </dl>
            <button type="button" className="pill" data-go="idea">Start</button>
          </div>
        </div>
      )}
      <div ref={rootRef} style={phase === 'mounted' ? undefined : { display: 'none' }} />
    </>
  );
};

export default Land;
