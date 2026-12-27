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
  // Exit the eye-point view back to the map: a door with an outward arrow, distinct from
  // clear's X so the two never read as the same action at icon size.
  const STEP_OUT = `<svg viewBox="0 0 24 24" ${STROKE} aria-hidden="true"><path d="M11 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h6M14 8l4 4-4 4M9 12h9"/></svg>`;
  const DOWNLOAD = `<svg viewBox="0 0 24 24" ${STROKE} aria-hidden="true"><path d="M12 3v11m0 0-4.5-4.5M12 14l4.5-4.5M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>`;
  const CALENDAR = `<svg viewBox="0 0 24 24" ${STROKE} aria-hidden="true"><path d="M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Zm0 4h16M8 2.5V6m8-3.5V6"/></svg>`;
  const MAP_ICON = `<svg viewBox="0 0 24 24" ${STROKE} aria-hidden="true"><path d="m3 6 6-3 6 3 6-3v15l-6 3-6-3-6 3Zm6-3v15m6-12v15"/></svg>`;
  const BUILDING_ICON = `<svg viewBox="0 0 24 24" ${STROKE} aria-hidden="true"><path d="M4 21V6l8-3 8 3v15M9 21v-5h6v5M8 9h1m6 0h1M8 13h1m6 0h1"/></svg>`;
  const FULL_ICON = `<svg viewBox="0 0 24 24" ${STROKE} aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5m11-5v5h-5M12 8v8m0 0-3-3m3 3 3-3"/></svg>`;
  const INFO_ICON = `<svg viewBox="0 0 24 24" ${STROKE} aria-hidden="true"><path d="M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 8v5m0-8.5h.01"/></svg>`;
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const MAP_SIZE = 180;

  const state = {
    ready: false, pick: false, pano: null, bytes: null,
    compass: 0, pitch: 0, alpha: 1,
    horizontalFov: 60, verticalFov: 36, zoomFactor: 1,
    mapEnabled: true, mapZoom: 17, mapLang: "en", map: null,
    annotations: true, buildings: [], occluders: [], roads: [], selectedBuildingId: null,
    eyeHeight: null, groundHeight: null,
    inScene: false, inside: false, open: false, menuOpen: false, note: "", pending: false, saving: false,
    fullSaving: false, metaSaving: false, progress: null, error: null, walk: null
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
  const linkChip = document.createElement("span");
  linkChip.className = "svk-chip";
  // The minimap toggle lives here as a quiet chip, not in the main action row; the heading it
  // shows is already on the minimap, so no separate pose chip is needed.
  const mapChip = document.createElement("button");
  mapChip.type = "button";
  mapChip.className = "svk-chip svk-map-chip";
  mapChip.title = "Show or hide the LandsD minimap";
  mapChip.setAttribute("aria-label", mapChip.title);
  mapChip.innerHTML = MAP_ICON;
  mapChip.addEventListener("click", () => { state.mapEnabled = !state.mapEnabled; sync(); });
  const annChip = document.createElement("button");
  annChip.type = "button";
  annChip.className = "svk-chip svk-map-chip";
  annChip.title = `Show or hide building name annotations (within ${core.BUILDING_LABEL_RADIUS} m)`;
  annChip.setAttribute("aria-label", annChip.title);
  annChip.innerHTML = BUILDING_ICON;
  annChip.addEventListener("click", () => {
    state.annotations = !state.annotations;
    if (!state.annotations) selectBuilding(null);
    sendBuildings();
    sendRoads();
    if (state.map) drawMap();
    sync();
  });
  meta.append(dateChip, linkChip, mapChip, annChip);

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

  const saveMenu = document.createElement("div");
  saveMenu.className = "svk-save-menu";
  saveMenu.hidden = true;

  const progress = document.createElement("div");
  progress.className = "svk-progress";
  progress.hidden = true;
  const progressText = document.createElement("div");
  progressText.className = "svk-progress-text";
  const progressTrack = document.createElement("div");
  progressTrack.className = "svk-progress-track";
  const progressFill = document.createElement("div");
  progressFill.className = "svk-progress-fill";
  progressTrack.append(progressFill);
  progress.append(progressText, progressTrack);

  pop.append(meta, line, hist, saveMenu, actions, progress, alphaWrap);

  // Fixed left-side minimap with LandsD basemap + labels and a live view-cone fan.
  const mapCard = document.createElement("div");
  mapCard.id = "svk-map-card";
  mapCard.hidden = true;

  const mapHead = document.createElement("div");
  mapHead.className = "svk-map-head";
  const mapHeading = document.createElement("span");
  mapHeading.className = "svk-map-heading";
  const mapFov = document.createElement("span");
  mapFov.className = "svk-map-fov";
  const mapLang = document.createElement("div");
  mapLang.className = "svk-map-lang";
  for (const [code, label] of [["en", "EN"], ["tc", "繁"], ["sc", "简"]]) {
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.lang = code;
    b.textContent = label;
    b.title = `Map labels: ${code === "en" ? "English" : code === "tc" ? "Traditional Chinese" : "Simplified Chinese"}`;
    b.addEventListener("click", () => {
      state.mapLang = code;
      requestMap();
      drawMap();
      sync();
    });
    mapLang.append(b);
  }
  mapHead.append(mapHeading, mapFov, mapLang);

  const mapCanvas = document.createElement("canvas");
  mapCanvas.id = "svk-map-canvas";
  mapCanvas.width = MAP_SIZE;
  mapCanvas.height = MAP_SIZE;
  mapCanvas.setAttribute("aria-label", "Street View location and viewing direction on the LandsD basemap");
  mapCanvas.addEventListener("click", event => {
    const rect = mapCanvas.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * MAP_SIZE;
    const y = ((event.clientY - rect.top) / rect.height) * MAP_SIZE;
    const map = state.map;
    // The pano index comes first: its dots are small and sit on top of everything else.
    const shot = panoIndexHit(x, y);
    if (shot) {
      selectBuilding(null);
      jumpToIndexPano(shot);
      return;
    }
    let hit = null;
    if (map) {
      for (const b of buildingsInFan()) {
        const at = core.mercatorTile(b.lat, b.lng, map.zoom);
        const bx = at.fx * core.BASEMAP_TILE_SIZE - map.cx + MAP_SIZE / 2;
        const by = at.fy * core.BASEMAP_TILE_SIZE - map.cy + MAP_SIZE / 2;
        if (Math.hypot(bx - x, by - y) <= 7) { hit = b; break; }
      }
    }
    selectBuilding(hit ? hit.id : null);
  });

  const mapFoot = document.createElement("div");
  mapFoot.className = "svk-map-foot";
  const mapZoomOut = document.createElement("button");
  mapZoomOut.type = "button";
  mapZoomOut.textContent = "−";
  mapZoomOut.title = "Zoom the minimap out";
  mapZoomOut.setAttribute("aria-label", "Zoom the minimap out");
  const mapZoomIn = document.createElement("button");
  mapZoomIn.type = "button";
  mapZoomIn.textContent = "+";
  mapZoomIn.title = "Zoom the minimap in";
  mapZoomIn.setAttribute("aria-label", "Zoom the minimap in");
  const mapZoomText = document.createElement("span");
  mapZoomText.className = "svk-map-zoom";
  const mapAttribution = document.createElement("span");
  mapAttribution.className = "svk-map-attr";
  mapAttribution.textContent = core.BASEMAP_ATTRIBUTION;
  mapZoomOut.addEventListener("click", () => { state.mapZoom = Math.max(10, state.mapZoom - 1); requestMap(); drawMap(); sync(); });
  mapZoomIn.addEventListener("click", () => { state.mapZoom = Math.min(20, state.mapZoom + 1); requestMap(); drawMap(); sync(); });
  mapFoot.append(mapZoomOut, mapZoomText, mapZoomIn, mapAttribution);

  mapCard.append(mapHead, mapCanvas, mapFoot);

  // Point-to-go feedback: where the aimed point sits, and the same four directions as buttons.
  // An arrow jumps to the next panorama that way; only when imagery has nothing there does it move
  // the aimed point, which is what the keys are for. The buttons exist so the control is visible.
  const walkRow = document.createElement("div");
  walkRow.className = "svk-walk-row";
  walkRow.hidden = true;
  const walkText = document.createElement("span");
  walkText.className = "svk-walk-text";
  walkRow.append(walkText);
  for (const [glyph, move, words] of [
    ["↑", { forward: 1 }, "forward: next panorama that way, or move the aimed point 5 m (Shift: 1 m)"],
    ["↓", { forward: -1 }, "back: next panorama that way, or move the aimed point 5 m (Shift: 1 m)"],
    ["←", { right: -1 }, "left: next panorama that way, or move the aimed point 5 m (Shift: 1 m)"],
    ["→", { right: 1 }, "right: next panorama that way, or move the aimed point 5 m (Shift: 1 m)"]
  ]) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "svk-walk-btn";
    b.textContent = glyph;
    b.title = `Move the point ${words} and search again (Shift = 1 m)`;
    b.setAttribute("aria-label", b.title);
    b.addEventListener("click", event => toPage("walk-step", { ...move, metres: event.shiftKey ? 1 : 5 }));
    walkRow.append(b);
  }
  mapCard.append(walkRow);

  root.append(icon, tip, pop, mapCard);
  document.body.appendChild(root);

  // The site listens for clicks at page level and would open its feature popup under our buttons.
  for (const kind of ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick", "wheel"]) {
    root.addEventListener(kind, event => event.stopPropagation());
  }

  // Icon-only actions; Exit is deliberately the rightmost (primary) button.
  const mk = (label, glyph, onclick) => {
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.label = label;
    b.title = label;
    b.setAttribute("aria-label", label);
    const ic = document.createElement("span");
    ic.className = "svk-ic";
    ic.innerHTML = glyph;
    const sr = document.createElement("span");
    sr.className = "svk-sr";
    sr.textContent = label;
    b.append(ic, sr);
    b.addEventListener("click", onclick);
    actions.append(b);
    return b;
  };

  const actDownload = mk("download", DOWNLOAD, () => {
    state.menuOpen = !state.menuOpen;
    sync();
  });
  actDownload.title = "Download rendered view, full-resolution panorama or metadata";
  const actExit = mk("exit", STEP_OUT, () => clearPano());
  actExit.title = "Exit the 360 view and clear the panorama";

  const mkSaveItem = (label, glyph, onclick) => {
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.label = label;
    b.title = label;
    const ic = document.createElement("span");
    ic.className = "svk-save-ic";
    ic.innerHTML = glyph;
    const text = document.createElement("span");
    text.className = "svk-save-title";
    text.textContent = label;
    b.append(ic, text);
    b.addEventListener("click", () => { state.menuOpen = false; sync(); onclick(); });
    saveMenu.append(b);
    return b;
  };

  const saveView = mkSaveItem("view", DOWNLOAD, () => download());
  const saveFull = mkSaveItem("full pano", FULL_ICON, () => downloadFull());
  const saveInfo = mkSaveItem("info", INFO_ICON, () => downloadMetadata());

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
    // Only a handful of those are Google's own street links; the rest are the index of
    // captures around here, which the minimap now draws.
    const linkedCount = (state.pano?.neighbours || []).filter(n => Number.isFinite(n.linkBearing)).length;
    linkChip.textContent = state.pano ? `${linkedCount} linked` : "";
    linkChip.title = state.pano
      ? `${linkedCount} street link${linkedCount === 1 ? "" : "s"}; the minimap shows the ${panoIndexEntries().length} panoramas Google has shot around here`
      : "";
    mapChip.hidden = !state.pano;
    mapChip.setAttribute("aria-pressed", state.mapEnabled ? "true" : "false");
    annChip.hidden = !state.pano;
    annChip.setAttribute("aria-pressed", state.annotations ? "true" : "false");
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
        ? (state.pano.address.join(" · ") || "Street View panorama")
        : "No panorama yet.";
    actExit.hidden = !state.inside;
    actExit.disabled = state.pending;
    alphaInput.disabled = !state.inScene || state.pending;
    const busySave = state.saving || state.fullSaving || state.metaSaving;
    actDownload.hidden = !state.pano;
    actDownload.disabled = !state.inScene || state.pending || busySave;
    actDownload.setAttribute("aria-expanded", state.menuOpen ? "true" : "false");
    saveMenu.hidden = !state.pano || !state.menuOpen || state.pending || busySave;
    saveView.disabled = !state.inScene || state.pending || busySave;
    saveFull.disabled = !state.pano || state.pending || busySave;
    saveInfo.disabled = !state.pano || state.pending || busySave;
    alphaInput.value = String(Math.round(state.alpha * 100));
    alphaText.textContent = ` ${Math.round(state.alpha * 100)}%`;

    // Heading and orientation on the left minimap header.
    const point = core.compassPoint(state.compass);
    mapHeading.textContent = `${point} ${Math.round(state.compass)}°`;
    mapFov.textContent = `fov ${Math.round(state.horizontalFov)}° · ${state.zoomFactor.toFixed(1)}×`;
    mapZoomText.textContent = `z${state.mapZoom}`;
    for (const b of mapLang.querySelectorAll("button")) {
      b.setAttribute("aria-pressed", b.dataset.lang === state.mapLang ? "true" : "false");
    }
    const showMap = state.inside && state.pano && state.mapEnabled;
    mapCard.hidden = !showMap;
    if (showMap) requestMap();
    // The walk row speaks only while an aimed point exists, and says where it is: the arrows jump
    // to a panorama that way when Google has one, and move this point when it does not.
    const walkWords = state.walk ? `target ${state.walk.offsetMeters} m ${state.walk.compassPoint}` : "";
    walkRow.hidden = !showMap || !walkWords;
    walkRow.title = "Arrows jump to the next panorama in that direction; with no imagery there they move the aimed point 5 m (Shift: 1 m) and search again";
    walkText.textContent = walkWords;
    if (state.progress) {
      progress.hidden = false;
      progressText.textContent = state.progress.text;
      progressFill.style.width = `${Math.round(state.progress.ratio * 100)}%`;
    } else {
      progress.hidden = true;
    }
  }

  /* ---- LandsD building annotations within 20 m ---- */

  let buildingReq = 0;
  // The fan's angular wedge on the minimap defines the annotation region: heading +/- the
  // live horizontal FOV / 2, so buildings labelled are exactly those inside the fan.
  function buildingsInFan() {
    if (!state.annotations || !state.pano) return [];
    const halfFov = Math.min(170, Math.max(4, state.horizontalFov / 2));
    return state.buildings.filter(b =>
      Number.isFinite(b.bearingFromPano) &&
      core.angleDifference(b.bearingFromPano, state.compass) <= halfFov
    );
  }

  function sendBuildings() {
    toPage("view-buildings", {
      buildings: state.annotations ? state.buildings : [],
      occluders: state.annotations ? state.occluders : [],
      enabled: state.annotations,
      selectedId: state.selectedBuildingId
    });
  }

  function selectBuilding(id) {
    state.selectedBuildingId = id || null;
    toPage("view-select-building", { id: state.selectedBuildingId });
    if (state.map) drawMap();
  }

  function sendRoads() {
    toPage("view-roads", {
      roads: state.annotations ? state.roads : [],
      enabled: state.annotations
    });
  }

  const roadPanelCache = new Map();
  const ROAD_PANEL_CACHE_MAX = 60;
  let roadReq = 0;

  async function loadRoads() {
    const pano = state.pano;
    if (!pano) return;
    const seq = ++roadReq;
    const key = `${pano.lat.toFixed(6)}|${pano.lng.toFixed(6)}`;
    if (roadPanelCache.has(key)) {
      const cached = roadPanelCache.get(key);
      roadPanelCache.delete(key);
      roadPanelCache.set(key, cached);
      state.roads = cached;
      sendRoads();
      return;
    }
    const result = await ask({ action: "roads", lat: pano.lat, lng: pano.lng });
    if (seq !== roadReq || state.pano?.panoId !== pano.panoId) return;
    if (result.ok) {
      state.roads = result.roads || [];
      roadPanelCache.set(key, state.roads);
      while (roadPanelCache.size > ROAD_PANEL_CACHE_MAX) {
        roadPanelCache.delete(roadPanelCache.keys().next().value);
      }
    }
    sendRoads();
  }

  const buildingPanelCache = new Map();
  const BUILDING_PANEL_CACHE_MAX = 60;

  async function loadBuildings() {
    const pano = state.pano;
    if (!pano) return;
    const seq = ++buildingReq;
    const eyeH = Number.isFinite(state.eyeHeight) ? state.eyeHeight
      : (Number.isFinite(state.groundHeight) ? state.groundHeight + 2.5 : undefined);
    const eyeBucket = Number.isFinite(eyeH) ? (Math.round(eyeH * 2) / 2).toFixed(1) : "est";
    const key = `${pano.lat.toFixed(6)}|${pano.lng.toFixed(6)}|${eyeBucket}`;
    // Revisiting a recently loaded panorama: apply immediately with zero worker/WFS round-trip.
    if (buildingPanelCache.has(key)) {
      const cached = buildingPanelCache.get(key);
      buildingPanelCache.delete(key);
      buildingPanelCache.set(key, cached);
      state.buildings = cached.buildings;
      state.occluders = cached.occluders || [];
      sendBuildings();
      drawMap();
      return;
    }
    // Keep previous labels on screen while fetching so annotations never flash empty.
    const result = await ask({
      action: "buildings", lat: pano.lat, lng: pano.lng,
      eyeHeight: Number.isFinite(state.eyeHeight) ? state.eyeHeight : undefined,
      groundHeight: Number.isFinite(state.groundHeight) ? state.groundHeight : undefined
    });
    if (seq !== buildingReq || state.pano?.panoId !== pano.panoId) return;
    if (result.ok) {
      state.buildings = result.buildings || [];
      state.occluders = result.occluders || [];
      buildingPanelCache.set(key, { buildings: state.buildings, occluders: state.occluders });
      while (buildingPanelCache.size > BUILDING_PANEL_CACHE_MAX) {
        buildingPanelCache.delete(buildingPanelCache.keys().next().value);
      }
    }
    sendBuildings();
    drawMap();
  }

  /* ---- LandsD minimap + heading tape ---- */

  let mapSeq = 0;
  let mapInFlightKey = "";
  const imageCache = new Map();

  function loadImage(dataUrl) {
    if (!imageCache.has(dataUrl)) {
      imageCache.set(dataUrl, new Promise(resolve => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => resolve(null);
        img.src = dataUrl;
      }));
      if (imageCache.size > 300) imageCache.delete(imageCache.keys().next().value);
    }
    return imageCache.get(dataUrl);
  }

  async function requestMap() {
    if (!state.pano || !state.mapEnabled || !state.inside) return;
    const key = `${state.pano.lat.toFixed(6)}|${state.pano.lng.toFixed(6)}|${state.mapZoom}|${state.mapLang}`;
    if (state.map?.key === key || mapInFlightKey === key) return;
    const seq = ++mapSeq;
    mapInFlightKey = key;
    try {
      const result = await ask({
        action: "basemap-tiles",
        lat: state.pano.lat,
        lng: state.pano.lng,
        zoom: state.mapZoom,
        width: MAP_SIZE,
        height: MAP_SIZE,
        lang: state.mapLang,
        includeLabels: true
      });
      if (seq !== mapSeq || !result.ok) return;
      state.map = { ...result, key };
      drawMap();
    } finally {
      if (seq === mapSeq) mapInFlightKey = "";
    }
  }

  function canvasContext(canvas) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const key = `${canvas.id}|${dpr}`;
    if (canvas.dataset.dprKey !== key) {
      canvas.dataset.dprKey = key;
      canvas.width = Math.round(MAP_SIZE * dpr);
      canvas.height = Math.round(MAP_SIZE * dpr);
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w: MAP_SIZE, h: MAP_SIZE };
  }

  // Bake the static basemap + label tiles into one offscreen canvas per map result, so heading
  // changes only blit a single cached bitmap instead of re-decoding/re-drawing every map tile.
  let basemapLayerCanvas = null;
  let basemapLayerFor = null;
  let basemapLayerLoadingFor = null;

  async function ensureBasemapLayer() {
    const map = state.map;
    if (!map || basemapLayerFor === map || basemapLayerLoadingFor === map) return;
    basemapLayerLoadingFor = map;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const loaded = await Promise.all(map.tiles.map(async tile => ({ tile, img: await loadImage(tile.data) })));
    basemapLayerLoadingFor = null;
    if (state.map !== map) return;
    if (!basemapLayerCanvas) basemapLayerCanvas = document.createElement("canvas");
    basemapLayerCanvas.width = Math.round(MAP_SIZE * dpr);
    basemapLayerCanvas.height = Math.round(MAP_SIZE * dpr);
    const bctx = basemapLayerCanvas.getContext("2d");
    bctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    bctx.fillStyle = "#edf2f5";
    bctx.fillRect(0, 0, MAP_SIZE, MAP_SIZE);
    const T = core.BASEMAP_TILE_SIZE;
    const w = MAP_SIZE, h = MAP_SIZE;
    const tx = tile => tile.x * T - map.cx + w / 2;
    const ty = tile => tile.y * T - map.cy + h / 2;
    for (const layer of ["basemap", "label"]) {
      for (const { tile, img } of loaded) {
        if (tile.layer === layer && img) bctx.drawImage(img, tx(tile), ty(tile), T, T);
      }
    }
    basemapLayerFor = map;
    drawMap();
  }

  // Coalesce rapid pose updates into at most one minimap repaint per animation frame.
  let mapDrawScheduled = false;
  function drawMap() {
    if (mapDrawScheduled) return;
    mapDrawScheduled = true;
    requestAnimationFrame(() => {
      mapDrawScheduled = false;
      paintMapNow();
    });
  }

  /* Google's index of pano captures for this area: every panorama its metadata lists, with the
   * street-linked ones highlighted. Clicking a dot jumps straight to that panorama, so the
   * minimap doubles as a picker over everything Google shot nearby. */
  const PANO_INDEX_MAX_METERS = 200;

  function panoIndexEntries() {
    const pano = state.pano;
    if (!pano || !Array.isArray(pano.neighbours)) return [];
    const out = [];
    const seen = new Set();
    for (const n of pano.neighbours) {
      if (!n || !n.panoId || !Number.isFinite(n.lat) || !Number.isFinite(n.lng)) continue;
      if (!Number.isFinite(n.distanceMeters) || n.distanceMeters > PANO_INDEX_MAX_METERS) continue;
      if (seen.has(n.panoId)) continue;
      seen.add(n.panoId);
      out.push(n);
    }
    return out;
  }

  function panoIndexPixel(entry) {
    const map = state.map;
    if (!map) return null;
    const at = core.mercatorTile(entry.lat, entry.lng, map.zoom);
    return [at.fx * core.BASEMAP_TILE_SIZE - map.cx + MAP_SIZE / 2, at.fy * core.BASEMAP_TILE_SIZE - map.cy + MAP_SIZE / 2];
  }

  function panoIndexHit(x, y) {
    let best = null;
    let bestDistance = 9;
    for (const entry of panoIndexEntries()) {
      const px = panoIndexPixel(entry);
      if (!px) continue;
      const distance = Math.hypot(px[0] - x, px[1] - y);
      if (distance < bestDistance) { bestDistance = distance; best = entry; }
    }
    return best;
  }

  async function jumpToIndexPano(entry) {
    if (state.pending || state.saving) return;
    state.open = true;
    busy("Loading that panorama…");
    try {
      const result = await ask({ action: "resolve", panoId: entry.panoId });
      if (!result.ok) return fail(result.error);
      await adopt(result.pano, state.compass);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }

  function paintMapNow() {
    const { ctx, w, h } = canvasContext(mapCanvas);
    ctx.clearRect(0, 0, w, h);
    const map = state.map;
    if (!map) {
      ctx.fillStyle = "#edf2f5";
      ctx.fillRect(0, 0, w, h);
      return;
    }
    if (basemapLayerFor === map && basemapLayerCanvas) {
      ctx.drawImage(basemapLayerCanvas, 0, 0, w, h);
    } else {
      ctx.fillStyle = "#edf2f5";
      ctx.fillRect(0, 0, w, h);
      ensureBasemapLayer();
      return;
    }

    const T = core.BASEMAP_TILE_SIZE;

    // Google's index of pano captures around this viewpoint: a dot for every panorama Google
    // lists for the area, the street-linked ones a little larger and fully opaque.
    for (const entry of panoIndexEntries()) {
      const px = panoIndexPixel(entry);
      if (!px) continue;
      const [x, y] = px;
      if (x < 3 || y < 3 || x > MAP_SIZE - 3 || y > MAP_SIZE - 3) continue;
      const linked = Number.isFinite(entry.linkBearing);
      ctx.beginPath();
      ctx.arc(x, y, linked ? 3.6 : 2.3, 0, Math.PI * 2);
      ctx.fillStyle = linked ? "#1a73e8" : "rgba(26, 115, 232, 0.5)";
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = "rgba(255, 255, 255, 0.85)";
      ctx.stroke();
    }

    // View cone: centred on the panorama, pointing at the live camera heading,
    // opening by the live horizontal FOV (which narrows as the 360 view zooms in).
    const cx = w / 2, cy = h / 2;
    const half = Math.min(170, Math.max(4, state.horizontalFov / 2));
    const radius = Math.min(w, h) * 0.44;
    const start = ((state.compass - half - 90) * Math.PI) / 180;
    const end = ((state.compass + half - 90) * Math.PI) / 180;
    const gradient = ctx.createRadialGradient(cx, cy, 2, cx, cy, radius);
    gradient.addColorStop(0, "rgba(0, 112, 192, 0.42)");
    gradient.addColorStop(1, "rgba(0, 112, 192, 0.08)");
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, radius, start, end);
    ctx.closePath();
    ctx.fillStyle = gradient;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = "rgba(0, 112, 192, 0.85)";
    ctx.stroke();

    // Heading centre line.
    const headingRad = ((state.compass - 90) * Math.PI) / 180;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(headingRad) * radius, cy + Math.sin(headingRad) * radius);
    ctx.setLineDash([4, 3]);
    ctx.lineWidth = 1.2;
    ctx.strokeStyle = "rgba(16, 69, 79, 0.75)";
    ctx.stroke();
    ctx.setLineDash([]);

    // The panorama you are standing in, at the centre of the minimap.
    ctx.beginPath();
    ctx.arc(cx, cy, 4.4, 0, Math.PI * 2);
    ctx.fillStyle = "#1a73e8";
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#fff";
    ctx.stroke();

    // The point you aimed at but Google has no imagery for: a ring on the line from the eye, so the
    // walk offset is readable as a distance and a bearing rather than a guess.
    if (state.walk && state.pano) {
      const at = panoIndexPixel(state.walk);
      if (at) {
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(at[0], at[1]);
        ctx.setLineDash([3, 3]);
        ctx.lineWidth = 1.4;
        ctx.strokeStyle = "rgba(230, 126, 34, 0.95)";
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.arc(at[0], at[1], 4.6, 0, Math.PI * 2);
        ctx.lineWidth = 2.2;
        ctx.strokeStyle = "#e67e22";
        ctx.stroke();
      }
    }

    // Centroids of surrounding buildings (LandsD WFS) as amber diamonds, only inside the
    // minimap's fan (heading +/- horizontal FOV / 2, within the fan's radius at this zoom).
    if (state.annotations) {
      for (const b of buildingsInFan()) {
        const at = core.mercatorTile(b.lat, b.lng, map.zoom);
        const x = at.fx * T - map.cx + w / 2;
        const y = at.fy * T - map.cy + h / 2;
        if (x < 4 || y < 4 || x > w - 4 || y > h - 4) continue;
        ctx.beginPath();
        ctx.moveTo(x, y - 3.5);
        ctx.lineTo(x + 3.5, y);
        ctx.lineTo(x, y + 3.5);
        ctx.lineTo(x - 3.5, y);
        ctx.closePath();
        ctx.fillStyle = "#b26a00";
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = "#fff";
        ctx.stroke();
      }
    }

    // Selected building: highlight its footprint polygon (fill + outline), no bounding box.
    const selected = state.selectedBuildingId && state.buildings.find(b => b.id === state.selectedBuildingId);
    if (selected && Array.isArray(selected.rings) && selected.rings.length) {
      const toPixel = ([lng, lat]) => {
        const at = core.mercatorTile(lat, lng, map.zoom);
        return [at.fx * T - map.cx + w / 2, at.fy * T - map.cy + h / 2];
      };
      for (const ring of selected.rings) {
        if (ring.length < 3) continue;
        ctx.beginPath();
        for (let i = 0; i < ring.length; i += 1) {
          const [px, py] = toPixel(ring[i]);
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.closePath();
        ctx.fillStyle = "rgba(217, 48, 37, 0.28)";
        ctx.fill();
        ctx.lineWidth = 3.2;
        ctx.strokeStyle = "rgba(255, 255, 255, 0.85)";
        ctx.stroke();
        ctx.lineWidth = 1.8;
        ctx.strokeStyle = "#d93025";
        ctx.stroke();
      }
    }

    // Pano eye point.
    ctx.beginPath();
    ctx.arc(cx, cy, 5.5, 0, Math.PI * 2);
    ctx.fillStyle = "#fff";
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = "#0070c0";
    ctx.stroke();

    // North arrow.
    const nx = w - 18, ny = 20;
    ctx.beginPath();
    ctx.moveTo(nx, ny - 9);
    ctx.lineTo(nx - 4.5, ny + 4);
    ctx.lineTo(nx, ny + 1.5);
    ctx.lineTo(nx + 4.5, ny + 4);
    ctx.closePath();
    ctx.fillStyle = "#10454f";
    ctx.fill();
    ctx.font = "bold 9px 'Segoe UI', Arial, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("N", nx, ny + 14);

    // Scale bar from the true Web Mercator ground resolution at this latitude.
    const raw = 55 * map.metresPerPixel;
    const mag = 10 ** Math.floor(Math.log10(Math.max(raw, 0.01)));
    const nice = [1, 2, 5, 10].find(v => v * mag >= raw) || 10;
    const metres = nice * mag;
    const barPx = metres / map.metresPerPixel;
    const label = metres >= 1000 ? `${metres / 1000} km` : `${metres} m`;
    ctx.fillStyle = "rgba(255, 255, 255, 0.88)";
    ctx.fillRect(7, h - 22, Math.min(barPx + 14, w - 14), 16);
    ctx.strokeStyle = "#10454f";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(12, h - 13);
    ctx.lineTo(12 + barPx, h - 13);
    ctx.moveTo(12, h - 16);
    ctx.lineTo(12, h - 10);
    ctx.moveTo(12 + barPx, h - 16);
    ctx.lineTo(12 + barPx, h - 10);
    ctx.stroke();
    ctx.fillStyle = "#10454f";
    ctx.font = "10px 'Segoe UI', Arial, sans-serif";
    ctx.textAlign = "left";
    ctx.fillText(label, 14 + barPx, h - 10);
  }

  /* ---- full-resolution panorama and metadata downloads ---- */

  function downloadFull() {
    if (!state.pano || state.pending || state.saving || state.fullSaving || state.metaSaving) return;
    busy("Downloading the full-resolution panorama…");
    state.fullSaving = true;
    state.progress = { text: "Fetching full-resolution tiles…", ratio: 0 };
    sync();
    ask({ action: "pano-full", pano: state.pano }).then(result => {
      state.fullSaving = false;
      state.progress = null;
      if (!result.ok) return fail(result.error);
      clear(`saved full panorama · ${result.width}×${result.height} · ${(result.bytes / 1048576).toFixed(1)} MB`);
    }).catch(error => {
      state.fullSaving = false;
      state.progress = null;
      fail(error instanceof Error ? error.message : String(error));
    });
  }

  function downloadMetadata() {
    if (!state.pano || state.pending || state.saving || state.fullSaving || state.metaSaving) return;
    busy("Downloading panorama metadata…");
    state.metaSaving = true;
    sync();
    ask({
      action: "pano-metadata",
      pano: state.pano,
      view: {
        compass: Math.round(state.compass * 100) / 100,
        headingCompass: core.compassPoint(state.compass),
        pitch: Math.round(state.pitch * 100) / 100,
        zoomFactor: Math.round(state.zoomFactor * 1000) / 1000,
        horizontalFov: Math.round(state.horizontalFov * 10) / 10,
        verticalFov: Math.round(state.verticalFov * 10) / 10,
        inside360View: state.inside
      },
      basemap: {
        provider: core.BASEMAP_ATTRIBUTION,
        zoom: state.mapZoom,
        lang: state.mapLang,
        includeLabels: true
      },
      buildings: state.buildings
    }).then(result => {
      state.metaSaving = false;
      if (!result.ok) return fail(result.error);
      clear(`saved metadata · ${result.filename}`);
    }).catch(error => {
      state.metaSaving = false;
      fail(error instanceof Error ? error.message : String(error));
    });
  }

  chrome.runtime.onMessage.addListener(message => {
    if (message?.channel !== "open3dhk-sv-worker" || message.type !== "pano-progress") return;
    if (!state.fullSaving) return;
    if (message.phase === "tiles") {
      const ratio = message.total ? message.done / message.total : 0;
      state.progress = {
        text: `Fetching full panorama · ${message.done}/${message.total} tiles (${Math.round(ratio * 100)}%)`,
        ratio: ratio * 0.9
      };
    } else if (message.phase === "encode") {
      state.progress = { text: "Stitching and encoding full panorama…", ratio: 0.95 };
    }
    sync();
  });

  let noteTimer = null;
  let histSig = "";

  function busy(message) {
    state.error = null;
    state.note = message;
    state.pending = true;
    state.menuOpen = false;
    sync();
  }

  function fail(message) {
    state.error = message;
    state.note = "";
    state.pending = false;
    state.saving = false;
    state.fullSaving = false;
    state.metaSaving = false;
    state.progress = null;
    state.menuOpen = false;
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
    state.menuOpen = false;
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

  // Only the newest search may land: two point-to-go requests can be in flight at once, and the
  // older one answering later would teleport the view back to the place that was just superseded.
  let resolveSeq = 0;

  async function resolve(lat, lng, compass, label) {
    state.open = true;
    state.search = label || null;
    const seq = ++resolveSeq;
    busy("Asking Google for imagery…");
    try {
      const result = await ask({ action: "resolve", lat, lng, radius: 60 });
      if (seq !== resolveSeq) return;
      if (!result.ok) { fail(state.search ? `${state.search} · ${result.error}` : result.error); return; }
      if (state.inside && state.pano && result.pano.panoId === state.pano.panoId) {
        // Google answered with the panorama you are already standing in, so there is no imagery at
        // the place that was aimed at. Keep the target and its pin - the walk continues from it -
        // instead of re-downloading the same image and snapping the camera back.
        clear("");
        return;
      }
      state.walk = null;
      toPage("walk-clear", {});
      await adopt(result.pano, compass);
    } catch (error) {
      if (seq !== resolveSeq) return;
      // Anything unexpected must still end the busy state, or the icon spins forever.
      fail(error instanceof Error ? error.message : String(error));
    } finally {
      if (seq === resolveSeq) state.search = null;
    }
  }

  async function adopt(pano, compass) {
    state.pano = pano;
    state.eyeHeight = Number.isFinite(pano.elevation) ? pano.elevation + 2.5 : null;
    state.groundHeight = Number.isFinite(pano.elevation) ? pano.elevation : null;
    loadBuildings();
    loadRoads();
    // While already inside the view, a new image replaces the old one in place: the page world
    // keeps the camera's heading, pitch and zoom, so the panel must not reset them here.
    if (!state.inside) {
      state.compass = Number.isFinite(compass)
        ? core.normalizeHeading(compass)
        : (pano.lookBackHeading ?? pano.poseHeading);
      state.pitch = 0;
    }
    state.bytes = null;
    busy("Fetching the 360 image…");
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
    if (state.inside || !state.inScene || state.pending) return;
    toPage("view-enter", { compass: state.compass, pitch: state.pitch });
    state.open = false;
    sync();
  }

  // Exit is also clear: leave the 360 view, remove the panorama from the map, and hide its info.
  function clearPano() {
    toPage("view-remove", {});
    state.inScene = false;
    state.inside = false;
    state.pano = null;
    state.bytes = null;
    state.map = null;
    state.buildings = [];
    state.occluders = [];
    state.roads = [];
    state.selectedBuildingId = null;
    state.eyeHeight = null;
    state.groundHeight = null;
    state.open = false;
    state.menuOpen = false;
    state.note = "";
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
      state.eyeHeight = Number.isFinite(message.eyeHeight) ? message.eyeHeight : state.eyeHeight;
      state.groundHeight = Number.isFinite(message.groundHeight) ? message.groundHeight : state.groundHeight;
      loadBuildings();
      sendRoads();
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
      if (state.pano && message.panoId === state.pano.panoId) {
        state.eyeHeight = Number.isFinite(message.eyeHeight) ? message.eyeHeight : state.eyeHeight;
        state.groundHeight = Number.isFinite(message.groundHeight) ? message.groundHeight : state.groundHeight;
        loadBuildings();
      }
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
    else if (message.type === "ground-picked") {
      // Point-to-go: the spot aimed at in the photo (or walked to with the arrow keys) decides
      // where the next panorama is searched for, and the compass you were looking at is kept.
      resolve(message.lat, message.lng, message.compass);
    }
    else if (message.type === "walk-state") {
      state.walk = message.active ? { lat: message.lat, lng: message.lng, offsetMeters: message.offsetMeters, compassPoint: message.compassPoint } : null;
      if (state.map) drawMap();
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
      if (Number.isFinite(message.horizontalFov)) state.horizontalFov = message.horizontalFov;
      if (Number.isFinite(message.verticalFov)) state.verticalFov = message.verticalFov;
    }
    else if (message.type === "view-select-building") {
      state.selectedBuildingId = message.id || null;
      if (state.map) drawMap();
    }
    else if (message.type === "view-pose") {
      if (Number.isFinite(message.compass)) state.compass = core.normalizeHeading(message.compass);
      if (Number.isFinite(message.pitch)) state.pitch = message.pitch;
      if (Number.isFinite(message.horizontalFov)) state.horizontalFov = message.horizontalFov;
      if (Number.isFinite(message.verticalFov)) state.verticalFov = message.verticalFov;
      if (Number.isFinite(message.zoom)) state.zoomFactor = message.zoom;
      if (state.map) drawMap();
    }
    else if (message.type === "view-left" || message.type === "view-removed") {
      state.inside = false;
      state.open = false;
      state.menuOpen = false;
      if (message.type === "view-removed") {
        state.inScene = false;
        state.pano = null;
        state.map = null;
      }
    }
    else return;
    sync();
  });

  toPage("ping", {});
  sync();
})();