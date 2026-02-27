/**
 * X.com Scroll Fix — eliminates forced synchronous layouts
 *
 * Root cause: x.com's _getTextOverflow() reads Element.scrollWidth inside
 * React's componentDidMount (synchronous, post-DOM-mutation). This forces
 * the browser to do a full style recalc + reflow before returning the value.
 * In the profiled session, this caused 20 forced layouts at 12-24ms each (248ms total).
 *
 * Fix strategy:
 * 1. Cache scrollWidth per-element, only recomputing when layout is clean (rAF).
 *    During React commit phases (when layout is dirty), return the cached value
 *    instead of forcing a synchronous reflow.
 * 2. Similarly cache getBoundingClientRect results to reduce the 52ms from
 *    getAnchors/scroll-position-management forced layouts.
 */
(function () {
  "use strict";

  // --- scrollWidth cache ---
  // Prevents forced synchronous layout when scrollWidth is read on dirty DOM.
  const swCache = new WeakMap();
  let swDirty = false;
  let rafScheduled = false;
  const trackedElements = new WeakSet();

  const origSW = Object.getOwnPropertyDescriptor(
    Element.prototype,
    "scrollWidth"
  );

  if (!origSW || !origSW.get) return; // safety check

  function invalidateScrollWidthCache() {
    swDirty = true;
    if (!rafScheduled) {
      rafScheduled = true;
      requestAnimationFrame(() => {
        swDirty = false;
        rafScheduled = false;
        // Cache stays valid until next mutation — no bulk flush needed.
        // Individual entries are lazily updated on next read after rAF.
      });
    }
  }

  Object.defineProperty(Element.prototype, "scrollWidth", {
    get() {
      // If layout is clean (not in a post-mutation dirty state), read normally
      // and cache the result.
      if (!swDirty) {
        const val = origSW.get.call(this);
        swCache.set(this, val);
        trackedElements.add(this);
        return val;
      }

      // Layout is dirty (we're likely inside a React commit phase).
      // Return cached value if available — avoids forced reflow.
      if (swCache.has(this)) {
        return swCache.get(this);
      }

      // No cached value and layout is dirty. We have to read (first time),
      // but this is unavoidable — cache it for subsequent reads in this frame.
      const val = origSW.get.call(this);
      swCache.set(this, val);
      trackedElements.add(this);
      return val;
    },
    configurable: true,
    enumerable: true,
  });

  // --- getBoundingClientRect cache ---
  // Prevents forced layout from getAnchors / _preservePosition (52ms in profile).
  const rectCache = new WeakMap();
  const origGBCR = Element.prototype.getBoundingClientRect;

  Element.prototype.getBoundingClientRect = function () {
    if (!swDirty) {
      const rect = origGBCR.call(this);
      rectCache.set(this, rect);
      return rect;
    }

    if (rectCache.has(this)) {
      return rectCache.get(this);
    }

    const rect = origGBCR.call(this);
    rectCache.set(this, rect);
    return rect;
  };

  // --- Detect DOM mutations to mark layout as dirty ---
  // This is the key signal: when React commits DOM changes, layout becomes
  // dirty, and any subsequent scrollWidth/getBoundingClientRect reads would
  // force a synchronous reflow. We intercept this window.
  const observer = new MutationObserver(() => {
    invalidateScrollWidthCache();
  });

  // Start observing once DOM is ready
  function startObserving() {
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style", "class"],
    });
  }

  if (document.documentElement) {
    startObserving();
  } else {
    document.addEventListener("DOMContentLoaded", startObserving, {
      once: true,
    });
  }

  // --- pageYOffset / scrollY caching ---
  // 73 forced flushes (31ms) from _getScrollPlacement reading window.scrollY.
  // Cache for the duration of a dirty-layout frame.
  let cachedScrollY = null;
  let scrollYFrameValid = false;

  const origScrollY = Object.getOwnPropertyDescriptor(
    window,
    "scrollY"
  );
  const origPageYOffset = Object.getOwnPropertyDescriptor(
    window,
    "pageYOffset"
  );

  function getCachedScrollY(origGetter) {
    if (!swDirty) {
      const val = origGetter.call(window);
      cachedScrollY = val;
      return val;
    }
    if (cachedScrollY !== null) {
      return cachedScrollY;
    }
    const val = origGetter.call(window);
    cachedScrollY = val;
    return val;
  }

  if (origScrollY && origScrollY.get) {
    Object.defineProperty(window, "scrollY", {
      get() {
        return getCachedScrollY(origScrollY.get);
      },
      configurable: true,
      enumerable: true,
    });
  }

  if (origPageYOffset && origPageYOffset.get) {
    Object.defineProperty(window, "pageYOffset", {
      get() {
        return getCachedScrollY(
          origPageYOffset.get
        );
      },
      configurable: true,
      enumerable: true,
    });
  }

  // Reset scroll cache each frame
  const origRAF = window.requestAnimationFrame;
  window.requestAnimationFrame = function (cb) {
    return origRAF.call(window, function (ts) {
      cachedScrollY = null;
      cb(ts);
    });
  };

  console.log(
    "[x-scroll-fix] Loaded — scrollWidth, getBoundingClientRect, and scrollY caching active"
  );
})();
