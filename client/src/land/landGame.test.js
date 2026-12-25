import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mountLandGame } from './landGame.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PROTOTYPE = fs.readFileSync(path.resolve(here, '../../../docs/land-game/land-game-prototype.html'), 'utf8');

class NoopResizeObserver { observe() {} disconnect() {} }

beforeAll(() => {
  globalThis.ResizeObserver ??= NoopResizeObserver;
});

/** The approved prototype, run as-is (no three.js, so without the 3D model). */
function prototypeGame() {
  const dom = new JSDOM(PROTOTYPE, {
    runScripts: 'dangerously',
    beforeParse(window) {
      window.ResizeObserver = NoopResizeObserver;
      window.requestAnimationFrame = () => 0;
      window.scrollTo = () => {};
    }
  });
  return { doc: dom.window.document, close: () => dom.window.close() };
}

/** The ported module, mounted into a div. */
function moduleGame(options = {}) {
  const root = document.createElement('div');
  document.body.append(root);
  const unmount = mountLandGame(root, { THREE: null, ...options });
  return { doc: root, root, unmount };
}

const snapshot = (scope) => ['#steps', '#pan', '#bar'].map((s) => scope.querySelector(s).innerHTML);

function act(scope, step) {
  if (step.input) {
    const el = scope.querySelector(step.input);
    el.value = step.value;
    el.dispatchEvent(new el.ownerDocument.defaultView.Event('input', { bubbles: true }));
    return;
  }
  const el = scope.querySelector(step);
  if (!el) throw new Error(`No element for ${step}`);
  el.click();
}

/** Drive both games through the same steps; every screen must be identical. */
function expectSamePlay(steps) {
  const proto = prototypeGame();
  const mod = moduleGame();
  try {
    expect(snapshot(mod.doc)).toEqual(snapshot(proto.doc));
    for (const step of steps) {
      act(proto.doc, step);
      act(mod.doc, step);
      expect(snapshot(mod.doc), JSON.stringify(step)).toEqual(snapshot(proto.doc));
    }
  } finally {
    mod.unmount();
    mod.root.remove();
    proto.close();
  }
}

const plan = (idea, when, run) => [
  '#bar [data-go="idea"]',
  `[data-set="idea"][data-val="${idea}"]`,
  `[data-set="when"][data-val="${when}"]`,
  `[data-set="run"][data-val="${run}"]`,
  '#bar [data-go="area"]',
  '#bar [data-go="plots"]'
];
const CHECKS = ['papers', 'permit', 'access', 'ground', 'power', 'signal', 'water', 'night', 'guests', 'sun', 'road', 'people'];

describe('landGame port matches the approved prototype', () => {
  afterEach(() => { document.body.innerHTML = ''; });

  // Every idea x season x running combination: buy the Stone House (the one
  // plot that can be built on without the 3D model) and live the first year.
  // year() also scores all six plots for "where we would have gone".
  const ideas = ['cabin', 'frames', 'retreat', 'home'];
  const whens = ['year', 'warm'];
  const runs = ['near', 'local', 'far'];
  for (const idea of ideas) for (const when of whens) for (const run of runs) {
    it(`first year: ${idea} / ${when} / ${run}`, () => {
      const checks = CHECKS.filter((_, i) => (i + ideas.indexOf(idea) + runs.indexOf(run)) % 3 === 0);
      expectSamePlay([
        ...plan(idea, when, run),
        '[data-plot="3"]',
        ...checks.map((c) => `[data-chk="${c}"]`),
        '[data-act="buy"]',
        '[data-type="stone"]',
        '#bar [data-go="year"]',
        '[data-act="retry"]',
        '[data-plot="1"]',
        '[data-chk="water"]',
        '#pan [data-go="plots"]',
        '[data-act="walk"]',
        '[data-act="again"]'
      ]);
    });
  }

  it('every check on every plot, running out of days, and buying none', () => {
    expectSamePlay([
      ...plan('frames', 'warm', 'far'),
      ...[0, 1, 2, 4, 5].flatMap((p) => [`[data-plot="${p}"]`, ...CHECKS.slice(0, 3).map((c) => `[data-chk="${c}"]`), '#pan [data-go="plots"]']),
      '[data-plot="5"]',
      ...CHECKS.map((c) => `[data-chk="${c}"]`),
      '#pan [data-go="plots"]',
      '[data-act="walk"]'
    ]);
  });

  it('build choices and costs on a bought plot', () => {
    expectSamePlay([
      ...plan('retreat', 'year', 'local'),
      '[data-plot="4"]',
      '[data-chk="permit"]',
      '[data-act="buy"]',
      ...['lux', 'frame', 'lodge', 'tent'].map((t) => `[data-type="${t}"]`)
    ]);
  });

  it('own land: twelve questions, verdicts, order of the list and the place field', () => {
    expectSamePlay([
      '#own',
      { input: '#where', value: 'Somewhere <test>' },
      '[data-ans="papers"][data-val="n"]',
      '[data-ans="water"][data-val="x"]',
      '[data-ans="sun"][data-val="y"]',
      ...CHECKS.map((c, i) => `[data-ans="${c}"][data-val="${['y', 'n', 'x'][i % 3]}"]`),
      ...CHECKS.map((c) => `[data-ans="${c}"][data-val="y"]`)
    ]);
  });
});

