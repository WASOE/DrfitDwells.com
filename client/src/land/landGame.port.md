# landGame.js: every change to the prototype script

Generated with the port. Prototype `docs/land-game/land-game-prototype.html`, script lines 88-347.
All other lines are byte-identical. Lines 348-350 are removed: `start()` (replaced by the mount call), `window.claude` and `window.__g`.

| Prototype line | Was | Now | Why |
|---|---|---|---|
| 88 | `const $=i=>document.getElementById(i)` | `const $=i=>root.querySelector('#'+i)` | look up elements inside root, not document |
| 221 | `if(!window.THREE)return;` | `if(!THREE)return;` | three.js is passed in, not a global |
| 272 | `function frame(){requestAnimationFrame(frame);` | `function frame(){if(unmounted)return;raf=requestAnimationFrame(frame);` | keep the frame id so unmount can cancel the loop |
| 295 | `if(top)scrollTo(0,0)}` | `if(top)toTop()}` | scroll inside the box, not the window |
| 302 | `document.querySelectorAll('[data-sea]')` | `root.querySelectorAll('[data-sea]')` | look up inside root |
| 302 | `document.querySelector('.sea')` | `root.querySelector('.sea')` | look up inside root |
| 306 | `document.querySelector('.sea')` | `root.querySelector('.sea')` | look up inside root |
| 306 | `document.querySelectorAll('[data-sea]')` | `root.querySelectorAll('[data-sea]')` | look up inside root |
| 322 | `const go=v=>{S.v=v;` | `const go=v=>{if(v!==S.v){if(v==='idea'&&S.v==='intro')emit('land_game_started');if(v==='own')emit('land_own_started');if(v==='year')emit('land_year_finished',{bought:S.buy!=null})}S.v=v;` | onEvent: game started, own land started, year finished |
| 323 | `document.addEventListener('click',e=>{const b=` | `root.addEventListener('click',e=>{if(e.target.closest('a[href*="tidycal.com"]'))emit('land_contact_clicked',{action:'call'});const b=` | listener on root; onEvent for the booking link |
| 327 | `if(innerWidth>900)scrollTo(0,0)}` | `if(innerWidth>900)toTop()}` | scroll inside the box, not the window |
| 330 | `document.querySelector(`[data-chk=` | `root.querySelector(`[data-chk=` | look up inside root |
| 334 | `document.querySelector(`[data-ans=` | `root.querySelector(`[data-ans=` | look up inside root |
| 335 | `else if(d.act==='buy'){` | `else if(d.act==='buy'){emit('land_plot_bought',{plot:PL[S.p].n});` | onEvent: plot bought (imaginary plot name only) |
| 339 | `else if(d.act==='mail')location.href=` | `else if(d.act==='mail'){emit('land_contact_clicked',{action:'email'});location.href=` | onEvent: email contact |
| 339 | `encodeURIComponent(summary());` | `encodeURIComponent(summary())}` | closes the block opened above |
| 340 | `b.textContent='Could not copy')});` | `b.textContent='Could not copy')},{signal});` | listener removed on unmount |
| 341 | `document.addEventListener('input',` | `root.addEventListener('input',` | listener on root |
| 341 | `stage(S.v==='intro'?1:S.p,true)}});` | `stage(S.v==='intro'?1:S.p,true)}},{signal});` | listener removed on unmount |
| 342 | `cv.setPointerCapture(e.pointerId)});` | `cv.setPointerCapture(e.pointerId)},{signal});` | listener removed on unmount |
| 343 | `T.dirty=true});` | `T.dirty=true},{signal});` | listener removed on unmount |
| 344 | `()=>dr=null);` | `()=>dr=null,{signal});` | listener removed on unmount |
| 345 | `if(innerWidth>900)scrollTo(0,0)}return}` | `if(innerWidth>900)toTop()}return}` | scroll inside the box, not the window |
| 346 | `T.i=-1;render()});` | `T.i=-1;render()},{signal});` | listener removed on unmount |
| 347 | `new ResizeObserver(()=>{if(T)T.dirty=true}).observe($('stage'));` | `const ro=new ResizeObserver(()=>{if(T)T.dirty=true});ro.observe($('stage'));` | keep the observer so unmount can disconnect it |

## Styles (landGame.css)

Every prototype selector is prefixed with `.land-game`. Declarations are unchanged except:

- `:root` colours and `body` font and colours apply to `.land-game`; `*`, `[hidden]`, `:focus-visible` and the reduced-motion rule are scoped the same way.
- `html{scroll-padding-top:70px}` removed: it would change scrolling on the whole site.
- `body` padding-bottom:84px removed: the black bar is now a row in the box.
- `@keyframes in` renamed `land-game-in` (keyframe names are global).
- The logo and the Google Fonts link are gone; Playfair Display 500 is loaded from the site's own @fontsource package.
- Site fit (end of the file): box height `calc(100svh - var(--header-offset))`; the step row is no longer sticky; `#stage` fills the box instead of `calc(100vh - 65px - 74px)` and its desktop `min-height:440px` is dropped so the bar never leaves a short box; `#pan` scrolls inside the box on desktop, `#app` scrolls under 900px; `#bar` is the bottom row, not `position:fixed`; `.side` sticks at 24px instead of 90px; ordered lists get their numbers back after Tailwind's reset.
- Two layout fixes, no text changes:
  - The header's wrap breakpoint moved from the prototype's own 760px to 900px (the same breakpoint the rest of the site fit already uses), and `#own` gets `margin-left:auto` there. Without it, `#own` lands at the *start* of its row when it wraps onto its own line: `justify-content:space-between` only spaces items that share a line with something else, and once `#steps` claims its own full-width line, `#own` is alone on the other line.
  - The intro screen only (found structurally — its bar's only button is `data-go="idea"`, which no other screen's bar has): the paragraph between the lead and the note, the lead's own margin, the note's padding/margin, and the button row's margin-top are tightened with `:has()`, so "Start looking" and "I already have land" are visible without scrolling at common desktop sizes under the site header, with at least 12px of clear space above the black bar. Verified at 1366×768 with a real build (15.8px). Vertical margins between block siblings collapse to the larger of the two, not their sum — the note's own `margin-bottom` was set to 0 so the row's `margin-top` (not the larger of the pair) decides the final gap.

## Markup

The prototype's header, `#app` and `#bar` markup is inserted into `root` unchanged, except that the logo image is removed. "Check my own land" stays in the step row.
