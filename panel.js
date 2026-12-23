/* The icon lives in the isolated world. It is deliberately tiny: one button, and a small
 * popover only once a panorama exists. A single mesh click does the whole load. */
(() => {
  "use strict";

  const core = globalThis.SVCore;
  const channel = "open3dhk-sv-keyless-v1";
  if (document.getElementById("svk-panel")) return;
  if (!core) {
    const broken = document.createElement("div");
    broken.id = "svk-panel";
    broken.textContent = "Street View: its shared logic did not load. Reload the extension.";
    document.body.appendChild(broken);
    return;
  }

  const PEGMAN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.6a2 2 0 1 1 0 4 2 2 0 0 1 0-4Zm5.2 7.2-2.6-1.6a1 1 0 0 0-1.1.1l-1.5 1.2-2.4-.8a1 1 0 0 0-1 .2L6 11a1 1 0 0 0 .1 1.6l2.2 1.3v5.3a1 1 0 0 0 2 0v-4.1l1.9.9v3.2a1 1 0 0 0 2 0v-4.4a1 1 0 0 0-.5-.9l-1.8-1.1 1.2-1 2 1.2a1 1 0 1 0 1.1-1.6Z"/></svg>';
  const STROKE = 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
  // Step out is the full-screen EXIT glyph (four arrows closing inward): leaving the immersive
  // eye-point view back to the map. Deliberately not the outward "expand" corners, which read as
  // enter-fullscreen and blur into the clear X at icon size.
  const STEP_OUT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z"/></svg>';
  const DOWNLOAD = `<svg viewBox="0 0 24 24" ${STROKE} aria-hidden="true"><path d="M12 3v11m0 0-4.5-4.5M12 14l4.5-4.5M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>`;
  const CLEAR = `<svg viewBox="0 0 24 24" ${STROKE} aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>`;
  const CALENDAR = `<svg viewBox="0 0 24 24" ${STROKE} aria-hidden="true"><path d="M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Zm0 4h16M8 2.5V6m8-3.5V6"/></svg>`;
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  const state = {
    ready: false, pick: false, pano: null, bytes: null,
    compass: 0, pitch: 0, alpha: 0.8,
    inScene: false, inside: false, open: false, note: "", pending: false, saving: false, error: null
  };

  /* ---- fixed skeleton: nothing below is ever replaced, so a control cannot move ---- */

  const root = document.createElement("div");
  root.id = "svk-panel";

  const icon = document.createElement("button");
  icon.id = "svk-icon";
  icon.type = "button";
  icon.title = "Street View: click, then pick a street in the 3D map";
  icon.innerHTML = PEGMAN;

  const tip = document.createElement("div");
  tip.id = "svk-tip";

  const pop = document.createElement("div");
  pop.id = "svk-pop";

  const meta = document.createElement("div");
  meta.className = "svk-meta";
  const dateChip = document.createElement("span");
  dateChip.className = "svk-chip svk-date";
  dateChip.innerHTML = CALENDAR;
  const dateText = document.createElement("span");
  dateChip.append(dateText);
  const poseChip = document.createElement("span");
  poseChip.className = "svk-chip";
  const linkChip = document.createElement("span");
  linkChip.className = "svk-chip";
  meta.append(dateChip, poseChip, linkChip);

  const line = document.createElement("div");
  line.className = "svk-line";

  const hist = document.createElement("div");
  hist.className = "svk-hist";
  const histLabel = document.createElement("div");
  histLabel.className = "svk-hist-label";
  histLabel.textContent = "history · within 5 m";
  const histList = document.createElement("div");
  histList.className = "svk-hist-list";
  hist.append(histLabel, histList);

  const actions = document.createElement("div");
  actions.className = "svk-actions";

  const alphaWrap = document.createElement("label");
  alphaWrap.className = "svk-spin";
  const alphaInput = document.createElement("input");
  alphaInput.type = "range";
  alphaInput.id = "svk-alpha";
  alphaInput.min = "15";
  alphaInput.max = "100";
  alphaInput.step = "5";
  const alphaText = document.createElement("span");
  alphaWrap.append(document.createTextNode("photo opacity "), alphaInput, alphaText);

  pop.append(meta, line, hist, actions, alphaWrap);
  root.append(icon, tip, pop);
  document.body.appendChild(root);

  // The site listens for clicks at page level and would open its feature popup under our buttons.
  for (const kind of ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick", "wheel"]) {
    root.addEventListener(kind, event => event.stopPropagation());
  }

  const mk = (label, glyph, onclick) => {
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.label = label;
    b.title = label;
    b.setAttribute("aria-label", label);
    const ic = document.createElement("span");
    ic.className = "svk-ic";
    ic.innerHTML = glyph;
    // The label stays in the DOM (visually hidden) so the button is named for assistive tech
    // and for tests that find controls by their text.
    const sr = document.createElement("span");
    sr.className = "svk-sr";
    sr.textContent = label;
    b.append(ic, sr);
    b.addEventListener("click", onclick);
    actions.append(b);
    return b;
  };

  const act360 = mk("360 view", PEGMAN, () => (state.inside ? leave() : enter()));
  const actFile = mk("save photo", DOWNLOAD, () => download());
  const actClear = mk("clear", CLEAR, () => { toPage("view-remove", {}); state.inScene = false; state.inside = false; close(); });
  actClear.title = "Clear — remove the panorama from the map";

  /* ---- plumbing ---- */

  const toPage = (type, payload = {}) => window.postMessage({ channel, source: "extension", type, ...payload }, window.location.origin);

  const ask = payload => new Promise(resolve => {
    chrome.runtime.sendMessage(payload, response => {
      const failure = chrome.runtime.lastError;
      resolve(failure ? { ok: false, error: failure.message } : response || { ok: false, error: core.errors.network });
    });
  });

  function sync() {
    // Pick mode wins over the "what is happening" note, otherwise arming looks like work.
    const status = state.error ? "error" : state.pick ? "pick"
      : state.pending ? "busy" : state.pano ? "ready" : "off";
    icon.dataset.state = status;
    icon.setAttribute("aria-label", `Street View (${status})`);
    // While editing inside the view, no status message pops up — only errors and the pick prompt
    // (which happens outside the view) are shown. The auto-align score is never displayed.
    const tipText = state.error || (state.inside ? "" : state.note) || "";
    tip.textContent = tipText;
    tip.dataset.show = tipText ? "1" : "";
    pop.hidden = !state.open;
    const date = state.pano?.captureDate;
    const month = Number.isFinite(date?.month) && date.month >= 1 && date.month <= 12 ? MONTHS[date.month - 1] : null;
    dateText.textContent = date ? (month ? `${month} ${date.year}` : `${date.year}`) : "date unknown";
    dateChip.title = date ? `Imagery captured ${dateText.textContent}` : "Capture date not reported by Google";
    poseChip.textContent = state.pano ? `pose ${state.pano.poseHeading.toFixed(0)}°` : "";
    linkChip.textContent = state.pano ? `${state.pano.neighbours.length} linked` : "";
    meta.hidden = !state.pano;
    const entries = historyEntries();
    hist.hidden = !state.pano || !entries.length;
    const sig = state.pano ? `${state.pano.panoId}|${entries.map(e => e.panoId).join(",")}` : "";
    if (sig !== histSig) {
      histSig = sig;
      histList.textContent = "";
      for (const entry of entries) {
        const b = document.createElement("button");
        b.type = "button";
        b.dataset.panoId = entry.panoId;
        b.textContent = entry.label;
        b.title = `${entry.label} · ${entry.dist.toFixed(1)} m from this spot`;
        b.addEventListener("click", () => {
          if (b.getAttribute("aria-pressed") !== "true") loadHistoric(entry.panoId, entry.label);
        });
        histList.append(b);
      }
      if (entries.length === 1) {
        const none = document.createElement("span");
        none.className = "svk-hist-none";
        none.textContent = "no earlier imagery within 5 m";
        histList.append(none);
      }
    }
    for (const b of histList.querySelectorAll("button")) {
      b.setAttribute("aria-pressed", b.dataset.panoId === state.pano?.panoId ? "true" : "false");
      b.disabled = state.pending || state.saving;
    }
    line.textContent = state.error
      ? state.error
      : state.pano
        ? (state.pano.address.join(" · ") || state.pano.panoId)
        : "No panorama yet.";
    const viewLabel = state.inside ? "step out" : "360 view";
    const viewHint = state.inside
      ? "Step out to the map — keeps the panorama so you can return"
      : "Enter the 360 view at the panorama's eye point";
    act360.querySelector(".svk-ic").innerHTML = state.inside ? STEP_OUT : PEGMAN;
    act360.querySelector(".svk-sr").textContent = viewLabel;
    act360.title = viewHint;
    act360.setAttribute("aria-label", viewHint);
    // Nothing that acts on the view is offered until the pano is really in the scene.
    act360.disabled = !state.inScene || state.pending;
    alphaInput.disabled = !state.inScene || state.pending;
    actFile.hidden = !state.pano;
    actFile.disabled = !state.inScene || state.pending;
    actClear.hidden = !state.inScene;
    alphaInput.value = String(Math.round(state.alpha * 100));
    alphaText.textContent = ` ${Math.round(state.alpha * 100)}%`;
  }

  let noteTimer = null;
  let histSig = "";

  function busy(message) {
    state.error = null;
    state.note = message;
    state.pending = true;
    sync();
  }

  function fail(message) {
    state.error = message;
    state.note = "";
    state.pending = false;
    state.saving = false;
    sync();
  }

  function clear(message) {
    state.error = null;
    state.note = message || "";
    state.pending = false;
    clearTimeout(noteTimer);
    // A finished step should stop talking about itself so the map is uncluttered again.
    noteTimer = setTimeout(() => { if (!state.error && !state.pending) { state.note = ""; sync(); } }, 9000);
    sync();
  }

  function close() {
    state.open = false;
    sync();
  }

  icon.addEventListener("click", () => {
    if (state.pick) {
      arm(false);
      return;
    }
    if (state.inside) {
      state.open = !state.open;
      sync();
      return;
    }
    if (!state.ready) {
      toPage("ping", {});
      fail("Open3DHK's 3D map is not ready yet.");
      return;
    }
    // Outside the 360 view the icon always starts a new pick, so another street can be chosen
    // and loaded any time.
    arm(true);
  });

  function arm(on) {
    state.pick = on;
    toPage("set-picking", { enabled: on, once: true });
    if (on) {
      state.open = false;
      state.note = "Click a street or building surface in the map.";
      state.error = null;
    } else if (state.note === "Click a street or building surface in the map.") {
      state.note = "";
    }
    sync();
  }

  /* ---- the flow ---- */

  async function resolve(lat, lng, compass) {
    state.open = true;
    busy("Asking Google for imagery…");
    try {
      const result = await ask({ action: "resolve", lat, lng, radius: 60 });
      if (!result.ok) return fail(result.error);
      await adopt(result.pano, compass);
    } catch (error) {
      // Anything unexpected must still end the busy state, or the icon spins forever.
      fail(error instanceof Error ? error.message : String(error));
    }
  }

  async function adopt(pano, compass) {
    state.pano = pano;
    // While already inside the view, a new image replaces the old one in place: the page world
    // keeps the camera's heading, pitch and zoom, so the panel must not reset them here.
    if (!state.inside) {
      state.compass = Number.isFinite(compass)
        ? core.normalizeHeading(compass)
        : (pano.lookBackHeading ?? pano.poseHeading);
      state.pitch = 0;
    }
    state.bytes = null;
    busy(`${pano.panoId} · fetching the 360 image…`);
    await loadPreview();
  }

  // Earlier captures of the same spot: Google lists them among the neighbours with their
  // own capture date; within 5 m they are the same street, not a different place.
  function historyEntries() {
    const pano = state.pano;
    if (!pano) return [];
    const stamp = d => (d ? d.year * 12 + (d.month ?? 1) : 0);
    const entries = [{ panoId: pano.panoId, date: pano.captureDate, dist: 0 }];
    const seen = new Set([pano.panoId]);
    for (const n of pano.neighbours || []) {
      if (!n.captureDate || !Number.isFinite(n.distanceMeters) || n.distanceMeters > 5 || seen.has(n.panoId)) continue;
      seen.add(n.panoId);
      entries.push({ panoId: n.panoId, date: n.captureDate, dist: n.distanceMeters });
    }
    entries.sort((a, b) => stamp(b.date) - stamp(a.date));
    const labels = new Set();
    const out = [];
    for (const e of entries) {
      const d = e.date;
      const label = d
        ? (Number.isFinite(d.month) && d.month >= 1 && d.month <= 12 ? `${MONTHS[d.month - 1]} ${d.year}` : `${d.year}`)
        : "date unknown";
      if (labels.has(label)) continue;
      labels.add(label);
      out.push({ ...e, label });
    }
    return out;
  }

  // Warm the other capture dates in the background so clicking one is near-instant: the worker
  // stitches its preview into cache ahead of time. Sequential and capped, and it yields the
  // moment a real load or save starts, so it never competes with the user's own click.
  const warmed = new Set();
  let warming = false;
  async function warmHistory() {
    if (warming || !state.pano) return;
    const candidates = historyEntries()
      .filter(e => e.panoId !== state.pano.panoId && !warmed.has(e.panoId))
      .slice(0, 3);
    if (!candidates.length) return;
    warming = true;
    try {
      for (const entry of candidates) {
        if (state.pending || state.saving) break;
        warmed.add(entry.panoId);
        await ask({ action: "prefetch", panoId: entry.panoId, zoom: 3 });
      }
    } finally {
      warming = false;
    }
  }

  async function loadHistoric(panoId, label) {
    if (state.pending || state.saving) return;
    state.open = true;
    busy(`Loading ${label} imagery…`);
    try {
      const result = await ask({ action: "resolve", panoId });
      if (!result.ok) return fail(result.error);
      await adopt(result.pano, state.compass);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }

  async function loadPreview() {
    const result = await ask({ action: "preview", pano: state.pano, zoom: 3 });
    if (!result.ok) return fail(result.error);
    state.pano = result.pano;
    // The stitched JPEG goes to the page world untouched: decoding and re-encoding a
    // 4096×2048 image here would only add latency.
    const binary = atob(result.bytes);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    state.bytes = bytes;
    clear(`360 image ${result.width}×${result.height} at zoom ${result.zoom}`);
    await placeView();
  }

  // Navigable links (Google's own arrows) are the real street neighbours. The rest of the
  // "others" list is mostly other panos stacked at the same spot, which project onto the
  // camera itself; fall back to spread-out ones only when nothing is linked.
  function streetNeighbours(neighbours) {
    const near = (neighbours || []).filter(n => Number.isFinite(n.distanceMeters) && n.distanceMeters <= 60);
    const linked = near.filter(n => Number.isFinite(n.linkBearing)).sort((a, b) => a.distanceMeters - b.distanceMeters);
    if (linked.length) return linked.slice(0, 8);
    const spread = [];
    for (const n of [...near].sort((a, b) => a.distanceMeters - b.distanceMeters)) {
      if (n.distanceMeters < 4) continue;
      const gap = s => Math.abs(((n.bearingFromPano - s.bearingFromPano + 540) % 360) - 180);
      if (spread.every(s => gap(s) >= 25)) spread.push(n);
      if (spread.length >= 8) break;
    }
    return spread;
  }

  async function placeView() {
    if (!state.bytes) return;
    busy("Placing the pano at its eye point…");
    const pano = state.pano;
    toPage("view-load", {
      panoId: pano.panoId,
      lat: pano.lat,
      lng: pano.lng,
      poseHeading: pano.poseHeading,
      elevation: pano.elevation ?? 0,
      cameraHeight: pano.cameraHeight ?? 2.5,
      alpha: state.alpha,
      neighbours: streetNeighbours(pano.neighbours)
        .map(n => ({ panoId: n.panoId, lat: n.lat, lng: n.lng, bearing: n.linkBearing ?? n.bearingFromPano, dist: n.distanceMeters })),
      bytes: state.bytes.buffer,
      mime: "image/jpeg"
    });
  }

  function enter() {
    if (state.inside) return leave();
    if (!state.inScene || state.pending) return;
    toPage("view-enter", { compass: state.compass, pitch: state.pitch });
    state.open = false;
    sync();
  }

  function leave() {
    toPage("view-leave", {});
    state.inside = false;
    state.open = true;
    sync();
  }

  function download() {
    // Save what is on screen: the perspective render blended over the mesh at the current
    // opacity, not the raw equirect.
    if (!state.inScene || state.pending || state.saving) return;
    if (!state.inside) enter();
    state.saving = true;
    busy("Saving the rendered view…");
    toPage("view-snapshot", {});
  }

  async function saveSnapshot(message) {
    try {
      // Data URLs, not blob URLs: a blob created in a content script belongs to the page's
      // origin, and a cross-origin blob download loses its suggested filename in the worker.
      const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(message.data.split(",", 2)[1]), character => character.charCodeAt(0))], { type: "image/png" }));
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext("2d", { alpha: false }).drawImage(bitmap, 0, 0);
      bitmap.close();
      const suffix = `view_${Math.round(message.compass)}deg_${message.width}x${message.height}`;
      const files = [
        { data: message.data, filename: core.fileName(state.pano, suffix, "png") },
        { data: canvas.toDataURL("image/jpeg", 0.92), filename: core.fileName(state.pano, suffix, "jpg") }
      ];
      const result = await ask({ action: "save-files", files });
      state.saving = false;
      if (!result.ok) return fail(result.error);
      clear(`saved rendered view · ${message.width}×${message.height} · PNG + JPEG`);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }

  alphaInput.addEventListener("input", () => {
    state.alpha = Math.min(1, Math.max(0.15, Number(alphaInput.value) / 100));
    if (state.inScene && !state.pending) toPage("view-alpha", { alpha: state.alpha });
    alphaText.textContent = ` ${Math.round(state.alpha * 100)}%`;
  });

  /* ---- messages from the page world ---- */

  window.addEventListener("message", event => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const message = event.data;
    if (!message || message.channel !== channel || message.source !== "map") return;
    if (message.type === "ready") state.ready = message.ready;
    else if (message.type === "picking") state.pick = message.enabled;
    else if (message.type === "picked") { state.pick = false; resolve(message.lat, message.lng); }
    else if (message.type === "error") fail(message.error);
    else if (message.type === "view-loaded") {
      state.inScene = true;
      state.alpha = Number(message.alpha) || state.alpha;
      clear(`360 view · ${message.width}×${message.height} · ${message.eyeHeight.toFixed(1)} m eye`);
      // The camera goes to the pano's eye point and the pano is drawn over the mesh there;
      // the popover stays open so the opacity slider is right there.
      if (!state.inside) {
        toPage("view-enter", { compass: state.compass, pitch: state.pitch });
      }
      // Let the current view settle and its alignment finish before warming other dates.
      setTimeout(() => { if (!state.pending && !state.saving) warmHistory(); }, 1500);
    }
    else if (message.type === "view-height") {
      clear(`eye point refined to the mesh · ${message.eyeHeight.toFixed(1)} m eye`);
    }
    else if (message.type === "view-aligned") {
      // Alignment refines the pose silently in the page world; no score or message is shown.
    }
    else if (message.type === "view-snapshot") {
      if (state.saving) saveSnapshot(message);
    }
    else if (message.type === "ball-picked") {
      // Jumping to a surrounding panorama keeps the compass you were looking at.
      resolve(message.lat, message.lng, message.compass);
    }
    else if (message.type === "view-alpha") {
      state.alpha = Number(message.alpha) || state.alpha;
    }
    else if (message.type === "view-entered") {
      state.inside = true; state.pick = false;
      // The page world is the source of truth for the camera pose; mirror it so downloads and
      // neighbour jumps carry the heading and orientation the user is actually looking at.
      if (Number.isFinite(message.compass)) state.compass = core.normalizeHeading(message.compass);
      if (Number.isFinite(message.pitch)) state.pitch = message.pitch;
    }
    else if (message.type === "view-left" || message.type === "view-removed") {
      state.inside = false;
      if (message.type === "view-removed") state.inScene = false;
      state.open = message.type === "view-removed" ? false : true;
    }
    else return;
    sync();
  });

  toPage("ping", {});
  sync();
})();