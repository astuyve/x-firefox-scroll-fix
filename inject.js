/**
 * X.com Scroll Fix — injected into PAGE context (not content script sandbox)
 *
 * This script patches Element.prototype.scrollWidth, getBoundingClientRect,
 * and window.scrollY/pageYOffset to prevent forced synchronous layouts
 * during React's commit phase.
 *
 * Root cause (confirmed across two Firefox Profiler captures):
 *   x.com's _getTextOverflow() reads Element.scrollWidth inside React's
 *   synchronous componentDidMount. Since React just mutated the DOM,
 *   this forces a full style recalc + reflow (9-24ms each, 127 times
 *   in a 26s capture = 1,176ms of main thread blocking).
 *
 * Fix: detect DOM mutations via MutationObserver. While the DOM is dirty
 * (between mutation and next rAF
), return cached layout values instead
 * of forcing synchronous reflows.
 */
(function () {
  "use strict";

  // --- State ---
  let layoutDirty = false;
  let rafScheduled = false;
  const swCache = new WeakMap();
  const rectCache = new WeakMap();
  let cachedScrollY = null;

  // --- Dirty tracking ---
  function markDirty() {
    layoutDirty = true;
    if (!rafScheduled) {
      rafScheduled = true;
      requestAnimationFrame(function () {
        layoutDirty = false;
        rafScheduled = false;
        cachedScrollY = null;
      });
    }
  }

  // --- scrollWidth override ---
  // Profile data: 127 forced flushes, 1,176ms total, avg 9.3ms, worst 37.3ms
  const origSW = Object.getOwnPropertyDescriptor(Element.prototype, "scrollWidth");
  if (origSW && origSW.get) {
    Object.defineProperty(Element.prototype, "scrollWidth", {
      get: function () {
        if (!layoutDirty) {
          var val = origSW.get.call(this);
          swCache.set(this, val);
          return val;
        }
        if (swCache.has(this)) {
          return swCache.get(this);
        }
        var val = origSW.get.call(this);
        swCache.set(this, val);
        return val;
      },
      configurable: true,
      enumerable: true,
    });
  }

  // --- scrollHeight override ---
  // Same pattern — prevent forced layout from scrollHeight reads too
  const origSH = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight");
  if (origSH && origSH.get) {
    var shCache = new WeakMap();
    Object.defineProperty(Element.prototype, "scrollHeight", {
      get: function () {
        if (!layoutDirty) {
          var val = origSH.get.call(this);
          shCache.set(this, val);
          return val;
        }
        if (shCache.has(this)) {
          return shCache.get(this);
        }
        var val = origSH.get.call(this);
        shCache.set(this, val);
        return val;
      },
      configurable: true,
      enumerable: true,
    });
  }

  // --- getBoundingClientRect override ---
  // Profile data: 110 forced reflows from virtual list getAnchors/_preservePosition
  const origGBCR = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function () {
    if (!layoutDirty) {
      var rect = origGBCR.call(this);
      rectCache.set(this, rect);
      return rect;
    }
    if (rectCache.has(this)) {
      return rectCache.get(this);
    }
    var rect = origGBCR.call(this);
    rectCache.set(this, rect);
    return rect;
  };

  // --- scrollY / pageYOffset override ---
  // Profile data: 145 forced reflows, 105ms total
  function patchScrollY(prop) {
    var orig = Object.getOwnPropertyDescriptor(window, prop);
    if (orig && orig.get) {
      Object.defineProperty(window, prop, {
        get: function () {
          if (!layoutDirty) {
            var val = orig.get.call(window);
            cachedScrollY = val;
            return val;
          }
          if (cachedScrollY !== null) {
            return cachedScrollY;
          }
          var val = orig.get.call(window);
          cachedScrollY = val;
          return val;
        },
        configurable: true,
        enumerable: true,
      });
    }
  }
  patchScrollY("scrollY");
  patchScrollY("pageYOffset");

  // --- MutationObserver to detect DOM mutations ---
  function startObserving() {
    var observer = new MutationObserver(markDirty);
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
    document.addEventListener("DOMContentLoaded", startObserving, { once: true });
  }

  console.log("[x-scroll-fix] v2 loaded in PAGE context — scrollWidth, scrollHeight, getBoundingClientRect, scrollY caching active");
})();
