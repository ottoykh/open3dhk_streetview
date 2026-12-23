/* Page-world guard, injected at document_start before the site's own scripts.
 * The site picks map features from pointer listeners (window capture) and from click/mouseup
 * listeners on <html> (bubble). An isolated-world listener cannot run ahead of main-world ones
 * on the same node, so events on our controls are stopped here instead. Only propagation is
 * stopped, never the default action, so the compat click still reaches our buttons. */
(() => {
  "use strict";
  const UI_PARTS = new Set(["svk-panel", "svk-icon", "svk-pop", "svk-tip", "svk-balls"]);
  const isOurs = event => {
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    for (const node of path) if (node && UI_PARTS.has(node.id)) return true;
    return false;
  };
  const onCapture = event => {
    if (isOurs(event)) {
      event.stopImmediatePropagation();
      return;
    }
    // While picking a street point, hand the press/release to page.js and stop it before the
    // site's own listeners can pick a feature too: its info popup would then come back on
    // every step out. The compat mouse pair must be stopped as well — the site also picks from
    // mousedown/mouseup on <html>, and stopping only the pointer events lets those through.
    if (window.__svkPickArmed && (event.type === "pointerdown" || event.type === "pointerup"
      || event.type === "mousedown" || event.type === "mouseup")) {
      if (typeof window.__svkPickRelay === "function" && (event.type === "pointerdown" || event.type === "pointerup")) {
        window.__svkPickRelay(event);
      }
      event.stopImmediatePropagation();
    }
  };
  for (const kind of ["pointerdown", "pointermove", "pointerup", "pointercancel", "mousedown", "mouseup", "wheel", "dblclick"]) {
    window.addEventListener(kind, onCapture, true);
  }
  window.addEventListener("click", event => {
    if (isOurs(event) || !window.__svkPickArmed) return;
    if (typeof window.__svkPickRelay === "function") window.__svkPickRelay(event);
    event.stopImmediatePropagation();
  }, true);
  // Same node as the site's own click/mouseup listeners, registered before they are.
  const html = document.documentElement;
  if (html) {
    const onHtml = event => { if (isOurs(event)) event.stopImmediatePropagation(); };
    for (const kind of ["click", "mouseup", "dblclick", "contextmenu"]) html.addEventListener(kind, onHtml);
  }
})();
