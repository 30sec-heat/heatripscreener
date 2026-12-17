# Improve heat.rip (run as a loop)

You are improving heat.rip, a crypto perp chart and screener. Plain JS + canvas in `app/`,
Tailwind source in `app/css/input.css` (rebuild with `npm run build:css`), Node server in `src/server/`.
Goal: it feels like a native trading app on a phone and is smooth on desktop.

## Known problems, in priority order
1. **Phone layout is cut off.** `body` is `h-screen overflow-hidden`, but the toolbar, the chart (min 58vh)
   and the market list (max 58vh) add up to more than one screen, so the bottom is unreachable.
   Use `100dvh` and safe areas. Compact header, chart fills the screen, market list as its own
   full-height scrolling view, opened from Chart / Markets tabs or by tapping the pair.
2. **A global `scroll` listener in `main.js` calls `window.scrollTo(0, 0)`** on every scroll, including
   inside the market list. Remove it, and the document-wide `wheel` blocker; use `overscroll-behavior`.
3. **The chart has no touch support** (mouse events only). Add: drag to pan with momentum, pinch to zoom
   around the fingers, long-press for crosshair, double-tap to reset, drag the price axis to scale,
   larger hit areas for panel dividers, finger drawing in Draw mode, tap to open news/Mirrorly tips.
4. **The market list is rebuilt with `innerHTML` every 2 s**, which can swallow taps. Update rows in place
   and do not reorder while the user is touching or scrolling the list.
5. **Panning and zooming are choppy.** They clear the open-interest cache on every step, and net
   longs/shorts are recomputed on every draw. Cache both. Pan by sub-bar amounts, zoom proportionally
   to the wheel delta, support horizontal trackpad panning, allow panning from the indicator panels.
6. **1000 candles on a 390 px screen is unreadable.** Choose the default bar count from chart width.
7. **Slow load.** `heat-logo.png` is 1.46 MB; responses are not compressed. Resize the logo, gzip
   text and JSON, set sensible cache headers.
8. **Race:** switching symbol quickly can let the older response overwrite the newer chart.
9. Polish: 7-9 px canvas text, duplicate "Indicators" label, menu does not close on outside tap,
   copy result only shown in a tooltip, no price or 24h change in the header, inputs under 16 px
   (iOS zooms in on focus).

## Rules
- Do not change indicator maths, API response shapes, the login gate, or saved-settings compatibility.
- No new framework or runtime dependency. Keep the current dark/light look.
- Do not commit, push or deploy. Leave changes in the working tree for review.

## Loop
1. Take the highest-priority problem that is not yet fixed and fix it.
2. Run the site locally and test it in a real browser at 390x664, 320x568, 844x340 (touch),
   820x1100 (touch) and 1440x900 (mouse). Look at the screenshots; do not rely on the code alone.
3. Check: nothing is cut off or overflows sideways; the market list scrolls to its last row; tapping a
   row loads that symbol; pan, pinch, long-press and double-tap work; desktop mouse controls still
   work; no console errors.
4. Fix any regression before moving on. Add newly found problems to the list.
5. Stop when every item is fixed and a full pass at all five sizes finds nothing new.
   Report what changed, what was tested, and anything left unverified.
