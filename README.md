# X.com Scroll Fix (Firefox Extension)

A Firefox extension that fixes severe scroll jank on x.com's timeline by eliminating forced synchronous layouts caused by x.com's JavaScript.

## The Problem

Scrolling x.com's timeline stutters badly in Firefox. The page achieves only **18.8 fps** (vs. the 60 fps target). **49% of frame intervals exceed 16ms**, and **23% exceed 100ms**. The worst single frame gap is **613ms**.

## Root Cause Analysis

Two Firefox Profiler captures (9.2s and 26.7s, Firefox 148, macOS, Apple M4 Max) identified the root cause: **layout thrashing** — x.com reads layout properties immediately after mutating the DOM inside React commit phases, forcing the browser to perform expensive synchronous style recalculations and reflows that block the main thread.

### CPU Budget Breakdown (26.7s capture, 7,143ms total CPU)

| Category | CPU (ms) | % of CPU |
|----------|----------|----------|
| React event dispatch / rendering | 1,932 | 27.1% |
| **scrollWidth forced layouts** | **1,176** | **15.2%** |
| GC / Cycle Collection | 929 | 13.0% |
| Paint / DisplayList / WebRender | 760 | 10.6% |
| x.com internal state pipeline | 294 | 4.1% |
| Virtual list getBoundingClientRect | 106 | 1.5% |
| Layout flush (non-scrollWidth) | 88 | 1.2% |
| scrollY / pageYOffset forced reads | 105 | 1.5% |

### 1. `_getTextOverflow` reads `Element.scrollWidth` (1,176ms — #1 jank source)

The primary offender. The call chain:

```
React commitRoot
  -> commitLayoutEffects
    -> componentDidMount
      -> _getTextOverflow()            <- x.com's code
        -> Element.scrollWidth          <- FORCES FULL LAYOUT
          -> Style recalculation over 3,000-6,500 elements
          -> Reflow
```

After React commits new tweet card DOM during scroll-driven virtual list updates, `componentDidMount` calls `_getTextOverflow()`, which reads `Element.scrollWidth` to check if text needs truncation. Since React just mutated the DOM, styles are dirty, and reading `scrollWidth` forces a **synchronous full-page style recalculation and reflow**.

- **127 forced layout flushes** from `scrollWidth`, totaling **1,176ms**
- Each flush costs **9-37ms** (average 9.3ms, worst 37.3ms)
- Style recalculation is expensive because x.com uses CSS custom properties extensively and has **334 concurrent CSS transitions**
- Up to **9 forced layouts in a single frame** during heavy scroll

### 2. Virtual list layout measurements (141ms)

The virtual list library (`828405`) reads layout properties for scroll anchoring:
- `getBoundingClientRect` in `getAnchors` / `_preservePosition`: **110 forced reflows**
- `window.scrollY` reads in scroll placement tracking: **39 forced reflows** (87ms)
- `window.pageYOffset` reads: **106 occurrences** (18ms)

### 3. GC/CC pressure (2,066ms wall time, 929ms CPU)

Heavy allocation from React virtual DOM operations and virtual list recycling:

| GC Type | Count | Total Duration | Worst Pause |
|---------|-------|----------------|-------------|
| GCMajor | 5 | 1,255ms wall | 376ms wall |
| GCSlice | 128 | 273ms | 8.2ms |
| GCMinor | 145 | 158ms | 11.7ms |
| CCSlice | 21 | 112ms | 46.2ms |

The content process grew **87MB** (450MB -> 581MB) during one 9.2s capture. 4 of 5 GCMajor events triggered by `CC_FINISHED`, 1 by `TOO_MUCH_MALLOC`.

### Compounding Factors

- **334 concurrent CSS transitions** making each forced style recalc more expensive
- **16 LongTasks** totaling 1,207ms — every one contains `DoFlushPendingNotifications` + `Styles`
- **3,031 JIT bailouts** — compiled JS code repeatedly invalidated
- Deep React reconciliation (5-6 levels of `commitLayoutEffectOnFiber` recursion per scroll frame)
- Maximum measured event delay: **131ms**

### Worst Jank Period: 613ms Frame Gap

The worst frame gap contained a GCMajor (113.7ms) + CCSlice (46.2ms) combined with multiple forced layout flushes from `_getTextOverflow`.

## What This Extension Does

### Architecture

Firefox content scripts run in an **isolated sandbox** and cannot modify page-level prototypes like `Element.prototype.scrollWidth`. v1 of this extension made this mistake — the overrides only affected the extension's own sandbox, not x.com's JavaScript.

v2 fixes this by using `web_accessible_resources` to inject `inject.js` directly into the **page's JavaScript context** via a `<script>` tag, where it can actually intercept x.com's prototype calls.

```
manifest.json          — declares content script + web_accessible_resources
content.js             — content script that injects inject.js into page context
inject.js              — runs in PAGE context, patches Element.prototype
content.css            — CSS fixes (work fine from content script)
```

### CSS Fixes (`content.css`)

1. **CSS-based text truncation** on `[data-testid="tweetText"]` using `text-overflow: ellipsis` and `-webkit-line-clamp`, making the JavaScript `scrollWidth` measurement unnecessary
2. **CSS containment** (`contain: layout style paint`) on `[data-testid="cellInnerDiv"]` and `article` elements to isolate style/layout scope and reduce the cost of concurrent CSS transitions

### JavaScript Fixes (`inject.js`)

Uses a `MutationObserver` to detect DOM mutations and mark layout as "dirty." During dirty-layout windows (between DOM mutation and next `requestAnimationFrame`), cached values are returned instead of forcing synchronous reflows.

1. **`scrollWidth` caching** (targets 1,176ms of forced layouts): Returns cached per-element value during dirty-layout windows
2. **`scrollHeight` caching**: Same pattern for scrollHeight reads
3. **`getBoundingClientRect` caching** (targets 141ms): Returns cached DOMRect during dirty-layout windows
4. **`scrollY`/`pageYOffset` caching** (targets 105ms): Caches window scroll position per-frame during dirty windows

## Installation

1. Open Firefox and navigate to `about:debugging#/runtime/this-firefox`
2. Click **"Load Temporary Add-on..."**
3. Select the `manifest.json` file from this directory
4. Navigate to x.com and **reload the page** (the script must inject before x.com's JS runs)

You should see `[x-scroll-fix] v2 loaded in PAGE context` in the browser console (F12) confirming the extension is active and running in the correct context.

## Verifying the Fix

1. Open the Firefox Profiler at `about:profiling`
2. Start profiling, scroll the timeline for 10+ seconds, stop
3. In the profiler, look at Thread 4 (the tab content process) markers:
   - **Without extension**: Many `Styles` markers at 9-37ms each inside `DoFlushPendingNotifications`, triggered by `scrollWidth`
   - **With extension**: Forced layout flushes should be dramatically reduced
4. Check the console for the `[x-scroll-fix] v2 loaded in PAGE context` message to confirm it's active

## Troubleshooting

- **No console message**: The extension didn't load. Check `about:debugging` and ensure it's listed.
- **Console message appears but no improvement**: Check the profiler to see if `scrollWidth` forced layouts are still present. The MutationObserver heuristic may need tuning.
- **Page behaves oddly**: The cached layout values may cause some visual glitches with text truncation detection. This is expected — the CSS `text-overflow: ellipsis` handles the visual truncation instead.
