/**
 * Content script — runs in the extension's isolated sandbox.
 *
 * Firefox content scripts CANNOT modify page-level prototypes like
 * Element.prototype.scrollWidth. The page's JS sees the original
 * prototypes, not our overrides. To patch the page's JS context,
 * we inject a <script> tag that loads inject.js as a web-accessible
 * resource, which runs in the PAGE's context.
 */
(function () {
  const s = document.createElement("script");
  s.src = browser.runtime.getURL("inject.js");
  s.onload = function () {
    s.remove();
  };
  (document.head || document.documentElement).appendChild(s);
})();
