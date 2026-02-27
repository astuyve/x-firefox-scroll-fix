# X.com Scroll Fix (Firefox Extension)

A Firefox extension that fixes the severe scroll jank on x.com's timeline by eliminating forced synchronous layouts caused by x.com's JavaScript.

## The Problem

Scrolling x.com's timeline stutters badly in Firefox. A Firefox Profiler capture revealed the root cause: **layout thrashing** — x.com's code reads layout properties immediately after mutating the DOM inside React commit phases, forcing the browser to perform expensive synchronous style recalculations and reflows that block the main thread for 50-100ms at a time (well over the 16ms frame budget).

## Root Cause Analysis

Analysis of a 9.2-second Firefox Profiler capture (Firefox 148, macOS, Apple M4 Max) identified three sources of forced synchronous layouts totaling **378ms of main thread blocking**:

### 1. `_getTextOverflow` reads `Element.scrollWidth` (248ms — 43% of all jank)

This is the primary offender. The call chain:

```
React commitRoot
  -> commitLayoutEffects
    -> componentDidMount
      -> _getTextOverflow()            <- x.com's code
        -> Element.scrollWidth          <- FORCES FULL LAYOUT
          -> Style recalculation (18-21ms each)
          -> Reflow
```

After React commits new tweet card DOM during scroll-driven virtual list updates, `componentDidMount` calls `_getTextOverflow()`, which reads `Element.scrollWidth` to check if text needs truncation with an ellipsis. Since React just mutated the DOM, styles are dirty, and reading `scrollWidth` forces a **synchronous full-page style recalculation and reflow** before it can return a value.

- **20 forced layout flushes** from `scrollWidth`, totaling **248ms**
- Each flush costs **12-24ms** (average 12.4ms)
- Style recalculation is especially expensive because x.com uses CSS custom properties extensively and has **105 concurrent CSS transitions** running

### 2. Scroll position management reads `getBoundingClientRect` (52ms)

`getAnchors` and `_preservePosition` read `Element.getBoundingClientRect()` to maintain scroll position anchoring during virtual list updates, causing **41 forced layout flushes** totaling **52ms**.

### 3. `_getScrollPlacement` reads `window.scrollY` / `pageYOffset` (31ms)

Scroll placement tracking reads `window.scrollY` and `window.pageYOffset`, causing **73 forced layout flushes** totaling **31ms**.

### Compounding Factors

- **1,585 `SetNeedStyleFlush` markers** (208/sec) — DOM is mutated so frequently that styles are almost always dirty
- **2,027 style recalculation events** totaling **320ms** — expensive due to heavy CSS custom property usage
- **105 concurrent CSS transitions** increasing recalc cost
- **GC pressure**: `TOO_MUCH_MALLOC` triggered major GC cycles; the content process grew **87MB** (450MB -> 581MB) during the 9.2s capture, with **34 GC slices** (113ms) and **cycle collection** (77ms)
- **3,031 JIT bailouts** — compiled JavaScript code repeatedly invalidated

### Worst Jank Period: 98ms Uninterrupted Block

| Phase | Duration | What |
|---|---|---|
| React render | ~50ms | Building VDOM + committing DOM mutations for new tweets |
| `_getTextOverflow` | ~14ms | Forced style recalc + reflow from `scrollWidth` read |
| React cleanup | ~10ms | Post-commit reconciliation |
| GC + state mgmt | ~16ms | GC slice (5ms) + x.com internal event pipeline |

## What This Extension Does

### CSS Fixes (`content.css`)

1. **CSS-based text truncation** on `[data-testid="tweetText"]` using `text-overflow: ellipsis` and `-webkit-line-clamp`, making the JavaScript `scrollWidth` measurement unnecessary
2. **CSS containment** (`contain: layout style paint`) on `[data-testid="cellInnerDiv"]` and `article` elements to isolate style/layout recalculation scope and reduce the cost of the 105+ concurrent CSS transitions

### JavaScript Fixes (`content.js`)

1. **`scrollWidth` caching**: Overrides the `Element.prototype.scrollWidth` getter to cache values per-element using a `WeakMap`. A `MutationObserver` detects DOM mutations and marks layout as "dirty." When layout is dirty (i.e., during React commit phases), cached values are returned instead of forcing a synchronous reflow. Cache is invalidated on the next `requestAnimationFrame` when layout is clean again.

2. **`getBoundingClientRect` caching**: Same dirty-layout-window caching strategy for `getBoundingClientRect`, preventing forced layouts from scroll anchoring code.

3. **`scrollY`/`pageYOffset` caching**: Caches `window.scrollY` and `window.pageYOffset` during dirty-layout windows, reset each animation frame.

## Installation

1. Open Firefox and navigate to `about:debugging#/runtime/this-firefox`
2. Click **"Load Temporary Add-on..."**
3. Select the `manifest.json` file from this directory
4. Navigate to x.com and scroll the timeline

You should see `[x-scroll-fix] Loaded` in the browser console (F12) confirming the extension is active.

## Verifying the Fix

1. Open DevTools (F12) -> Performance tab
2. Click record, scroll the timeline for 5-10 seconds, stop recording
3. Compare:
   - **Without extension**: Large purple "Layout" blocks (12-24ms each) during scroll, long tasks > 50ms
   - **With extension**: Layout blocks should be dramatically reduced, frame times closer to 16ms budget

You can also use the Firefox Profiler (`about:profiling`) to capture a new profile for direct comparison with the original.