describe('mountLandGame', () => {
  afterEach(() => { document.body.innerHTML = ''; });

  it('opens on the screen asked for and reports it', () => {
    const onEvent = vi.fn();
    const idea = moduleGame({ startAt: 'idea', onEvent });
    expect(idea.root.querySelector('#pan h2').textContent).toBe('First, what is it for?');
    expect(onEvent).toHaveBeenCalledWith('land_game_started', {});
    idea.unmount();

    const own = moduleGame({ startAt: 'own', onEvent });
    expect(own.root.querySelector('#pan h1').textContent).toBe('Do you know enough to buy it?');
    expect(onEvent).toHaveBeenCalledWith('land_own_started', {});
    own.unmount();

    const intro = moduleGame({ startAt: 'nonsense' });
    expect(intro.root.querySelector('#pan h1').textContent).toBe('Would you buy this land?');
    intro.unmount();
  });

  it('never shows the intro again after Start', () => {
    const game = moduleGame({ startAt: 'idea' });
    const stepTargets = [...game.root.querySelectorAll('#steps button')].map((b) => b.dataset.go);
    expect(stepTargets).not.toContain('intro');
    game.unmount();
  });

  it('continues without the model when three.js is missing', () => {
    const game = moduleGame();
    expect(game.root.querySelector('#say').textContent).toBe('The 3D model could not start in this browser. The rest of the game works without it.');
    game.unmount();
  });

  it('reports events without the place name or answers', () => {
    const onEvent = vi.fn();
    const game = moduleGame({ startAt: 'idea', onEvent });
    for (const step of [...plan('cabin', 'year', 'near').slice(1), '[data-plot="3"]', '[data-act="buy"]', '[data-type="stone"]', '#bar [data-go="year"]', '[data-act="retry"]', '#own']) act(game.root, step);
    act(game.root, { input: '#where', value: 'Secret Village' });
    act(game.root, '[data-ans="papers"][data-val="n"]');
    game.unmount();

    const result = moduleGame({ startAt: 'idea', onEvent });
    for (const step of [...plan('cabin', 'year', 'near').slice(1), '[data-plot="3"]', '[data-act="buy"]', '[data-type="stone"]', '#bar [data-go="year"]']) act(result.root, step);
    const link = result.root.querySelector('a[href*="tidycal.com"]');
    link.addEventListener('click', (e) => e.preventDefault());
    link.click();
    result.unmount();

    const names = onEvent.mock.calls.map(([name]) => name);
    expect(names).toEqual(expect.arrayContaining(['land_game_started', 'land_plot_bought', 'land_year_finished', 'land_own_started', 'land_contact_clicked']));
    expect(onEvent).toHaveBeenCalledWith('land_plot_bought', { plot: 'The Stone House' });
    expect(onEvent).toHaveBeenCalledWith('land_year_finished', { bought: true });
    expect(onEvent).toHaveBeenCalledWith('land_contact_clicked', { action: 'call' });
    expect(JSON.stringify(onEvent.mock.calls)).not.toMatch(/Secret Village|papers/);
  });

  it('a failing onEvent never breaks the game', () => {
    const game = moduleGame({ startAt: 'idea', onEvent: () => { throw new Error('tracker down'); } });
    act(game.root, '[data-set="idea"][data-val="cabin"]');
    expect(game.root.querySelector('[data-val="cabin"]').getAttribute('aria-pressed')).toBe('true');
    game.unmount();
  });

  it('unmount empties root, removes its listeners and stops the loop', () => {
    const cancel = vi.spyOn(window, 'cancelAnimationFrame');
    const game = moduleGame();
    game.unmount();
    expect(game.root.innerHTML).toBe('');
    expect(game.root.classList.contains('land-game')).toBe(false);
    expect(cancel).toHaveBeenCalled();
    game.root.innerHTML = '<section id="pan">untouched</section><button data-go="own"></button>';
    game.root.querySelector('button').click();
    expect(game.root.querySelector('#pan').textContent).toBe('untouched');
    expect(() => game.unmount()).not.toThrow();
  });

  it('touches nothing outside root', () => {
    const outside = document.createElement('button');
    outside.dataset.go = 'own';
    document.body.append(outside);
    const game = moduleGame({ startAt: 'idea' });
    outside.click();
    expect(game.root.querySelector('#pan h2').textContent).toBe('First, what is it for?');
    game.unmount();
  });
});
