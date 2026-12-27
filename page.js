/* Runs in the page's own world so it can reach window.cesiumViewer.
 * The panorama is never a shape in the scene: it is rendered as a perspective view from the
 * pano's eye point (Street View style), in a WebGL canvas that sits right above Cesium's canvas
 * and follows the same camera, with CSS opacity blending it over the mesh.
 * Everything was measured against the live Open3DHK site: the branding splash keeps pointer
 * events, the depth buffer can lag the camera, and a camera turn can end in a click that the
 * user never meant. */
(() => {
  "use strict";

  const channel = "open3dhk-sv-keyless-v1";
  const core = globalThis.SVCore;
  if (window.__open3dhkSvKeyless) return;
  window.__open3dhkSvKeyless = true;

  const EYE_FALLBACK = 2.5;
  const ALIGN_HEADINGS = [0, 90, 180, 270];
  const ALIGN_STEP = 3;
  const ALIGN_WIDTH = 96;

  const LENS_VERTEX = "attribute vec2 corner; varying vec2 p; void main() { p = corner; gl_Position = vec4(corner, 0.0, 1.0); }";
  const LENS_FRAGMENT = [
    "precision highp float;",
    "varying vec2 p;",
    "uniform sampler2D tex;",
    "uniform vec2 tanHalf;",
    "uniform float heading;",
    "uniform float pitch;",
    "uniform float pose;",
    "uniform float pitchBias;",
    "const float PI = 3.141592653589793;",
    "void main() {",
    "  float ch = cos(heading), sh = sin(heading);",
    "  float cp = cos(pitch), sp = sin(pitch);",
    "  vec3 fwd = vec3(sh * cp, ch * cp, sp);",
    "  vec3 right = vec3(ch, -sh, 0.0);",
    "  vec3 up = vec3(-sh * sp, -ch * sp, cp);",
    "  vec3 d = normalize(fwd + right * (p.x * tanHalf.x) + up * (p.y * tanHalf.y));",
    "  float compass = atan(d.x, d.y);",
    "  float elev = asin(clamp(d.z, -1.0, 1.0));",
    // Measured law: equirect column x faces compass pose + x - 180, row 0 is the zenith.
    "  float u = fract((compass - pose + PI) / (2.0 * PI));",
    // pitchBias registers the pano's own horizon to the mesh horizon, so tilting stays aligned.
    "  float v = clamp(0.5 - (elev - pitchBias) / PI, 0.0, 1.0);",
    "  gl_FragColor = vec4(texture2D(tex, vec2(u, v)).rgb, 1.0);",
    "}"
  ].join("\n");

  let viewer;
  let hooked;
  let view;
  let viewLoading = false;
  let pendingEnter = null;
  let lens;
  let labelsHost;
  let hl3dCanvas;
  let hlState = null;
  let roadEls = new Map();
  let roadSignature = "";
  let roadSorted = [];
  let roadState = new Map();
  // Street names are painted flat on the road, like Google Street View. They live in a small CSS
  // 3D scene whose axes are east / south / up and whose units are 100 px per metre, so the
  // browser's own perspective projection reproduces the lens foreshortening exactly.
  const GROUND_SCALE = 100;
  // Flat paint foreshortens by stand/distance, so a fixed metre size reads as a sliver beyond
  // ~15 m. Size each run from its own distance instead: one character projects ~ROAD_CHAR_PX wide,
  // and the glyph is stretched along the road-normal so the foreshortened result stays readable.
  const ROAD_CHAR_PX = 62;
  const ROAD_NEAR_M = 6;
  const ROAD_FAR_M = 26;
  let groundHost;
  let groundScene;
  let labelEls = new Map();
  let labelSignature = "";
  let labelSorted = [];
  let gl;
  let lensGL;
  let ballsHost;
  let look = null;
  let lookTap = null;   // the look gesture that ended without turning the pano, i.e. a pointing click
  let aimTimer = null;  // the pending aim, held back long enough to tell a single click from a double
  let walkTarget = null; // the place we are trying to reach when Google has no imagery there
  let walkHost = null;
  let walkEl = null;
  let sweeping = false;
  let savedControls = null;
  let armed = false;
  let pickOnce = false;
  let pickListener;
  let pressPoint;
  let readyTimer;
  let announcedReady = null;
  let savedCursorCanvas;
  let savedCursor;

  function emit(type, payload = {}) {
    window.postMessage({ channel, source: "map", type, ...payload }, window.location.origin);
  }

  function fail(error) {
    emit("error", { error: error instanceof Error ? error.message : "Map integration failed." });
  }

  function cesium() {
    return window.Cesium;
  }

  function attach() {
    const C = cesium();
    const next = window.cesiumViewer;
    if (!C || !next?.scene?.canvas || next.isDestroyed?.()) return false;
    if (viewer === next) return true;
    if (viewer && view) destroyView();
    viewer = next;
    try {
      ensureLens();
    } catch {
      /* no WebGL for the lens: picking still works */
    }
    if (hooked !== next) {
      hooked = next;
      next.scene.postRender.addEventListener(paintLens);
    }
    setPicking(armed);
    watchSiteTags();
    syncSiteTags();
    return true;
  }

  function announceReady() {
    const ready = attach();
    if (announcedReady === ready) return ready;
    announcedReady = ready;
    emit("ready", { ready });
    return ready;
  }

  function canvasPoint(clientX, clientY) {
    if (!viewer || viewer.isDestroyed?.()) return null;
    const C = cesium();
    const rect = viewer.scene.canvas.getBoundingClientRect();
    return new C.Cartesian2(clientX - rect.left, clientY - rect.top);
  }

  function gapMetres(one, two) {
    const C = cesium();
    const a = C.Cartographic.fromCartesian(one);
    const b = C.Cartographic.fromCartesian(two);
    const lat = C.Math.toDegrees(a.latitude) - C.Math.toDegrees(b.latitude);
    const lng = C.Math.toDegrees(a.longitude) - C.Math.toDegrees(b.longitude);
    const mid = C.Math.toDegrees((a.latitude + b.latitude) / 2);
    return Math.hypot(lat * 111320, lng * 111320 * Math.cos(C.Math.toRadians(mid)));
  }

  function pickGround(position) {
    const C = cesium();
    const byDepth = () => {
      if (!viewer.scene.pickPositionSupported) return null;
      try {
        return viewer.scene.pickPosition(position) || null;
      } catch {
        return null;
      }
    };
    const ray = viewer.camera.getPickRay(position);
    let byRay = null;
    try {
      byRay = ray ? viewer.scene.globe.pick(ray, viewer.scene) : null;
    } catch {
      byRay = null;
    }
    const depth = byDepth();
    if (!depth) return byRay;
    if (!byRay) return depth;
    if (gapMetres(depth, byRay) <= 30) return depth;
    // The buffer still shows an older camera, most often because the page is hidden
    // and nothing is drawing. Force a frame and read it again.
    try {
      viewer.render();
    } catch {
      /* no WebGL context to draw with */
    }
    const fresh = byDepth();
    if (fresh && gapMetres(fresh, byRay) <= 500) return fresh;
    return byRay;
  }

  function pickAt(clientX, clientY) {
    if (!attach()) throw new Error("Open3DHK's Cesium viewer is not ready.");
    const C = cesium();
    const position = canvasPoint(clientX, clientY);
    if (!position) return false;
    const world = pickGround(position);
    if (!world) {
      emit("error", { error: "Click a visible map surface, not the sky." });
      return false;
    }
    const where = C.Cartographic.fromCartesian(world);
    emit("picked", {
      lat: C.Math.toDegrees(where.latitude),
      lng: C.Math.toDegrees(where.longitude),
      height: where.height
    });
    return true;
  }

  // The icon and its popover are part of the extension, so a click on them must never be
  // read as a mesh pick.
  const OWN_UI = new Set(["svk-panel", "svk-icon", "svk-pop", "svk-tip", "svk-balls"]);
  function belongsToPanel(event) {
    const path = event.composedPath ? event.composedPath() : [];
    return path.some(node => OWN_UI.has(node?.id));
  }

  function onPointer(event) {
    if (!armed) return;
    if (event.type === "pointerdown") {
      pressPoint = event.button === 0 ? { x: event.clientX, y: event.clientY, at: Date.now() } : null;
      return;
    }
    if (event.type !== "click" || event.button !== 0) return;
    const start = pressPoint;
    pressPoint = null;
    if (!start) return;
    if (Math.abs(event.clientX - start.x) > 6 || Math.abs(event.clientY - start.y) > 6) return;
    if (Date.now() - start.at > 2000) return;
    if (belongsToPanel(event)) return;
    try {
      const picked = pickAt(event.clientX, event.clientY);
      // The icon only asks for one pick, so listening stops as soon as it is used.
      if (picked && pickOnce) {
        setPicking(false);
        emit("picking", { enabled: false });
      }
    } catch (error) {
      fail(error);
    }
  }

  /* ---- the site's floating feature tag stays out of our view ---- */

  // Open3DHK shows its own info card ("… VIEW IN GEOINFO MAP") for picked features. While we are
  // pointing or standing inside the 360 view that card floats over the panorama, so it is hidden
  // for the duration and put back exactly as it was when we leave. A MutationObserver re-hides it
  // if the site re-opens or re-styles it mid-view.
  const hiddenTags = new Map();
  let tagObserver = null;
  let tagScanPending = false;

  const tagActive = () => Boolean(armed || view?.entered);

  function findTagRoots() {
    const roots = [];
    const snap = document.evaluate("//*[text()[contains(., 'GEOINFO MAP')]]", document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    for (let i = 0; i < snap.snapshotLength; i += 1) {
      let node = snap.snapshotItem(i);
      let root = null;
      while (node && node !== document.body) {
        const cs = getComputedStyle(node);
        const r = node.getBoundingClientRect();
        const card = (cs.position === "absolute" || cs.position === "fixed"
          || (cs.backgroundColor === "rgb(255, 255, 255)" && parseFloat(cs.borderRadius) > 0));
        if (card && r.width >= 120 && r.width <= 820 && r.height <= 680) root = node;
        node = node.parentElement;
      }
      if (root && !roots.includes(root)) roots.push(root);
    }
    return roots;
  }

  function hideSiteTags() {
    for (const root of findTagRoots()) {
      if (hiddenTags.has(root)) continue;
      hiddenTags.set(root, root.style.display);
      root.style.display = "none";
    }
  }

  function restoreSiteTags() {
    for (const [root, display] of hiddenTags) root.style.display = display;
    hiddenTags.clear();
  }

  function syncSiteTags() {
    if (tagActive()) hideSiteTags();
    else restoreSiteTags();
  }

  function watchSiteTags() {
    if (tagObserver || !document.body) return;
    tagObserver = new MutationObserver(() => {
      if (!tagActive() || tagScanPending) return;
      tagScanPending = true;
      setTimeout(() => {
        tagScanPending = false;
        if (tagActive()) hideSiteTags();
      }, 80);
    });
    tagObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "class", "hidden"] });
  }

  function setPicking(enabled, once = true) {
    armed = Boolean(enabled);
    pickOnce = armed && once !== false;
    // While armed, guard.js relays map pointer events here and stops them before the site's
    // own listeners see them, so the site does not pick the feature under the click as well.
    window.__svkPickArmed = armed;
    window.__svkPickRelay = armed ? onPointer : null;
    if (pickListener) {
      window.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("click", onPointer, true);
      pickListener = null;
    }
    if (savedCursorCanvas) {
      savedCursorCanvas.style.cursor = savedCursor || "";
      savedCursorCanvas = undefined;
    }
    pressPoint = null;
    syncSiteTags();
    if (!armed) return;
    pickListener = onPointer;
    // Capture phase, because the splash layer would otherwise swallow the event. The press is
    // read from pointerdown: Cesium cancels it at the canvas, which stops the browser from
    // emitting the compatibility mousedown altogether. pointerdown itself still arrives.
    window.addEventListener("pointerdown", pickListener, true);
    window.addEventListener("click", pickListener, true);
    if (viewer?.scene?.canvas) {
      savedCursorCanvas = viewer.scene.canvas;
      savedCursor = savedCursorCanvas.style.cursor;
      savedCursorCanvas.style.cursor = "crosshair";
      document.body.style.cursor = "crosshair";
    }
    syncSiteTags();
  }

  /* ---- the lens: a perspective render of the equirect, on top of Cesium's canvas ---- */

  function ensureLens() {
    const target = viewer.scene.canvas;
    const host = target.parentElement;
    if (lens && lens.parentElement === host && labelsHost?.parentElement === host && hl3dCanvas?.parentElement === host && groundHost?.parentElement === host && gl && !gl.isContextLost()) return;
    if (lens?.parentElement) lens.remove();
    if (hl3dCanvas?.parentElement) hl3dCanvas.remove();
    hlState = null;
    if (groundHost?.parentElement) groundHost.remove();
    lens = document.createElement("canvas");
    lens.id = "svk-lens";
    lens.style.cssText = "position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;display:none;";
    host.insertBefore(lens, target.nextSibling);
    labelsHost = document.createElement("div");
    labelEls = new Map();
    labelSignature = "";
    labelsHost.id = "svk-labels";
    labelsHost.style.cssText = "position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;display:none;overflow:hidden;";
    labelsHost.addEventListener("click", event => {
      event.stopPropagation();
      const el = event.target.closest?.(".svk-bldg");
      const id = el ? el.dataset.id : null;
      setSelectedBuilding(id);
      emit("view-select-building", { id });
    });
    host.insertBefore(labelsHost, lens.nextSibling);
    hl3dCanvas = document.createElement("canvas");
    hl3dCanvas.setAttribute("id", "svk-outline");
    hl3dCanvas.style.cssText = "position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;display:none;";
    host.insertBefore(hl3dCanvas, labelsHost);
    roadEls = new Map();
    roadSignature = "";
    // The 3D ground scene: one container carries the lens perspective, one scene node carries
    // the camera matrix, and every street name is a flat quad inside it.
    groundHost = document.createElement("div");
    groundHost.id = "svk-ground";
    groundHost.style.cssText = "position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;display:none;overflow:hidden;";
    groundScene = document.createElement("div");
    groundScene.id = "svk-ground-scene";
    groundScene.style.cssText = "position:absolute;left:50%;top:50%;width:0;height:0;transform-style:preserve-3d;";
    groundHost.append(groundScene);
    host.insertBefore(groundHost, labelsHost);
    gl = lens.getContext("webgl2", { alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: true })
      || lens.getContext("webgl", { alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: true });
    if (!gl) throw new Error("WebGL is unavailable for the 360 view.");
    initLensGL();
    if (view?.canvas) view.texture = uploadTexture(view.canvas);
  }

  function initLensGL() {
    const compile = (type, source) => {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) || "Shader failed.");
      return shader;
    };
    const program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, LENS_VERTEX));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, LENS_FRAGMENT));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) || "Program link failed.");
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const corner = gl.getAttribLocation(program, "corner");
    gl.enableVertexAttribArray(corner);
    gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
    lensGL = {
      program,
      tanHalf: gl.getUniformLocation(program, "tanHalf"),
      heading: gl.getUniformLocation(program, "heading"),
      pitch: gl.getUniformLocation(program, "pitch"),
      pose: gl.getUniformLocation(program, "pose"),
      pitchBias: gl.getUniformLocation(program, "pitchBias"),
      sampler: gl.getUniformLocation(program, "tex")
    };
  }

  function uploadTexture(canvas) {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  function lensTan(fov, aspect) {
    if (aspect >= 1) return [Math.tan(fov / 2), Math.tan(fov / 2) / aspect];
    return [Math.tan(fov / 2) * aspect, Math.tan(fov / 2)];
  }

  // While inside, the extension owns the camera. Open3DHK runs its own intro flight and can
  // start a fly-to when its tiles finish streaming — exactly during the alignment tile-wait —
  // which would otherwise drag the eye point off the street and turn the lens to the sky. Any
  // drift from the pose we last set is snapped back; our own drag (look) and the alignment
  // sweep (sweeping) are exempt so they are not fought.
  function guardCamera() {
    if (sweeping || look || !view?.want || !viewer) return;
    const C = cesium();
    const camera = viewer.camera;
    const eye = C.Cartesian3.fromDegrees(view.lng, view.lat, view.height);
    const want = view.want;
    const drift = C.Cartesian3.distance(camera.positionWC, eye) > 0.5
      || Math.abs(camera.heading - want.heading) > 1e-3
      || Math.abs(camera.pitch - want.pitch) > 1e-3
      || (Number.isFinite(camera.frustum?.fov) && Math.abs(camera.frustum.fov - want.fov) > 1e-4);
    if (!drift) return;
    camera.cancelFlight?.();
    camera.setView({ destination: eye, orientation: { heading: want.heading, pitch: want.pitch, roll: 0 } });
    if (Number.isFinite(camera.frustum?.fov)) camera.frustum.fov = want.fov;
    viewer.scene.requestRender();
  }

  // The minimap fan follows the live camera heading and zoom. postRender can fire at 60 Hz,
  // so only send a pose message when the view actually changed (or every 500 ms as a heartbeat).
  let lastPose = null;
  let lastPoseAt = 0;
  function emitPose() {
    if (!view?.entered || !viewer) return;
    const now = performance.now();
    const C = cesium();
    const camera = viewer.camera;
    const compass = core.normalizeHeading(C.Math.toDegrees(camera.heading));
    const pitch = C.Math.toDegrees(camera.pitch);
    const fov = Number.isFinite(camera.frustum?.fov) ? camera.frustum.fov : Math.PI / 3;
    const aspect = (lens?.width || viewer.scene.canvas.width) / Math.max(1, lens?.height || viewer.scene.canvas.height);
    const angles = core.fovDegrees(fov, aspect);
    const zoom = view.zoom || 1;
    const changed = !lastPose
      || core.angleDifference(compass, lastPose.compass) > 0.25
      || Math.abs(pitch - lastPose.pitch) > 0.25
      || Math.abs(angles.horizontal - lastPose.horizontalFov) > 0.2
      || Math.abs(zoom - lastPose.zoom) > 0.005
      || now - lastPoseAt > 500;
    if (!changed) return;
    lastPose = { compass, pitch, horizontalFov: angles.horizontal, verticalFov: angles.vertical, zoom };
    lastPoseAt = now;
    emit("view-pose", {
      compass, pitch, zoom,
      horizontalFov: angles.horizontal,
      verticalFov: angles.vertical,
      fovRad: fov
    });
  }

  function paintLens() {
    if (!view || !view.entered || !gl || !lens || !view.texture || gl.isContextLost()) return;
    guardCamera();
    const canvas = viewer.scene.canvas;
    if (lens.width !== canvas.width || lens.height !== canvas.height) {
      lens.width = canvas.width;
      lens.height = canvas.height;
    }
    if (!lens.width || !lens.height) return;
    const fov = Number.isFinite(viewer.camera.frustum?.fov) ? viewer.camera.frustum.fov : Math.PI / 3;
    const [tanH, tanV] = lensTan(fov, lens.width / lens.height);
    gl.viewport(0, 0, lens.width, lens.height);
    gl.useProgram(lensGL.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, view.texture);
    gl.uniform1i(lensGL.sampler, 0);
    gl.uniform2f(lensGL.tanHalf, tanH, tanV);
    gl.uniform1f(lensGL.heading, viewer.camera.heading);
    gl.uniform1f(lensGL.pitch, viewer.camera.pitch);
    gl.uniform1f(lensGL.pose, ((view.poseHeading + view.alignOffset) * Math.PI) / 180);
    gl.uniform1f(lensGL.pitchBias, ((view.alignPitch || 0) * Math.PI) / 180);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    placeBalls();
    placeWalkPin();
    updateGroundCamera();
    placeRoadLabels();
    placeLabels();
    placeOutline();
    emitPose();
  }

  /* ---- floating building centroid labels (LandsD WFS, within 20 m) ---- */

  function setBuildings(message) {
    if (!view) return;
    view.buildings = Array.isArray(message.buildings) ? message.buildings : [];
    view.occluders = Array.isArray(message.occluders) && message.occluders.length ? message.occluders : null;
    view.buildingsEnabled = message.enabled !== false;
    view.selectedBuildingId = message.selectedId || null;
    // The visibility test ran with the eye anchored to the LandsD (mPD) datum; every height that
    // meets a building prism or an occluder volume has to use that same eye, so carry the resolved
    // value back and shift Cesium's ellipsoid samples by the difference.
    const withEye = view.buildings.find(b => Number.isFinite(b.eyeHeightMpd));
    view.eyeMpd = withEye ? withEye.eyeHeightMpd : null;
    view.datumShift = Number.isFinite(view.eyeMpd) && Number.isFinite(view.height) ? view.eyeMpd - view.height : 0;
    labelSorted = [...view.buildings].sort((a, c) => (a.distanceMeters || 0) - (c.distanceMeters || 0));
    if (!labelsHost || !labelsHost.parentElement) return;
    const sig = view.buildings.map(b => b.id).join(",");
    // Rebuild DOM only when the visible building set changes; pose updates reuse existing nodes.
    if (sig !== labelSignature || labelsHost.childElementCount !== view.buildings.length) {
      labelSignature = sig;
      labelEls = new Map();
      labelsHost.textContent = "";
      for (const b of view.buildings) {
        const el = document.createElement("div");
        el.className = "svk-bldg";
        el.dataset.id = b.id;
        const dot = document.createElement("span");
        dot.className = "svk-bldg-dot";
        const card = document.createElement("div");
        card.className = "svk-bldg-card";
        const tc = document.createElement("div");
        tc.className = "svk-bldg-tc";
        tc.textContent = b.nameTC;
        const en = document.createElement("div");
        en.className = "svk-bldg-en";
        en.textContent = b.nameEN;
        card.append(tc, en);
        el.append(dot, card);
        labelsHost.append(el);
        labelEls.set(b.id, el);
      }
    }
    for (const b of view.buildings) {
      const el = labelEls.get(b.id);
      if (!el) continue;
      const detail = [
        `${b.nameTC} / ${b.nameEN}`,
        `${b.distanceMeters.toFixed(1)} m from viewpoint`,
        Number.isFinite(b.topHeight) ? `${b.topHeight} m tall` : null,
        Number.isFinite(b.storeys) ? `${b.storeys} storeys` : null
      ].filter(Boolean).join(" · ");
      if (el.title !== detail) el.title = detail;
    }
    setSelectedBuilding(view.selectedBuildingId);
    placeLabels();
    placeOutline();
  }

  function setSelectedBuilding(id) {
    if (!view) return;
    view.selectedBuildingId = id || null;
    if (labelsHost) {
      for (const el of labelsHost.children) {
        el.classList.toggle("selected", el.dataset.id === view.selectedBuildingId);
      }
    }
    placeOutline();
  }

  /* ---- selected-building 3D polygon outline on the pano image ---- */

  /* Eye elevation and terrain samples in the LandsD datum that building BaseHeight/TopHeight use.
   * Without a resolved eye these degrade to Cesium's own numbers, as before. */
  function datumShift() {
    return Number.isFinite(view?.datumShift) ? view.datumShift : 0;
  }

  function eyeLevel() {
    return (Number.isFinite(view?.height) ? view.height : 0) + datumShift();
  }

  function toCameraSpace(dx, dy, dz, basis) {
    const dot = v => v[0] * dx + v[1] * dy + v[2] * dz;
    return [dot(basis.right), dot(basis.up), dot(basis.fwd)];
  }

  // Clip a 3D segment in camera space against the near plane cz >= near (no wrap-around).
  function clipSegNear(a, b, near) {
    if (a[2] < near && b[2] < near) return null;
    if (a[2] >= near && b[2] >= near) return [a, b];
    const t = (near - a[2]) / (b[2] - a[2]);
    const m = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), near];
    return a[2] < near ? [m, b] : [a, m];
  }

  function clipPolyNear(pts, near) {
    const out = [];
    for (let i = 0; i < pts.length; i += 1) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      const aIn = a[2] >= near, bIn = b[2] >= near;
      if (aIn) out.push(a);
      if (aIn !== bIn) {
        const t = (near - a[2]) / (b[2] - a[2]);
        out.push([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), near]);
      }
    }
    return out.length >= 3 ? out : [];
  }

  // Offset a closed metric polygon ring outward by `offset` metres (miter corners clamped so
  // sharp angles never shoot long spikes). Winding sign determines which side is outside.
  function bufferRingMetric(pts, offset) {
    const n = pts.length;
    if (n < 3) return pts;
    let area2 = 0;
    for (let i = 0; i < n; i += 1) {
      const a = pts[i], b = pts[(i + 1) % n];
      area2 += a[0] * b[1] - b[0] * a[1];
    }
    const sign = area2 >= 0 ? 1 : -1;
    const normals = [];
    for (let i = 0; i < n; i += 1) {
      const a = pts[i], b = pts[(i + 1) % n];
      const dx = b[0] - a[0], dy = b[1] - a[1];
      const len = Math.hypot(dx, dy) || 1;
      normals.push([(sign * dy) / len, (-sign * dx) / len]);
    }
    const out = [];
    for (let i = 0; i < n; i += 1) {
      const prev = normals[(i - 1 + n) % n], cur = normals[i];
      let mx = prev[0] + cur[0], my = prev[1] + cur[1];
      const ml = Math.hypot(mx, my);
      if (ml < 1e-6) { mx = cur[0]; my = cur[1]; } else { mx /= ml; my /= ml; }
      const cosHalf = mx * cur[0] + my * cur[1];
      const scale = 1 / Math.max(0.45, cosHalf);
      out.push([pts[i][0] + mx * offset * scale, pts[i][1] + my * offset * scale]);
    }
    return out;
  }

  /* ---- Selected building highlight on the pano (WebGL 3D prisms with depth occlusion) ----
   * Pass 1 renders every nearby building block's real 3D volume into the depth buffer with color
   * writes off. Pass 2 draws only the clicked building's buffered prisms at uniform 35% red with
   * depth testing, so adjoining buildings' actual heights and footprints block occluded parts. */

  const HIGHLIGHT_BUFFER_M = 2;
  const HL_ALPHA = 0.35;
  const HL_VERT = [
    "attribute vec3 aPos;",
    "uniform vec3 uRight, uUp, uFwd;",
    "uniform vec2 uTanHalf;",
    "void main() {",
    "  float cx = dot(aPos, uRight);",
    "  float cy = dot(aPos, uUp);",
    "  float cz = dot(aPos, uFwd);",
    "  const float n = 0.5, f = 2000.0;",
    "  float zClip = ((f + n) / (f - n)) * cz - (2.0 * f * n) / (f - n);",
    "  gl_Position = vec4(cx / uTanHalf.x, cy / uTanHalf.y, zClip, cz);",
    "}"
  ].join("\n");
  const HL_FRAG = "precision mediump float; uniform vec4 uColor; void main() { gl_FragColor = uColor; }";

  function initHlGL() {
    if (hlState && hlState.ctxCanvas === hl3dCanvas && hlState.gl && !hlState.gl.isContextLost()) return hlState;
    if (!hl3dCanvas) return null;
    const g = hl3dCanvas.getContext("webgl", {
      alpha: true, premultipliedAlpha: true, depth: true, antialias: true, preserveDrawingBuffer: true
    });
    if (!g) return null;
    const compile = (type, src) => {
      const sh = g.createShader(type);
      g.shaderSource(sh, src);
      g.compileShader(sh);
      if (!g.getShaderParameter(sh, g.COMPILE_STATUS)) throw new Error(g.getShaderInfoLog(sh) || "Highlight shader failed.");
      return sh;
    };
    const prog = g.createProgram();
    g.attachShader(prog, compile(g.VERTEX_SHADER, HL_VERT));
    g.attachShader(prog, compile(g.FRAGMENT_SHADER, HL_FRAG));
    g.linkProgram(prog);
    if (!g.getProgramParameter(prog, g.LINK_STATUS)) throw new Error(g.getProgramInfoLog(prog) || "Highlight link failed.");
    hlState = {
      ctxCanvas: hl3dCanvas,
      gl: g,
      prog,
      loc: {
        aPos: g.getAttribLocation(prog, "aPos"),
        uRight: g.getUniformLocation(prog, "uRight"),
        uUp: g.getUniformLocation(prog, "uUp"),
        uFwd: g.getUniformLocation(prog, "uFwd"),
        uTanHalf: g.getUniformLocation(prog, "uTanHalf"),
        uColor: g.getUniformLocation(prog, "uColor")
      },
      occBuf: g.createBuffer(),
      hlBuf: g.createBuffer(),
      occVerts: 0,
      hlVerts: 0,
      occSrc: undefined,
      hlSrc: undefined,
      eyeKey: ""
    };
    return hlState;
  }

  // Build closed prism triangle soup in local metric coordinates (east, north, dz from eye).
  // bufferM > 0 buffers footprint rings outward; bufferM = 0 uses exact footprint polygons.
  function buildPrismVerts(shapesList, bufferM, scaleX, eyeZ, fallbackBase) {
    const out = [];
    const tri = (a, b, c) => { out.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]); };
    for (const shape of shapesList) {
      if (!shape || !Array.isArray(shape.rings)) continue;
      const base = Number.isFinite(shape.baseHeight) ? shape.baseHeight : fallbackBase;
      const topRaw = shape.topHeight;
      const top = Number.isFinite(topRaw) ? Math.max(topRaw, base + 2) : base + 12;
      for (const rawRing of shape.rings) {
        if (!Array.isArray(rawRing) || rawRing.length < 4) continue;
        const closed = rawRing[0][0] === rawRing[rawRing.length - 1][0] &&
          rawRing[0][1] === rawRing[rawRing.length - 1][1];
        let ring = closed ? rawRing.slice(0, -1) : rawRing.slice();
        if (ring.length > 140) {
          const stride = ring.length / 120;
          ring = ring.filter((_, i) => i % stride < 1);
        }
        const metric = ring.map(([lng, lat]) => [(lng - view.lng) * scaleX, (lat - view.lat) * 111320]);
        if (metric.length < 3) continue;
        const pts = bufferM > 0 ? bufferRingMetric(metric, bufferM) : metric;
        const n = pts.length;
        const zb = base - eyeZ, zt = top - eyeZ;
        let mx = 0, my = 0;
        for (const p of pts) { mx += p[0]; my += p[1]; }
        mx /= n; my /= n;
        const cBot = [mx, my, zb], cTop = [mx, my, zt];
        for (let i = 0; i < n; i += 1) {
          const j = (i + 1) % n;
          const b0 = [pts[i][0], pts[i][1], zb], b1 = [pts[j][0], pts[j][1], zb];
          const t0 = [pts[i][0], pts[i][1], zt], t1 = [pts[j][0], pts[j][1], zt];
          tri(b0, b1, t1); tri(b0, t1, t0);
          tri(cBot, b1, b0);
          tri(cTop, t0, t1);
        }
      }
    }
    return new Float32Array(out);
  }

  function uploadMesh(st, buf, verts) {
    const g = st.gl;
    g.bindBuffer(g.ARRAY_BUFFER, buf);
    g.bufferData(g.ARRAY_BUFFER, verts, g.DYNAMIC_DRAW);
    return verts.length / 3;
  }

  // Selected building highlight only (35% red 3D prisms with depth occlusion from adjoining
  // buildings). Streets are never highlighted or drawn as lines on the pano.
  function placeOutline() {
    if (!hl3dCanvas) return;
    const hide = () => { if (hl3dCanvas.style.display !== "none") hl3dCanvas.style.display = "none"; };
    if (!view?.entered || !view.buildingsEnabled || !view.selectedBuildingId || !viewer || !lens) {
      hide();
      return;
    }
    const selected = (view.buildings || []).find(item => item.id === view.selectedBuildingId);
    if (!selected) { hide(); return; }
    const st = initHlGL();
    if (!st || st.gl.isContextLost()) { hide(); return; }
    const g = st.gl;
    if (lens.width !== hl3dCanvas.width || lens.height !== hl3dCanvas.height) {
      hl3dCanvas.width = lens.width;
      hl3dCanvas.height = lens.height;
    }
    if (!hl3dCanvas.width || !hl3dCanvas.height) { hide(); return; }

    const scaleX = 111320 * Math.cos((view.lat * Math.PI) / 180);
    const eyeKey = `${view.lat.toFixed(7)}|${view.lng.toFixed(7)}|${eyeLevel().toFixed(2)}`;
    const fallbackBase = Number.isFinite(view.ground) ? view.ground + datumShift() : 0;
    const occSrc = (Array.isArray(view.occluders) && view.occluders.length)
      ? view.occluders
      : (view.buildings || []).flatMap(b => b.blockShapes || []);
    if (st.occSrc !== occSrc || st.eyeKey !== eyeKey) {
      st.occVerts = uploadMesh(st, st.occBuf, buildPrismVerts(occSrc, 0, scaleX, eyeLevel(), fallbackBase));
      st.occSrc = occSrc;
    }
    if (st.hlSrc !== selected || st.eyeKey !== eyeKey) {
      const shapes = (Array.isArray(selected.allBlockShapes) && selected.allBlockShapes.length) ? selected.allBlockShapes
        : (Array.isArray(selected.blockShapes) && selected.blockShapes.length) ? selected.blockShapes
        : [{ rings: selected.rings, baseHeight: selected.baseHeight, topHeight: selected.topHeight }];
      st.hlVerts = uploadMesh(st, st.hlBuf, buildPrismVerts(shapes, HIGHLIGHT_BUFFER_M, scaleX, eyeLevel(), fallbackBase));
      st.hlSrc = selected;
    }
    st.eyeKey = eyeKey;
    if (!st.hlVerts) { hide(); return; }

    const h = viewer.camera.heading, p = viewer.camera.pitch;
    const sh = Math.sin(h), ch = Math.cos(h), sp = Math.sin(p), cp = Math.cos(p);
    const fov = Number.isFinite(viewer.camera.frustum?.fov) ? viewer.camera.frustum.fov : Math.PI / 3;
    const [tanH, tanV] = lensTan(fov, hl3dCanvas.width / hl3dCanvas.height);

    g.viewport(0, 0, hl3dCanvas.width, hl3dCanvas.height);
    g.colorMask(true, true, true, true);
    g.depthMask(true);
    g.clearColor(0, 0, 0, 0);
    g.clearDepth(1);
    g.clear(g.COLOR_BUFFER_BIT | g.DEPTH_BUFFER_BIT);
    g.enable(g.DEPTH_TEST);
    g.disable(g.CULL_FACE);
    g.disable(g.BLEND);
    g.useProgram(st.prog);
    g.uniform3f(st.loc.uRight, ch, -sh, 0);
    g.uniform3f(st.loc.uUp, -sh * sp, -ch * sp, cp);
    g.uniform3f(st.loc.uFwd, sh * cp, ch * cp, sp);
    g.uniform2f(st.loc.uTanHalf, tanH, tanV);
    g.enableVertexAttribArray(st.loc.aPos);

    if (st.occVerts) {
      g.colorMask(false, false, false, false);
      g.depthFunc(g.LESS);
      g.bindBuffer(g.ARRAY_BUFFER, st.occBuf);
      g.vertexAttribPointer(st.loc.aPos, 3, g.FLOAT, false, 0, 0);
      g.drawArrays(g.TRIANGLES, 0, st.occVerts);
    }

    g.colorMask(true, true, true, true);
    g.depthFunc(g.LEQUAL);
    g.enable(g.POLYGON_OFFSET_FILL);
    g.polygonOffset(-4, -8);
    g.bindBuffer(g.ARRAY_BUFFER, st.hlBuf);
    g.vertexAttribPointer(st.loc.aPos, 3, g.FLOAT, false, 0, 0);
    g.uniform4f(st.loc.uColor, (217 / 255) * HL_ALPHA, (48 / 255) * HL_ALPHA, (37 / 255) * HL_ALPHA, HL_ALPHA);
    g.drawArrays(g.TRIANGLES, 0, st.hlVerts);
    g.disable(g.POLYGON_OFFSET_FILL);
    g.depthFunc(g.LESS);

    if (hl3dCanvas.style.display !== "block") hl3dCanvas.style.display = "block";
  }

  /* ---- street name labels only (LandsD RoadCentreLine WFS, 35% opacity, smaller, no road line) ---- */

  function setRoads(message) {
    view.roads = Array.isArray(message.roads) ? message.roads : [];
    view.roadsEnabled = message.enabled !== false;
    roadSorted = [...view.roads].sort((a, b) => (a.distanceMeters || 0) - (b.distanceMeters || 0));
    if (!groundScene || !groundScene.parentElement) return;
    const sig = view.roads.map(r => r.id).join(",");
    if (sig !== roadSignature || groundScene.childElementCount !== view.roads.length) {
      roadSignature = sig;
      roadEls = new Map();
      groundScene.textContent = "";
      for (const r of view.roads) {
        const el = document.createElement("div");
        el.className = "svk-road";
        el.dataset.id = r.id;
        const tc = document.createElement("div");
        tc.className = "svk-road-tc";
        tc.textContent = r.nameTC;
        const en = document.createElement("div");
        en.className = "svk-road-en";
        en.textContent = r.nameEN;
        el.append(tc, en);
        groundScene.append(el);
        roadEls.set(r.id, el);
      }
    }
    placeRoadLabels();
  }

  // Street surface elevation at a road point, in the eye's datum: the pano's own ground plus the
  // relative terrain slope from the viewpoint. Globe heights are ellipsoidal while the eye bridge
  // is mPD, so only their difference from the viewpoint's globe height is datum-free.
  function roadSurfaceLevel(lat, lng) {
    const shift = datumShift();
    const fallback = Number.isFinite(view.ground) ? view.ground + shift : (eyeLevel() - 2.5);
    try {
      const C = cesium();
      const globe = viewer.scene?.globe;
      if (globe && typeof globe.getHeight === "function" && C.Cartographic) {
        const at = (la, ln) => {
          const cart = C.Cartographic.fromDegrees ? C.Cartographic.fromDegrees(ln, la)
            : { longitude: C.Math.toRadians(ln), latitude: C.Math.toRadians(la) };
          return globe.getHeight(cart);
        };
        const h = at(lat, lng), h0 = at(view.lat, view.lng);
        if (Number.isFinite(h) && Number.isFinite(h0) && Math.abs(h - h0) < 40) return fallback + (h - h0);
      }
    } catch {
      /* terrain height unavailable */
    }
    return fallback;
  }

  const roadLevelCache = new Map();
  function roadSurfaceLevelCached(lat, lng) {
    const key = `${view.lat.toFixed(5)}|${view.lng.toFixed(5)}|${lat.toFixed(5)}|${lng.toFixed(5)}`;
    if (roadLevelCache.has(key)) return roadLevelCache.get(key);
    const level = roadSurfaceLevel(lat, lng);
    roadLevelCache.set(key, level);
    if (roadLevelCache.size > 2000) roadLevelCache.clear();
    return level;
  }

  /* Street names painted on the road, the way Google Street View does it: the name lies flat on
   * the tarmac, its baseline runs along the street, and it reads away from the driver.
   *
   * The name is a DOM element inside a CSS 3D scene. The scene's axes are east / south / up and
   * its units are 100 px per metre; a single matrix3d on the scene node carries the same camera
   * basis the lens shader uses, so the browser's perspective projection reproduces the pano's
   * foreshortening exactly (the ground plane, the pitch and the zoom all fall out for free). */

  // The camera matrix for the 3D scene, in scene axes (east, south, up). Same basis as the lens
  // shader, transposed into CSS's column-major matrix3d; the perspective distance is the lens'
  // own focal length, so the scene projects exactly like the pano.
  function updateGroundCamera() {
    if (!groundScene || !viewer || !lens?.clientWidth) return;
    const h = viewer.camera.heading, p = viewer.camera.pitch;
    const sh = Math.sin(h), ch = Math.cos(h), sp = Math.sin(p), cp = Math.cos(p);
    const fov = Number.isFinite(viewer.camera.frustum?.fov) ? viewer.camera.frustum.fov : Math.PI / 3;
    const w = lens.clientWidth, ht = lens.clientHeight;
    const [tanH] = lensTan(fov, w / Math.max(1, ht));
    const P = w / (2 * tanH);
    groundHost.style.perspective = `${P.toFixed(2)}px`;
    const m = [
      ch, sh * sp, -sh * cp, 0,
      sh, -ch * sp, ch * cp, 0,
      0, -cp, -sp, 0,
      0, 0, 0, 1
    ];
    groundScene.style.transform = `translateZ(${P.toFixed(2)}px) matrix3d(${m.map(v => (Math.abs(v) < 1e-9 ? 0 : v).toFixed(6)).join(",")})`;
  }

  function placeRoadLabels() {
    if (!groundScene) return;
    const hideAll = () => {
      if (groundHost.style.display !== "none") groundHost.style.display = "none";
      for (const el of roadEls.values()) if (el.style.display !== "none") el.style.display = "none";
      roadState.clear();
    };
    if (!view?.entered || !view.roadsEnabled || !roadSorted.length || !viewer || !lens?.clientWidth) {
      hideAll();
      return;
    }
    const h = viewer.camera.heading, p = viewer.camera.pitch;
    const sh = Math.sin(h), ch = Math.cos(h), sp = Math.sin(p), cp = Math.cos(p);
    const fwd = [sh * cp, ch * cp, sp], right = [ch, -sh, 0], up = [-sh * sp, -ch * sp, cp];
    const fov = Number.isFinite(viewer.camera.frustum?.fov) ? viewer.camera.frustum.fov : Math.PI / 3;
    const w = lens.clientWidth, ht = lens.clientHeight;
    const [tanH, tanV] = lensTan(fov, w / Math.max(1, ht));
    const headingDeg = core.normalizeHeading(cesium().Math.toDegrees(h));
    const halfFov = core.fovDegrees(fov, w / Math.max(1, ht)).horizontal / 2;
    const scaleX = 111320 * Math.cos((view.lat * Math.PI) / 180);
    const scaleY = 111320;
    const proj = (dx, dy, dz) => {
      const z = fwd[0] * dx + fwd[1] * dy + fwd[2] * dz;
      if (z <= 1.5) return null;
      const nx = (right[0] * dx + right[1] * dy + right[2] * dz) / (z * tanH);
      const ny = (up[0] * dx + up[1] * dy + up[2] * dz) / (z * tanV);
      return [((nx + 1) / 2) * w, ((1 - ny) / 2) * ht, z];
    };

    // The camera matrix for the 3D scene follows the lens every frame.
    updateGroundCamera();

    // Existing building label cards so street names never overlap them.
    const bldgBoxes = visibleLabels().map(({ b, sx, sy }) => ({
      x: sx, y: sy - 26,
      w: Math.max(110, Math.min(190, (b.nameTC.length + b.nameEN.length) * 4.5))
    }));
    const placedChars = [];
    let painted = 0;
    const shown = new Set();
    roadState.clear();

    for (const r of roadSorted) {
      if (!Array.isArray(r.samples) || !r.samples.length || painted >= 4) continue;
      const el = roadEls.get(r.id);
      if (!el) continue;
      const cands = [];
      for (const s of r.samples) {
        if (s.distanceMeters < ROAD_NEAR_M || s.distanceMeters > ROAD_FAR_M) continue;
        if (core.angleDifference(s.bearingFromPano, headingDeg) > Math.max(4, halfFov - 5)) continue;
        const sdx = (s.lng - view.lng) * scaleX, sdy = (s.lat - view.lat) * scaleY;
        const slevel = roadSurfaceLevelCached(s.lat, s.lng);
        const spt = proj(sdx, sdy, slevel - eyeLevel());
        if (!spt) continue;
        // Near stretch in the lower part of the frame: flat paint only reads at close range.
        const rel = spt[1] / ht;
        if (rel < 0.35 || rel > 0.96) continue;
        const score = Math.abs(s.distanceMeters - 11) + Math.abs(rel - 0.72) * 60;
        cands.push({ s, score });
      }
      cands.sort((a, b) => a.score - b.score);

      for (let ci = 0; ci < cands.length && ci < 12; ci += 1) {
        const s = cands[ci].s;
        const level = roadSurfaceLevelCached(s.lat, s.lng);
        // Skip road stretches hidden behind a nearby building's 3D volume.
        if (view.occluders && core.occludersBlockPoint(view.occluders, view.lat, view.lng, eyeLevel(), s.lat, s.lng, level)) continue;
        const dz = level - eyeLevel();
        const dx = (s.lng - view.lng) * scaleX, dy = (s.lat - view.lat) * scaleY;
        const pt = proj(dx, dy, dz);
        if (!pt) continue;
        const [sx, sy] = pt;
        if (sx / w < 0.04 || sx / w > 0.96 || sy / ht < 0.3 || sy / ht > 0.96) continue;

        // Reading direction: along the street, pointing away from the camera when the street
        // runs with the view, otherwise left to right across it.
        let dirE = Number.isFinite(s.dirX) ? s.dirX : 0;
        let dirN = Number.isFinite(s.dirY) ? s.dirY : 0;
        const len = Math.hypot(dirE, dirN);
        if (len < 1e-6) continue;
        dirE /= len; dirN /= len;
        const dotF = dirE * sh * cp + dirN * ch * cp;
        const dotR = dirE * ch - dirN * sh;
        const along = Math.abs(dotF) >= Math.abs(dotR);
        const sign = along ? (dotF >= 0 ? 1 : -1) : (dotR >= 0 ? 1 : -1);
        const rE = dirE * sign, rN = dirN * sign;

        // Glyph size from this run's own distance: ~ROAD_CHAR_PX projected width per character,
        // stretched across the run so foreshortening leaves a readable cap height.
        const P = w / (2 * tanH);
        const hw = Math.min(5, Math.max(0.75, (ROAD_CHAR_PX * s.distanceMeters) / P));
        const stretch = Math.min(1.8, Math.max(1, s.distanceMeters / 14));
        const hv = hw * stretch;
        const step = hw * 1.25;
        const runLen = Math.max(0, r.nameTC.length - 1) * step;
        // Along-view runs recede into the distance: start at the near sample so the first
        // character is the readable one. Across-view runs centre on it at a common depth.
        const cx = dx + (along ? rE * runLen / 2 : 0);
        const cy = dy + (along ? rN * runLen / 2 : 0);
        // The whole run has to be clear of buildings, not just its middle.
        let blocked = false;
        for (const t of [-runLen / 2, 0, runLen / 2]) {
          const tx = cx + rE * t, ty = cy + rN * t;
          const tLat = view.lat + ty / scaleY, tLng = view.lng + tx / scaleX;
          if (view.occluders && core.occludersBlockPoint(view.occluders, view.lat, view.lng, eyeLevel(), tLat, tLng, level)) { blocked = true; break; }
        }
        if (blocked) continue;

        // Angle in the ground plane: scene x is east, scene y is south.
        const theta = (Math.atan2(-rN, rE) * 180) / Math.PI;
        const X = cx * GROUND_SCALE;
        const Y = -cy * GROUND_SCALE;
        const Z = dz * GROUND_SCALE;
        const tf = `translate3d(${X.toFixed(1)}px, ${Y.toFixed(1)}px, ${Z.toFixed(1)}px) rotateZ(${theta.toFixed(2)}deg) translate(-50%, -50%)`;

        // Screen box of every painted character, English line included, so no two street names -
        // and no street name and a building card - can ever share a pixel. Latin characters are
        // boxed at the full CJK width, which over-estimates and therefore stays clear.
        const boxesFor = (metres, off) => {
          const chars = [...(off === 0 ? r.nameTC : r.nameEN)];
          const runStep = metres * 1.25;
          const rl = Math.max(0, chars.length - 1) * runStep;
          const out = [];
          for (let i = 0; i < chars.length; i += 1) {
            const t = -rl / 2 + (i + 0.5) * runStep;
            const p = proj(cx + rE * t + rN * off, cy + rN * t - rE * off, dz);
            if (!p) return null;
            const dd = Math.max(1, p[2]);
            out.push({ x: p[0], y: p[1], w: (P * metres) / dd,
              h: Math.max(8, (P * metres * stretch * Math.max(1, -dz)) / (dd * dd)) });
          }
          return out;
        };
        const tcBoxes = boxesFor(hw, 0);
        const enBoxes = boxesFor(hw * 0.52, hv * 0.5 + hw * 0.45);
        if (!tcBoxes || !enBoxes) continue;
        const boxes = tcBoxes.concat(enBoxes);
        if (boxes.some(b => b.x / w < 0.01 || b.x / w > 0.99 || b.y / ht < 0.05 || b.y / ht > 0.99)) continue;
        if (boxes.some(b => placedChars.some(o => Math.abs(o.x - b.x) < (o.w + b.w) / 2 + 2 &&
          Math.abs(o.y - b.y) < (o.h + b.h) / 2 + 2))) continue;
        if (boxes.some(b => bldgBoxes.some(o => Math.abs(o.x - b.x) < (o.w + b.w) / 2 &&
          Math.abs(o.y - b.y) < (34 + b.h) / 2))) continue;

        placedChars.push(...boxes);
        painted += 1;
        shown.add(r.id);
        if (el.style.display !== "block") el.style.display = "block";
        if (el._tf !== tf) {
          el.style.transform = tf;
          el._tf = tf;
        }
        const tcEl = el.firstChild, enEl = el.lastChild;
        const fs = hw * GROUND_SCALE, ls = fs * 0.25;
        tcEl.style.fontSize = `${fs.toFixed(1)}px`;
        tcEl.style.letterSpacing = `${ls.toFixed(1)}px`;
        tcEl.style.transform = `translate(calc(-50% - ${(ls / 2).toFixed(1)}px), -50%) scaleY(${stretch.toFixed(3)})`;
        enEl.style.fontSize = `${(fs * 0.52).toFixed(1)}px`;
        enEl.style.letterSpacing = `${(fs * 0.06).toFixed(1)}px`;
        enEl.style.transform = `translate(-50%, calc(-50% + ${((hv * 0.5 + hw * 0.45) * GROUND_SCALE).toFixed(1)}px)) scaleY(${stretch.toFixed(3)})`;
        roadState.set(r.id, {
          id: r.id, nameTC: r.nameTC, nameEN: r.nameEN,
          x: cx, y: cy, z: dz, rE, rN, level, hw, hv, stretch, step, runLen
        });
        break; // at most one label per street
      }
    }
    if (groundHost.style.display !== (painted ? "block" : "none")) {
      groundHost.style.display = painted ? "block" : "none";
    }
    for (const [id, el] of roadEls) {
      if (!shown.has(id) && el.style.display !== "none") el.style.display = "none";
    }
  }

  // Project a building's visible facade point into the lens using the exact same camera basis
  // as LENS_FRAGMENT, so floating labels sit on the part of the polygon that can be seen.
  function projectBuilding(b) {
    if (!view?.entered || !viewer || !lens?.width || !lens?.height) return null;
    const h = viewer.camera.heading;
    const p = viewer.camera.pitch;
    const sh = Math.sin(h), ch = Math.cos(h);
    const sp = Math.sin(p), cp = Math.cos(p);
    const fwd = [sh * cp, ch * cp, sp];
    const right = [ch, -sh, 0];
    const up = [-sh * sp, -ch * sp, cp];
    const scaleX = 111320 * Math.cos((view.lat * Math.PI) / 180);
    // Anchor on the level of the facade the visibility test actually found open. When that is
    // unknown, fall back to the street level of the same datum (eyeLevel() minus the camera's
    // stand) rather than view.ground, which Cesium reports in its own datum.
    const streetLevel = eyeLevel() - 2.5;
    const baseLevel = Number.isFinite(b.visibleLevel) ? b.visibleLevel
      : Number.isFinite(b.baseHeight) ? b.baseHeight : streetLevel;
    const anchorLat = b.visiblePoint?.lat ?? b.lat;
    const anchorLng = b.visiblePoint?.lng ?? b.lng;
    const d = [
      (anchorLng - view.lng) * scaleX,
      (anchorLat - view.lat) * 111320,
      baseLevel - eyeLevel()
    ];
    const dot = axis => axis[0] * d[0] + axis[1] * d[1] + axis[2] * d[2];
    const z = dot(fwd);
    if (z <= 1) return null;
    const fov = Number.isFinite(viewer.camera.frustum?.fov) ? viewer.camera.frustum.fov : Math.PI / 3;
    const [tanH, tanV] = lensTan(fov, lens.width / lens.height);
    const nx = dot(right) / (z * tanH);
    const ny = dot(up) / (z * tanV);
    if (Math.abs(nx) > 0.95 || Math.abs(ny) > 0.9) return null;
    return { sx: ((nx + 1) / 2) * lens.clientWidth, sy: ((1 - ny) / 2) * lens.clientHeight };
  }

  // The card is a screen-space rectangle: at wide FOV it spans tens of metres of facade, so the
  // worker's single-line probe cannot see a nearer wall inside it. Test the rectangle's corners
  // against the same occluder prisms the highlight uses, at the live FOV.
  const CARD_H = 35, CARD_GAP = 8;
  function cardBlocked(b, at, w) {
    if (!view.occluders || !lens?.clientWidth) return false;
    if (!b._cardW) b._cardW = labelEls.get(b.id)?.querySelector(".svk-bldg-card")?.offsetWidth || w;
    const h = viewer.camera.heading, p = viewer.camera.pitch;
    const sh = Math.sin(h), ch = Math.cos(h), sp = Math.sin(p), cp = Math.cos(p);
    const fwd = [sh * cp, ch * cp, sp], right = [ch, -sh, 0], up = [-sh * sp, -ch * sp, cp];
    const fov = Number.isFinite(viewer.camera.frustum?.fov) ? viewer.camera.frustum.fov : Math.PI / 3;
    const [tanH, tanV] = lensTan(fov, lens.width / lens.height);
    const cw = lens.clientWidth, chh = lens.clientHeight;
    const scaleX = 111320 * Math.cos((view.lat * Math.PI) / 180);
    const D = Math.hypot((b.visiblePoint.lng - view.lng) * scaleX, (b.visiblePoint.lat - view.lat) * 111320);
    if (!(D > 1)) return false;
    if (!b._occKey) b._occKey = b.nameTC || String(b.nameEN || "").toUpperCase();
    const eye = eyeLevel();
    for (const px of [at.sx - b._cardW / 2, at.sx + b._cardW / 2, at.sx]) {
      for (const py of [at.sy - CARD_GAP - CARD_H, at.sy - CARD_GAP]) {
        const nx = (px / cw) * 2 - 1, ny = 1 - (py / chh) * 2;
        const dx = fwd[0] + right[0] * nx * tanH + up[0] * ny * tanV;
        const dy = fwd[1] + right[1] * nx * tanH + up[1] * ny * tanV;
        const dz = fwd[2] + right[2] * nx * tanH + up[2] * ny * tanV;
        const hl = Math.hypot(dx, dy);
        if (hl < 1e-6) continue;
        const k = D / hl;
        if (core.occludersBlockPoint(view.occluders, view.lat, view.lng, eye,
          view.lat + dy * k / 111320, view.lng + dx * k / scaleX, eye + dz * k, b._occKey)) return true;
      }
    }
    return false;
  }

  function visibleLabels() {
    if (!view?.entered || !view.buildingsEnabled || !view.buildings?.length || !labelsHost) return [];
    const out = [];
    const placed = [];
    const heading = core.normalizeHeading(cesium().Math.toDegrees(viewer.camera.heading));
    const fov = Number.isFinite(viewer.camera.frustum?.fov) ? viewer.camera.frustum.fov : Math.PI / 3;
    const aspect = (lens?.width || viewer.scene.canvas.width) / Math.max(1, lens?.height || viewer.scene.canvas.height);
    const halfFov = core.fovDegrees(fov, aspect).horizontal / 2;
    for (const b of labelSorted) {
      // Only buildings whose visible facade point lies inside the view fan (heading +/- FOV / 2).
      const visLat = b.visiblePoint?.lat ?? b.lat;
      const visLng = b.visiblePoint?.lng ?? b.lng;
      const visBearing = Number.isFinite(b.visibleBearing) ? b.visibleBearing : core.bearing(view.lat, view.lng, visLat, visLng);
      if (!Number.isFinite(visBearing) || core.angleDifference(visBearing, heading) > halfFov) continue;
      const at = projectBuilding(b);
      if (!at) continue;
      // Show each label at its respective base-level position — never floated upward. A label
      // that would sit directly on top of an already-placed one at its true height is left out.
      const w = Math.max(110, Math.min(190, (b.nameTC.length + b.nameEN.length) * 4.5));
      if (cardBlocked(b, at, w)) continue; // a nearer wall sits inside the card rectangle
      const clash = placed.some(box => Math.abs(box.x - at.sx) < (box.w + w) / 2 && Math.abs(box.y - at.sy) < 38);
      if (clash) continue;
      placed.push({ x: at.sx, y: at.sy, w });
      out.push({ b, sx: at.sx, sy: at.sy });
    }
    return out;
  }

  function placeLabels() {
    if (!labelsHost) return;
    const items = visibleLabels();
    if (!items.length) {
      if (labelsHost.style.display !== "none") labelsHost.style.display = "none";
      for (const el of labelEls.values()) {
        if (el.style.display !== "none") el.style.display = "none";
      }
      return;
    }
    if (labelsHost.style.display !== "block") labelsHost.style.display = "block";
    const shown = new Set();
    for (const { b, sx, sy } of items) {
      const el = labelEls.get(b.id);
      if (!el) continue;
      shown.add(b.id);
      if (el.style.display !== "block") el.style.display = "block";
      const px = Math.round(sx * 2) / 2, py = Math.round(sy * 2) / 2;
      if (el._sx !== px) { el.style.left = `${px}px`; el._sx = px; }
      if (el._sy !== py) { el.style.top = `${py}px`; el._sy = py; }
    }
    for (const [id, el] of labelEls) {
      if (!shown.has(id) && el.style.display !== "none") el.style.display = "none";
    }
  }

  /* ---- surrounding panoramas as pointing arrows on the road (Street View style) ---- */

  // Double chevron pointing "forward"; rotated per frame to the link's bearing relative to
  // the camera heading, and flattened like paint on the road plane.
  const ARROW = '<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M16 4l10 10-3.2 3.2L16 10.4 9.2 17.2 6 14Z"/><path d="M16 15l10 10-3.2 3.2L16 21.4 9.2 28.2 6 25Z"/></svg>';

  function clearBalls() {
    if (ballsHost?.parentElement) ballsHost.remove();
    ballsHost = undefined;
  }

  function hideBalls() {
    if (ballsHost) ballsHost.style.display = "none";
  }

  function placeBalls() {
    if (!view || !view.entered || !view.neighbours || !view.neighbours.length || !lens?.parentElement) {
      hideBalls();
      return;
    }
    if (!ballsHost || !ballsHost.isConnected) {
      clearBalls();
      ballsHost = document.createElement("div");
      ballsHost.id = "svk-balls";
      // Outside Cesium's container: a click on a ball must not reach the site's map picking.
      ballsHost.style.cssText = "position:fixed;left:0;top:0;width:100%;height:100%;pointer-events:none;overflow:hidden;z-index:9550;";
      document.body.appendChild(ballsHost);
      for (const neighbour of view.neighbours) {
        const ball = document.createElement("button");
        ball.type = "button";
        ball.className = "svk-ball";
        ball.title = "Go to this panorama";
        ball.innerHTML = ARROW;
        for (const kind of ["pointerdown", "pointerup", "mousedown", "mouseup"]) {
          ball.addEventListener(kind, event => event.stopPropagation());
        }
        ball.addEventListener("click", event => {
          event.stopPropagation();
          if (!view || !viewer) return;
          emit("ball-picked", {
            panoId: neighbour.panoId, lat: neighbour.lat, lng: neighbour.lng,
            compass: core.normalizeHeading(cesium().Math.toDegrees(viewer.camera.heading))
          });
        });
        ballsHost.appendChild(ball);
      }
    }
    ballsHost.style.display = "block";
    const C = cesium();
    const canvas = viewer.scene.canvas;
    const frame = canvas.getBoundingClientRect();
    const transforms = C.SceneTransforms;
    const toWindow = transforms?.worldToWindowCoordinates || transforms?.wgs84ToWindowCoordinates;
    // Neighbour discs sit on the road plane the pano was shot from, just below eye level.
    // Google's elevation can be the ground far under a flyover, which would put them off-screen.
    const road = (Number.isFinite(view.height) ? view.height : view.ground + 2) - 2.2;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    for (let i = 0; i < view.neighbours.length; i += 1) {
      const el = ballsHost.children[i];
      if (!el) continue;
      const neighbour = view.neighbours[i];
      let sx = 0;
      let sy = 0;
      let visible = false;
      if (toWindow) {
        const world = C.Cartesian3.fromDegrees(neighbour.lng, neighbour.lat, road);
        // undefined means the point is behind the camera.
        const screen = toWindow.call(transforms, viewer.scene, world);
        if (screen && screen.x >= -0.05 * width && screen.x <= 1.05 * width
          && screen.y >= -0.05 * height && screen.y <= 1.25 * height) {
          // Close links sit below the viewport; keep them reachable on the bottom/edge, like Street View.
          visible = true;
          sx = frame.left + Math.max(12, Math.min(width - 12, screen.x));
          sy = frame.top + Math.max(12, Math.min(height - 12, screen.y));
        }
      }
      el.style.display = visible ? "block" : "none";
      if (visible) {
        el.style.left = `${sx}px`;
        el.style.top = `${sy}px`;
        const heading = C.Math.toDegrees(viewer.camera.heading);
        const bearing = Number.isFinite(neighbour.bearing) ? neighbour.bearing : heading;
        const dist = Number.isFinite(neighbour.dist) ? neighbour.dist : 20;
        const s = Math.max(0.6, Math.min(1.45, 24 / Math.max(6, dist)));
        el.style.transform = `translate(-50%, -50%) scale(${s.toFixed(3)}, ${(s * 0.62).toFixed(3)}) rotate(${(bearing - heading).toFixed(1)}deg)`;
      }
    }
  }

  /* ---- auto alignment: SIFT feature extraction & matching between mesh pano and Google pano ---- */

  function toGray(data, w, h) {
    const g = new Float32Array(w * h);
    for (let i = 0, p = 0; i < w * h; i += 1, p += 4) g[i] = (data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114) / 255;
    return g;
  }

  // The mesh render and the photo differ in exposure and contrast; standardising each panorama
  // lets descriptors compare structure instead of brightness.
  function standardise(g) {
    let mean = 0;
    for (let i = 0; i < g.length; i += 1) mean += g[i];
    mean /= g.length;
    let sd = 0;
    for (let i = 0; i < g.length; i += 1) sd += (g[i] - mean) ** 2;
    sd = Math.sqrt(sd / g.length) || 1e-6;
    for (let i = 0; i < g.length; i += 1) g[i] = Math.max(0, Math.min(1, 0.5 + ((g[i] - mean) / sd) * 0.2));
    return g;
  }

  function siftGray(data, w, h) {
    return standardise(toGray(data, w, h));
  }

  function blurSep(src, w, h, sigma) {
    const r = Math.max(1, Math.ceil(sigma * 3));
    const k = new Float32Array(r * 2 + 1);
    let sum = 0;
    for (let i = -r; i <= r; i += 1) { k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma)); sum += k[i + r]; }
    for (let i = 0; i < k.length; i += 1) k[i] /= sum;
    const tmp = new Float32Array(w * h);
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        let acc = 0;
        for (let i = -r; i <= r; i += 1) acc += src[y * w + Math.min(w - 1, Math.max(0, x + i))] * k[i + r];
        tmp[y * w + x] = acc;
      }
    }
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        let acc = 0;
        for (let i = -r; i <= r; i += 1) acc += tmp[Math.min(h - 1, Math.max(0, y + i)) * w + x] * k[i + r];
        out[y * w + x] = acc;
      }
    }
    return out;
  }

  // Separable Gaussian with a different sigma per axis. The mesh frame is band-limited
  // horizontally and vertically by different amounts, so the photo has to be softened by
  // the same amounts before the two panoramas can be compared feature by feature.
  function blurSepXY(src, w, h, sx, sy) {
    const rx = Math.max(1, Math.ceil(sx * 3));
    const ky = new Float32Array(rx * 2 + 1);
    let sum = 0;
    for (let i = -rx; i <= rx; i += 1) { ky[i + rx] = Math.exp(-(i * i) / (2 * sx * sx)); sum += ky[i + rx]; }
    for (let i = 0; i < ky.length; i += 1) ky[i] /= sum;
    const ry = Math.max(1, Math.ceil(sy * 3));
    const kx = new Float32Array(ry * 2 + 1);
    sum = 0;
    for (let i = -ry; i <= ry; i += 1) { kx[i + ry] = Math.exp(-(i * i) / (2 * sy * sy)); sum += kx[i + ry]; }
    for (let i = 0; i < kx.length; i += 1) kx[i] /= sum;
    const tmp = new Float32Array(w * h);
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        let acc = 0;
        for (let i = -rx; i <= rx; i += 1) acc += src[y * w + Math.min(w - 1, Math.max(0, x + i))] * ky[i + rx];
        tmp[y * w + x] = acc;
      }
    }
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        let acc = 0;
        for (let i = -ry; i <= ry; i += 1) acc += tmp[Math.min(h - 1, Math.max(0, y + i)) * w + x] * kx[i + ry];
        out[y * w + x] = acc;
      }
    }
    return out;
  }

  // Scale-space DoG extrema, edge rejection, dominant orientations and 4x4x8 descriptors:
  // the SIFT pipeline, run on both compass-space panoramas so matches are world-referenced.
  // The band limits extraction to the rows that carry signal, so the strongest features
  // are not spent on the sky and the ground that can never correspond.
  function siftFeatures(gray, W, H, band) {
    const S = 3, sigma0 = 1.6, k = Math.pow(2, 1 / S);
    const keys = [];
    let base = gray, bw = W, bh = H, oct = 0;
    while (bw >= 48 && bh >= 32 && oct < 3) {
      const gauss = [blurSep(base, bw, bh, sigma0)];
      for (let s = 1; s <= S + 2; s += 1) {
        const prev = sigma0 * Math.pow(k, s - 1);
        const sig = sigma0 * Math.pow(k, s);
        gauss.push(blurSep(gauss[s - 1], bw, bh, Math.sqrt(Math.max(0.01, sig * sig - prev * prev))));
      }
      const dog = [];
      for (let s = 0; s <= S + 1; s += 1) {
        const d = new Float32Array(bw * bh);
        for (let i = 0; i < d.length; i += 1) d[i] = gauss[s + 1][i] - gauss[s][i];
        dog.push(d);
      }
      const scale = Math.pow(2, oct);
      for (let s = 1; s <= S; s += 1) {
        const cur = dog[s], prev = dog[s - 1], next = dog[s + 1];
        const img = gauss[s];
        const sigLocal = sigma0 * Math.pow(k, s);
        for (let y = 1; y < bh - 1; y += 1) {
          for (let x = 1; x < bw - 1; x += 1) {
            const i = y * bw + x;
            const v = cur[i];
            if (Math.abs(v) < 0.01) continue;
            let isMax = true, isMin = true;
            for (let dy = -1; dy <= 1 && (isMax || isMin); dy += 1) {
              for (let dx = -1; dx <= 1; dx += 1) {
                if (!dx && !dy) continue;
                const xx = ((x + dx) % bw + bw) % bw;
                const j = (y + dy) * bw + xx;
                if (cur[j] >= v) isMax = false;
                if (cur[j] <= v) isMin = false;
                const jp = (y + dy) * bw + xx;
                if (prev[jp] >= v) isMax = false;
                if (prev[jp] <= v) isMin = false;
                if (next[jp] >= v) isMax = false;
                if (next[jp] <= v) isMin = false;
              }
            }
            if (!isMax && !isMin) continue;
            const ky = y * scale;
            if (band && (ky < band.y0 || ky >= band.y1)) continue;
            const dxx = cur[i + 1] + cur[i - 1] - 2 * v;
            const dyy = cur[i + bw] + cur[i - bw] - 2 * v;
            const dxy = (cur[i + bw + 1] - cur[i + bw - 1] - cur[i - bw + 1] + cur[i - bw - 1]) / 4;
            const tr = dxx + dyy, det = dxx * dyy - dxy * dxy;
            if (det <= 0 || (tr * tr) / det >= 12.1) continue;
            // dominant orientations from a 36-bin gradient histogram around the keypoint
            const rad = Math.max(2, Math.round(3 * 1.5 * sigLocal));
            const hist = new Float32Array(36);
            for (let dy = -rad; dy <= rad; dy += 1) {
              const yy = y + dy;
              if (yy < 1 || yy >= bh - 1) continue;
              for (let dx = -rad; dx <= rad; dx += 1) {
                const xx = ((x + dx) % bw + bw) % bw;
                if (xx < 1 || xx >= bw - 1) continue;
                const j = yy * bw + xx;
                const gx = img[j + 1] - img[j - 1];
                const gy = img[j + bw] - img[j - bw];
                const mag = Math.hypot(gx, gy);
                const wgt = Math.exp(-(dx * dx + dy * dy) / (2 * (1.5 * sigLocal) ** 2));
                let bin = Math.floor(((Math.atan2(gy, gx) + Math.PI) / (2 * Math.PI)) * 36) % 36;
                hist[bin] += mag * wgt;
              }
            }
            const sm = new Float32Array(36);
            for (let b = 0; b < 36; b += 1) sm[b] = (hist[(b + 35) % 36] + hist[b] + hist[(b + 1) % 36]) / 3;
            let peak = 0;
            for (let b = 0; b < 36; b += 1) peak = Math.max(peak, sm[b]);
            if (peak <= 1e-6) continue;
            for (let b = 0; b < 36; b += 1) {
              if (sm[b] < 0.8 * peak) continue;
              const orient = ((b + 0.5) / 36) * 2 * Math.PI - Math.PI;
              const desc = siftDescriptor(img, bw, bh, x, y, sigLocal, orient);
              if (!desc) continue;
              keys.push({ x: x * scale, y: ky, contrast: Math.abs(v), desc });
            }
          }
        }
      }
      // next octave: halve the gaussian at the top interval
      const src = gauss[S];
      const nw = bw >> 1, nh = bh >> 1;
      const nb = new Float32Array(nw * nh);
      for (let y = 0; y < nh; y += 1) for (let x = 0; x < nw; x += 1) nb[y * nw + x] = src[(y * 2) * bw + x * 2];
      base = nb; bw = nw; bh = nh; oct += 1;
    }
    keys.sort((a, b) => b.contrast - a.contrast);
    return keys.slice(0, 600);
  }

  function siftDescriptor(img, w, h, x, y, sigma, orient) {
    const cell = 3 * sigma;
    const half = 2 * cell;
    const cosO = Math.cos(orient), sinO = Math.sin(orient);
    const desc = new Float32Array(128);
    const r = Math.ceil(half);
    for (let dy = -r; dy <= r; dy += 1) {
      const yy = y + dy;
      if (yy < 1 || yy >= h - 1) continue;
      for (let dx = -r; dx <= r; dx += 1) {
        const xx = ((x + dx) % w + w) % w;
        if (xx < 1 || xx >= w - 1) continue;
        const rx = (dx * cosO + dy * sinO) / cell + 1.5;
        const ry = (-dx * sinO + dy * cosO) / cell + 1.5;
        if (rx < 0 || rx >= 4 || ry < 0 || ry >= 4) continue;
        const j = yy * w + xx;
        const gx = img[j + 1] - img[j - 1];
        const gy = img[j + w] - img[j - w];
        const mag = Math.hypot(gx, gy) * Math.exp(-(dx * dx + dy * dy) / (2 * half * half));
        let ob = (((Math.atan2(gy, gx) - orient) + Math.PI) / (2 * Math.PI)) * 8;
        ob = ((ob % 8) + 8) % 8;
        const ox = Math.floor(rx), oy = Math.floor(ry);
        const fx = rx - ox, fy = ry - oy;
        const b0 = Math.floor(ob) % 8, b1 = (b0 + 1) % 8, fb = ob - Math.floor(ob);
        for (let cy = 0; cy < 2; cy += 1) {
          const oy2 = oy + cy;
          if (oy2 >= 4) continue;
          const wy = cy ? fy : 1 - fy;
          for (let cx = 0; cx < 2; cx += 1) {
            const ox2 = ox + cx;
            if (ox2 >= 4) continue;
            const wx = cx ? fx : 1 - fx;
            const base = (oy2 * 4 + ox2) * 8;
            desc[base + b0] += mag * wx * wy * (1 - fb);
            desc[base + b1] += mag * wx * wy * fb;
          }
        }
      }
    }
    let n = 0;
    for (let i = 0; i < 128; i += 1) n += desc[i] * desc[i];
    n = Math.sqrt(n);
    if (n < 1e-6) return null;
    for (let i = 0; i < 128; i += 1) desc[i] = Math.min(0.2, desc[i] / n);
    n = 0;
    for (let i = 0; i < 128; i += 1) n += desc[i] * desc[i];
    n = Math.sqrt(n) || 1;
    for (let i = 0; i < 128; i += 1) desc[i] /= n;
    return desc;
  }

  // The shift is read from the pixels, not from the keypoints. A keypoint in the soft
  // mesh render sits a little off the corner it belongs to, and that bias would land
  // straight in the correction; the correlation finds the same shift from the content
  // itself. The SIFT consensus is kept as the evidence that the two panoramas really
  // do show the same place - a repetitive facade can fool a correlation peak, but it
  // cannot produce a dozen SIFT inliers that agree on one shift.
  function correlateShift(mesh, google, MW, MH, band) {
    // The band is a range of pixel rows, so it has to be whole rows: a fractional
    // start would index the buffer in between and poison every sum with NaN.
    const y0 = Math.max(0, Math.floor(band.y0));
    const y1 = Math.min(MH, Math.ceil(band.y1));
    const rows = Math.max(1, y1 - y0);
    // The means are removed so that a difference in exposure cannot steer the peak.
    let meshSum = 0, googleSum = 0;
    for (let my = y0; my < y1; my += 1) {
      for (let mx = 0; mx < MW; mx += 1) {
        meshSum += mesh[((my * MW + mx) * 4) + 1];
        googleSum += google[((my * MW + mx) * 4) + 1];
      }
    }
    const meshMean = meshSum / (rows * MW);
    const googleMean = googleSum / (rows * MW);
    const scores = [];
    for (let shift = -80; shift <= 80; shift += 1) {
      let num = 0, dm = 0, dg = 0;
      for (let my = y0; my < y1; my += 1) {
        for (let mx = 0; mx < MW; mx += 1) {
          const m = mesh[((my * MW + mx) * 4) + 1] - meshMean;
          const gx = ((mx + shift) % MW + MW) % MW;
          const g = google[((my * MW + gx) * 4) + 1] - googleMean;
          num += m * g;
          dm += m * m;
          dg += g * g;
        }
      }
      // A flat band carries no shape: the correlation of it is undefined, not a number.
      const denom = Math.sqrt(dm * dg);
      scores.push({ shift, score: denom > 0 ? num / denom : 0 });
    }
    let best = scores[0];
    for (const s of scores) if (s.score > best.score) best = s;
    // A parabola through the peak gives the sub-pixel position.
    const at = shift => (scores.find(s => s.shift === shift) || { score: 0 }).score;
    const left = at(best.shift - 1), right = at(best.shift + 1);
    const denom = left - 2 * best.score + right;
    const fine = denom !== 0 ? best.shift + (0.5 * (left - right)) / denom : best.shift;
    // The same question in the vertical: how far the horizon sits above or below.
    const vScores = [];
    for (let shift = -20; shift <= 20; shift += 1) {
      let num = 0, dm = 0, dg = 0;
      for (let my = y0; my < y1; my += 1) {
        const gy = Math.min(MH - 1, Math.max(0, Math.round(my + shift)));
        for (let mx = 0; mx < MW; mx += 1) {
          const m = mesh[((my * MW + mx) * 4) + 1] - meshMean;
          const g = google[((gy * MW + mx) * 4) + 1] - googleMean;
          num += m * g;
          dm += m * m;
          dg += g * g;
        }
      }
      const denom = Math.sqrt(dm * dg);
      vScores.push({ shift, score: denom > 0 ? num / denom : 0 });
    }
    let vBest = vScores[0];
    for (const s of vScores) if (s.score > vBest.score) vBest = s;
    const vAt = shift => (vScores.find(s => s.shift === shift) || { score: 0 }).score;
    const vLeft = vAt(vBest.shift - 1), vRight = vAt(vBest.shift + 1);
    const vDenom = vLeft - 2 * vBest.score + vRight;
    const vFine = vDenom !== 0 ? vBest.shift + (0.5 * (vLeft - vRight)) / vDenom : vBest.shift;
    return { shift: fine, score: best.score, vShift: vFine, vScore: vBest.score };
  }

  // Lowe ratio test, then RANSAC on a circular-translation model: the two compass panoramas differ
  // by a heading shift (wrap-around) and a horizon shift, so one match proposes the whole transform.
  function siftMatch(a, b, W, H) {
    const pairs = [];
    for (let i = 0; i < a.length; i += 1) {
      let best = Infinity, second = Infinity, bi = -1;
      const da = a[i].desc;
      for (let j = 0; j < b.length; j += 1) {
        let d = 0;
        const db = b[j].desc;
        // The squared distance only grows, so once it passes the runner-up the rest of
        // the 128 dimensions cannot change the verdict and are skipped. That turns the
        // brute-force comparison from a full scan into a handful of dimensions.
        const limit = second;
        for (let c = 0; c < 128; c += 1) {
          const t = da[c] - db[c];
          d += t * t;
          if (d >= limit) break;
        }
        if (d < best) { second = best; best = d; bi = j; } else if (d < second) second = d;
      }
      // Lowe's ratio test. The mesh render and the photo never look identical, so the
      // threshold is a little looser than the textbook 0.7: too strict and the handful of
      // genuine correspondences is thrown away with the noise.
      if (bi >= 0 && best < 0.8 * second) {
        let du = b[bi].x - a[i].x;
        du = ((du % W) + W) % W;
        if (du > W / 2) du -= W;
        pairs.push({ du, dv: b[bi].y - a[i].y });
      }
    }
    if (pairs.length < 4) return { pairs: pairs.length, inliers: 0, du: 0, dv: 0, rms: 0 };
    const wrap = d => { d = ((d % W) + W) % W; return d > W / 2 ? d - W : d; };
    let bestSet = null;
    for (let it = 0; it < 300; it += 1) {
      const h = pairs[(Math.random() * pairs.length) | 0];
      const set = [];
      for (const p of pairs) if (Math.abs(wrap(p.du - h.du)) <= 2 && Math.abs(p.dv - h.dv) <= 2) set.push(p);
      if (!bestSet || set.length > bestSet.length) bestSet = set;
    }
    // The first consensus is only a seed: re-fitting on its inliers and collecting
    // the matches around the new estimate tightens the shift, and a second round
    // usually finds a few more matches the first one missed.
    let du = 0, dv = 0;
    let inliers = bestSet;
    for (let round = 0; round < 4; round += 1) {
      let sx = 0, sy = 0, sdv = 0;
      for (const p of inliers) {
        const ang = (p.du / W) * 2 * Math.PI;
        sx += Math.cos(ang); sy += Math.sin(ang);
        sdv += p.dv;
      }
      const ndu = (Math.atan2(sy, sx) / (2 * Math.PI)) * W;
      const ndv = sdv / inliers.length;
      const refined = pairs.filter(p => Math.abs(wrap(p.du - ndu)) <= 1.5 && Math.abs(p.dv - ndv) <= 1.5);
      du = ndu;
      dv = ndv;
      if (refined.length <= inliers.length) break;
      inliers = refined;
    }
    // The median of the inliers, not their mean: a stray match that slipped into the
    // consensus would drag a mean around, but it cannot move a median much.
    const unwrapped = inliers.map(p => du + wrap(p.du - du)).sort((a, b) => a - b);
    const mid = unwrapped.length >> 1;
    du = unwrapped.length % 2 ? unwrapped[mid] : (unwrapped[mid - 1] + unwrapped[mid]) / 2;
    dv = inliers.map(p => p.dv).sort((a, b) => a - b)[mid];
    // How far the inliers sit from the fitted shift: a tight residual means the two
    // panoramas really do line up, a loose one means the consensus is noise.
    let sum = 0;
    for (const p of inliers) {
      const ex = wrap(p.du - du), ey = p.dv - dv;
      sum += ex * ex + ey * ey;
    }
    const rms = inliers.length ? Math.sqrt(sum / inliers.length) : 0;
    return { pairs: pairs.length, inliers: inliers.length, du, dv, rms };
  }

  // Resolves once every tileset has been loaded for a couple of consecutive checks, so the
  // mesh really is what the eye point sees; times out quietly so alignment can never hang.
  function waitForTiles(timeout) {
    return new Promise(resolve => {
      const start = performance.now();
      let calm = 0;
      const check = () => {
        let loading = false;
        try {
          const primitives = viewer.scene.primitives;
          for (let i = 0; i < primitives.length; i += 1) {
            const primitive = primitives.get(i);
            if (primitive && typeof primitive.tilesLoaded === "boolean" && !primitive.tilesLoaded) {
              loading = true;
              break;
            }
          }
          if (!loading && viewer.scene.globe && viewer.scene.globe.tilesLoaded === false) loading = true;
        } catch {
          loading = false;
        }
        const elapsed = performance.now() - start;
        if (!loading) calm += 1;
        else calm = 0;
        if (elapsed > 800 && (calm >= 2 || elapsed > timeout)) resolve(calm >= 2);
        else {
          viewer.scene.requestRender();
          setTimeout(check, 350);
        }
      };
      setTimeout(check, 800);
    });
  }

  // Alignment never blocks the view: the pano is shown immediately and the mesh sweep runs
  // once the tiles around the eye point have streamed in. The four-heading sweep and the
  // camera restore happen inside one synchronous task, so no intermediate frame is painted.
  async function scheduleAlign(target) {
    try {
      await waitForTiles(12000);
      if (view !== target || !attach()) return;
      // Street-level tiles stream in after the view opens; re-measure the surface under the
      // pano once they are in, and move the eye point with it if the first pick was coarse.
      const refined = measureGround(target.lat, target.lng, target.height);
      if (refined !== null && Math.abs(refined - target.ground) > 0.5
        && (target.googleGround === null || Math.abs(refined - target.googleGround) <= 60)) {
        target.ground = refined;
        target.height = refined + target.stand;
        if (target.entered) {
          const C = cesium();
          viewer.camera.setView({
            destination: C.Cartesian3.fromDegrees(target.lng, target.lat, target.height),
            orientation: { heading: viewer.camera.heading, pitch: viewer.camera.pitch, roll: 0 }
          });
          viewer.scene.requestRender();
        }
        emit("view-height", { panoId: target.panoId, eyeHeight: target.height, groundHeight: target.ground });
      }
      if (!target.imageData) {
        try {
          target.imageData = target.canvas.getContext("2d", { willReadFrequently: true })
            .getImageData(0, 0, target.imageWidth, target.imageHeight);
        } catch {
          target.imageData = null;
        }
      }
      const result = computeAlignment(target);
      if (result) {
        target.alignment = result;
        if (result.accepted) target.alignOffset = result.offset;
        target.alignPitch = result.pitchAccepted ? result.pitchOffset : 0;
        emit("view-aligned", { panoId: target.panoId, alignOffset: target.alignOffset, alignPitch: target.alignPitch, alignment: result });
      }
    } catch {
      /* the pose heading is already correct; alignment only refines it */
    } finally {
      if (view === target) target.imageData = null;
    }
  }

  // Alignment by rendering the mesh as a panorama: from the eye point the mesh is sampled into an
  // equirect in world-compass space, the Google equirect is resampled into the same space, and SIFT
  // keypoints/descriptors are extracted from both. Ratio-test matches are fitted with RANSAC to a
  // circular translation (heading shift + horizon shift), so the correction comes from verified
  // feature correspondences rather than a correlation peak that a repetitive facade can fake.
  const MESH_PANO_W = 384;
  const MESH_PANO_H = 192;
  const MESH_FRAME = 160;
  const MESH_MAX_HEADINGS = 16;

  function buildMeshPano(target, eye) {
    const C = cesium();
    const camera = viewer.camera;
    const canvas = viewer.scene.canvas;
    const MW = MESH_PANO_W, MH = MESH_PANO_H;
    const out = new Uint8ClampedArray(MW * MH * 4);
    const FS = MESH_FRAME;
    const tmp = document.createElement("canvas");
    tmp.width = FS;
    tmp.height = FS;
    const ctx = tmp.getContext("2d", { willReadFrequently: true });
    // The angular spans of the frame are the site's own frustum, read off the camera
    // instead of assumed. The old fixed 100 degree square frame claimed twice the
    // real horizontal span and three times the vertical one, so every pixel was
    // filed under the wrong compass bearing and the matcher compared two different
    // parts of the world - which is why the alignment rarely agreed on a shift.
    const tan = lensTan(
      Number.isFinite(camera.frustum?.fov) ? camera.frustum.fov : Math.PI / 3,
      canvas.width / Math.max(1, canvas.height)
    );
    const halfFov = (Math.atan(tan[0]) * 180) / Math.PI;
    const halfFovRad = Math.atan(tan[0]);
    const halfV = (Math.atan(tan[1]) * 180) / Math.PI;
    // Frames are spaced so that they overlap. A gap would leave a black wedge in the
    // equirect and throw away the keypoints behind it.
    const headings = Math.max(4, Math.min(MESH_MAX_HEADINGS, Math.ceil(360 / Math.max(1, 2 * halfFov)) + 1));
    // Every frame is kept, and the equirect is filled from the frames afterwards. Filling
    // it the other way round - scattering each frame's pixels into the equirect - puts
    // every feature half a pixel off its true place, and a systematic error of a few
    // degrees is exactly what the matcher cannot tolerate.
    const frames = [];
    for (let hi = 0; hi < headings; hi += 1) {
      const hdeg = (hi * 360) / headings;
      camera.setView({ destination: eye, orientation: { heading: C.Math.toRadians(hdeg), pitch: 0, roll: 0 } });
      viewer.render();
      ctx.drawImage(canvas, 0, 0, FS, FS);
      frames.push({ hrad: (hdeg * Math.PI) / 180, data: ctx.getImageData(0, 0, FS, FS).data });
    }
    for (let my = 0; my < MH; my += 1) {
      const elev = (0.5 - (my + 0.5) / MH) * Math.PI;
      const tanElev = Math.tan(elev);
      for (let mx = 0; mx < MW; mx += 1) {
        const compass = ((mx + 0.5) / MW) * 2 * Math.PI;
        let bestD = Infinity;
        let bestFrame = null;
        let bx = 0, by = 0;
        for (const frame of frames) {
          let d = compass - frame.hrad;
          d = ((d % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
          if (d > Math.PI) d -= 2 * Math.PI;
          const ad = Math.abs(d);
          if (ad > halfFovRad) continue;
          // The frame's own horizontal offset and how far up or down the ray points.
          const s = Math.tan(d);
          const t = tanElev * Math.sqrt(1 + s * s);
          if (Math.abs(s) > tan[0] || Math.abs(t) > tan[1]) continue;
          // The frame whose centre the ray is closest to is the least distorted, so it
          // is the one that wins the pixel.
          if (ad >= bestD) continue;
          bestD = ad;
          bestFrame = frame;
          bx = ((s / tan[0] + 1) / 2) * FS - 0.5;
          by = ((1 - t / tan[1]) / 2) * FS - 0.5;
        }
        if (!bestFrame) continue;
        // Bilinear from the frame, so the equirect is a smooth image and not a field of
        // hard blocks: nearest-neighbour upsampling would sharpen the mesh into
        // something the photo never looks like.
        const x0 = Math.floor(bx), y0 = Math.floor(by);
        const fx = bx - x0, fy = by - y0;
        const xa = Math.min(FS - 1, Math.max(0, x0)), xb2 = Math.min(FS - 1, Math.max(0, x0 + 1));
        const ya = Math.min(FS - 1, Math.max(0, y0)), yb2 = Math.min(FS - 1, Math.max(0, y0 + 1));
        const d = bestFrame.data;
        const o = (my * MW + mx) * 4;
        for (let c = 0; c < 3; c += 1) {
          const top = d[(ya * FS + xa) * 4 + c] * (1 - fx) + d[(ya * FS + xb2) * 4 + c] * fx;
          const bottom = d[(yb2 * FS + xa) * 4 + c] * (1 - fx) + d[(yb2 * FS + xb2) * 4 + c] * fx;
          out[o + c] = top * (1 - fy) + bottom * fy;
        }
        out[o + 3] = 255;
      }
    }
    return { data: out, halfFov, halfV, headings };
  }

  function googleCompassPano(target) {
    const { data, width: W, height: H } = target.imageData;
    const MW = MESH_PANO_W, MH = MESH_PANO_H;
    const out = new Uint8ClampedArray(MW * MH * 4);
    const pose = (target.poseHeading * Math.PI) / 180;
    for (let my = 0; my < MH; my += 1) {
      const v = (my + 0.5) / MH;
      const fy = v * H - 0.5;
      const y0 = Math.floor(fy), dy = fy - y0;
      const ya = Math.max(0, Math.min(H - 1, y0));
      const yb = Math.max(0, Math.min(H - 1, y0 + 1));
      for (let mx = 0; mx < MW; mx += 1) {
        const compass = ((mx + 0.5) / MW) * 2 * Math.PI;
        let ug = (compass - pose + Math.PI) / (2 * Math.PI);
        ug -= Math.floor(ug);
        const fx = ug * W - 0.5;
        const x0 = Math.floor(fx), dx = fx - x0;
        const xa = ((x0 % W) + W) % W, xb = (xa + 1) % W;
        const o = (my * MW + mx) * 4;
        for (let c = 0; c < 3; c += 1) {
          const top = data[(ya * W + xa) * 4 + c] * (1 - dx) + data[(ya * W + xb) * 4 + c] * dx;
          const bottom = data[(yb * W + xa) * 4 + c] * (1 - dx) + data[(yb * W + xb) * 4 + c] * dx;
          out[o + c] = top * (1 - dy) + bottom * dy;
        }
        out[o + 3] = 255;
      }
    }
    return out;
  }

  function computeAlignment(target) {
    if (!target.imageData || !viewer) return null;
    const C = cesium();
    const started = performance.now();
    const camera = viewer.camera;
    const controller = viewer.scene.screenSpaceCameraController;
    const collision = controller ? controller.enableCollisionDetection : undefined;
    const restore = {
      position: C.Cartesian3.clone(camera.positionWC),
      orientation: { heading: camera.heading, pitch: camera.pitch, roll: camera.roll }
    };
    const eye = C.Cartesian3.fromDegrees(target.lng, target.lat, target.height);
    const skip = reason => ({ offset: 0, pitchOffset: 0, pitchAccepted: false, pitchConfidence: null, score: null, confidence: null, accepted: false, reason, seconds: Math.round(performance.now() - started) });
    if (controller) controller.enableCollisionDetection = false;
    sweeping = true;
    try {
      camera.cancelFlight?.();
      const MW = MESH_PANO_W, MH = MESH_PANO_H;
      const mesh = buildMeshPano(target, eye);
      camera.setView({ destination: restore.position, orientation: restore.orientation });
      viewer.render();
      const googlePano = googleCompassPano(target);
      // Only the elevations the mesh render actually reaches carry signal: the frame
      // spans halfV degrees above and below the horizon, so keypoints outside that
      // band have nothing to correspond to and only dilute the ratio test.
      const band = {
        y0: Math.max(0, Math.floor(MH * (0.5 - mesh.halfV / 180))),
        y1: Math.min(MH, Math.ceil(MH * (0.5 + mesh.halfV / 180)))
      };
      const mk = siftFeatures(siftGray(mesh.data, MW, MH), MW, MH, band);
      // The mesh render is band-limited by the frame it was drawn into, so the photo is
      // softened by the same amount before the two are compared: the same corner has to
      // look the same sharpness in both, or the descriptors never agree.
      const blurX = (360 * MESH_FRAME) / (MW * 2 * mesh.halfFov);
      const blurY = (180 * MESH_FRAME) / (MH * 2 * mesh.halfV);
      const photo = blurSepXY(toGray(googlePano, MW, MH), MW, MH,
        Math.max(0.35, blurX / 2), Math.max(0.35, blurY / 2));
      const gk = siftFeatures(standardise(photo), MW, MH, band);
      if (mk.length < 4 || gk.length < 4) return skip("too few SIFT keypoints in the horizon band");
      const fit = siftMatch(mk, gk, MW, MH);
      const ratio = fit.pairs ? fit.inliers / fit.pairs : 0;
      // The content gives the shift, the features confirm it: the correlation peak has
      // to sit on top of the SIFT consensus, and only then is the shift believed.
      const corr = correlateShift(mesh.data, googlePano, MW, MH, band);
      const agree = Math.abs(corr.shift - fit.du) <= 8;
      // The horizontal shift is read from the pixels - that is where the sub-pixel
      // accuracy comes from - but only after the features have confirmed it.
      const du = agree ? corr.shift : fit.du;
      // The vertical shift comes from the feature consensus: the mesh is rendered
      // through perspective frames, which compress the elevation away from their
      // centre, so a pixel correlation in the vertical reads a bias, not a horizon.
      const dv = fit.dv;
      const offset = (du / MW) * 360;
      const pitchOffset = (dv / MH) * 180;
      // Trust the fit only when enough RANSAC inliers agree on one circular shift, the
      // content correlation agrees with them, and the peak is a real one. The heading
      // bound only has to stop a half-turn flip, which would put the panorama on the
      // wrong side of the street: Google's own pose heading can be tens of degrees off.
      const accepted = fit.inliers >= 6 && ratio >= 0.25 && fit.rms <= 2 && agree
        && corr.score >= 0.3 && Math.abs(offset) <= 90 && Math.abs(pitchOffset) <= 12;
      return {
        method: "sift",
        offset,
        pitchOffset,
        pitchAccepted: accepted,
        pitchConfidence: fit.inliers,
        keypoints: { mesh: mk.length, google: gk.length },
        matches: fit.pairs,
        inliers: fit.inliers,
        residual: +fit.rms.toFixed(2),
        correlation: +corr.score.toFixed(4),
        pitchCorrelation: +corr.vScore.toFixed(4),
        consensus: +(fit.du / MW * 360).toFixed(3),
        coverage: { halfFov: +mesh.halfFov.toFixed(1), halfV: +mesh.halfV.toFixed(1), headings: mesh.headings },
        score: +ratio.toFixed(3),
        mean: null,
        confidence: fit.inliers,
        accepted,
        reason: accepted ? "SIFT inliers agree on one shift" : "too few SIFT inliers, kept Google's pose",
        seconds: Math.round(performance.now() - started)
      };
    } catch (error) {
      camera.setView({ destination: restore.position, orientation: restore.orientation });
      viewer.render();
      return skip(error instanceof Error ? error.message : String(error));
    } finally {
      if (controller) controller.enableCollisionDetection = collision;
      sweeping = false;
    }
  }

  /* ---- view lifecycle ---- */

  // Google's elevation/cameraHeight pair is not reliable on this site: one Wylie Rd pano
  // reports cameraHeight 17.5 m, which would put the eye above the tree canopy while the
  // photo is plainly shot from the sidewalk. The surface directly under the pano (road,
  // pavement or bridge deck) is measured from the mesh instead, straight from above so the
  // depth pick cannot land on a facade. Synchronous: no intermediate frame is painted.
  function measureGround(lat, lng, nearHeight) {
    const C = cesium();
    const camera = viewer.camera;
    const controller = viewer.scene.screenSpaceCameraController;
    const collision = controller ? controller.enableCollisionDetection : undefined;
    const restore = {
      position: C.Cartesian3.clone(camera.positionWC),
      orientation: { heading: camera.heading, pitch: camera.pitch, roll: camera.roll }
    };
    if (controller) controller.enableCollisionDetection = false;
    sweeping = true;
    let height = null;
    try {
      camera.cancelFlight?.();
      const canvas = viewer.scene.canvas;
      camera.setView({
        destination: C.Cartesian3.fromDegrees(lng, lat, (Number.isFinite(nearHeight) ? nearHeight : 40) + 120),
        orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 }
      });
      viewer.scene.requestRender();
      viewer.render();
      const at = new C.Cartesian2(canvas.clientWidth / 2, canvas.clientHeight / 2);
      let world = null;
      try {
        world = viewer.scene.pickPosition(at);
      } catch {
        world = null;
      }
      if (world) height = C.Cartographic.fromCartesian(world).height;
    } catch {
      height = null;
    }
    camera.setView({ destination: restore.position, orientation: restore.orientation });
    viewer.scene.requestRender();
    try {
      viewer.render();
    } catch {
      /* no WebGL context to draw with */
    }
    if (controller && typeof collision === "boolean") controller.enableCollisionDetection = collision;
    sweeping = false;
    return Number.isFinite(height) ? height : null;
  }

  async function loadView(message) {
    if (!attach()) throw new Error("Open3DHK's Cesium viewer is not ready.");
    const bytes = message.bytes;
    const length = bytes instanceof ArrayBuffer ? bytes.byteLength : bytes?.length ?? 0;
    if (length < 12 || length > 64 * 1024 * 1024) throw new Error("The panorama image data is empty or too large.");
    const where = core.parseCoordinates(message.lat, message.lng);
    const poseHeading = core.normalizeHeading(message.poseHeading);
    const reported = Number.isFinite(message.cameraHeight) ? message.cameraHeight : EYE_FALLBACK;
    // A car/trekker camera stands 1.2–4 m above the surface it was shot from; anything else
    // in that field is a datum artefact, not a camera on stilts.
    const stand = reported >= 1.2 && reported <= 4 ? reported : EYE_FALLBACK;
    const googleGround = Number.isFinite(message.elevation) ? message.elevation : null;
    const googleEye = googleGround === null ? null : googleGround + reported;
    let ground = measureGround(where.lat, where.lng, googleEye);
    if (ground === null || (googleGround !== null && Math.abs(ground - googleGround) > 60)) ground = googleGround;
    if (ground === null) ground = 0;
    const height = ground + stand;
    const alpha = Math.min(1, Math.max(0.15, Number(message.alpha) || 0.8));
    const neighbours = Array.isArray(message.neighbours) ? message.neighbours : [];
    viewLoading = true;
    try {
      const bitmap = await createImageBitmap(new Blob([bytes], { type: message.mime || "image/jpeg" }));
      const equirect = document.createElement("canvas");
      equirect.width = bitmap.width;
      equirect.height = bitmap.height;
      const context = equirect.getContext("2d", { willReadFrequently: true });
      context.drawImage(bitmap, 0, 0);
      bitmap.close();
      ensureLens();
      // Replacing an already-entered view keeps the camera exactly where the user left it —
      // same heading, pitch and zoom — and only swaps the imagery at the new pano's eye point.
      // No fly-out/fly-in, no reset to the overview.
      const prev = view;
      const keep = prev?.entered ? {
        heading: viewer.camera.heading,
        pitch: viewer.camera.pitch,
        fov: Number.isFinite(viewer.camera.frustum?.fov) ? viewer.camera.frustum.fov : null,
        zoom: prev.zoom ?? 1,
        baseFov: prev.baseFov,
        restore: prev.restore
      } : null;
      clearBalls();
      if (gl && prev?.texture) {
        try {
          gl.deleteTexture(prev.texture);
        } catch {
          /* context gone */
        }
      }
      const texture = uploadTexture(equirect);
      view = {
        panoId: message.panoId, lat: where.lat, lng: where.lng, height, ground, stand, googleGround, poseHeading, alpha, neighbours,
        canvas: equirect, imageWidth: equirect.width, imageHeight: equirect.height, texture,
        alignOffset: 0, alignPitch: 0, alignment: null, entered: Boolean(keep), restore: keep ? keep.restore : null,
        baseFov: keep ? (keep.baseFov ?? keep.fov) : null, zoom: keep ? keep.zoom : 1,
        want: null, imageData: null
      };
      // Reaching a new panorama ends any walk that was looking for one.
      const walkedTo = walkTarget;
      walkTarget = null;
      emit("view-loaded", {
        panoId: view.panoId, lat: view.lat, lng: view.lng, width: view.imageWidth, height: view.imageHeight, alpha: view.alpha,
        alignOffset: 0, alignment: null, eyeHeight: height, groundHeight: ground, googleEyeHeight: googleEye,
        cameraHeight: stand, neighbours: neighbours.length, keptPose: Boolean(keep)
      });
      if (walkedTo) placeWalkPin();
      emitWalkState();
      if (keep) {
        const C = cesium();
        lockControls(true);
        viewer.camera.cancelFlight?.();
        viewer.camera.setView({
          destination: C.Cartesian3.fromDegrees(view.lng, view.lat, view.height),
          orientation: { heading: keep.heading, pitch: keep.pitch, roll: 0 }
        });
        if (keep.fov !== null && Number.isFinite(viewer.camera.frustum?.fov)) viewer.camera.frustum.fov = keep.fov;
        view.want = { heading: viewer.camera.heading, pitch: viewer.camera.pitch, fov: viewer.camera.frustum?.fov };
        look = null;
        if (lens) {
          lens.style.display = "block";
          lens.style.opacity = String(view.alpha);
        }
        if (viewer.scene.canvas) viewer.scene.canvas.style.cursor = "grab";
    paintLens();
    placeBalls();
    syncSiteTags();
    viewer.scene.requestRender();
        const angles = core.fovDegrees(Number.isFinite(viewer.camera.frustum?.fov) ? viewer.camera.frustum.fov : Math.PI / 3,
          (lens?.width || viewer.scene.canvas.width) / Math.max(1, lens?.height || viewer.scene.canvas.height));
        emit("view-entered", {
          panoId: view.panoId,
          compass: core.normalizeHeading(C.Math.toDegrees(viewer.camera.heading)),
          pitch: C.Math.toDegrees(viewer.camera.pitch),
          horizontalFov: angles.horizontal,
          verticalFov: angles.vertical
        });
      } else {
        const queued = pendingEnter;
        pendingEnter = null;
        if (queued) enterView(queued);
      }
      scheduleAlign(view);
    } finally {
      viewLoading = false;
    }
  }

  function lockControls(on) {
    if (!viewer) return;
    const controller = viewer.scene.screenSpaceCameraController;
    if (!controller) return;
    if (on) {
      if (!savedControls) {
        savedControls = {
          rotate: controller.enableRotate, translate: controller.enableTranslate,
          zoom: controller.enableZoom, tilt: controller.enableTilt, look: controller.enableLook,
          collision: controller.enableCollisionDetection
        };
      }
      controller.enableRotate = controller.enableTranslate = controller.enableZoom = controller.enableTilt = controller.enableLook = false;
      // Without this, Cesium lifts the camera to sampled tile height + 40 m; the eye point
      // then sits hundreds of metres above the street and the mesh behind is a bird's view.
      controller.enableCollisionDetection = false;
    } else if (savedControls) {
      controller.enableRotate = savedControls.rotate;
      controller.enableTranslate = savedControls.translate;
      controller.enableZoom = savedControls.zoom;
      controller.enableTilt = savedControls.tilt;
      controller.enableLook = savedControls.look;
      if (typeof savedControls.collision === "boolean") controller.enableCollisionDetection = savedControls.collision;
      savedControls = null;
    }
  }

  function enterView(message = {}) {
    if (!attach()) throw new Error("Open3DHK's Cesium viewer is not ready.");
    if (!view) {
      pendingEnter = message;
      throw new Error("Load the panorama into the 3D scene first.");
    }
    const C = cesium();
    const camera = viewer.camera;
    if (!view.restore) {
      view.restore = {
        position: C.Cartesian3.clone(camera.positionWC),
        orientation: { heading: camera.heading, pitch: camera.pitch, roll: camera.roll }
      };
    }
    const compass = core.normalizeHeading(message.compass ?? view.poseHeading);
    const pitch = Math.max(-80, Math.min(80, Number(message.pitch) || 0));
    if (view.baseFov === null && Number.isFinite(camera.frustum?.fov)) view.baseFov = camera.frustum.fov;
    lockControls(true);
    // The site starts an intro flight when the map becomes visible; it would keep pulling
    // the camera away from the eye point.
    camera.cancelFlight?.();
    camera.setView({
      destination: C.Cartesian3.fromDegrees(view.lng, view.lat, view.height),
      orientation: { heading: C.Math.toRadians(compass), pitch: C.Math.toRadians(pitch), roll: 0 }
    });
    view.entered = true;
    syncSiteTags();
    view.want = { heading: camera.heading, pitch: camera.pitch, fov: camera.frustum?.fov };
    look = null;
    if (lens) {
      lens.style.display = "block";
      lens.style.opacity = String(view.alpha);
    }
    if (viewer.scene.canvas) viewer.scene.canvas.style.cursor = "grab";
    paintLens();
    placeBalls();
    viewer.scene.requestRender();
    const angles = core.fovDegrees(Number.isFinite(camera.frustum?.fov) ? camera.frustum.fov : Math.PI / 3,
      (lens?.width || viewer.scene.canvas.width) / Math.max(1, lens?.height || viewer.scene.canvas.height));
    emit("view-entered", {
      panoId: view.panoId, compass, pitch,
      horizontalFov: angles.horizontal, verticalFov: angles.vertical
    });
    emitWalkState();
  }

  function leaveView() {
    if (!view || !view.entered || !attach()) return;
    const camera = viewer.camera;
    view.entered = false;
    lastPose = null;
    syncSiteTags();
    look = null;
    hideBalls();
    if (labelsHost) labelsHost.style.display = "none";
    if (groundHost) groundHost.style.display = "none";
    if (hl3dCanvas) hl3dCanvas.style.display = "none";
    if (lens) lens.style.display = "none";
    if (viewer.scene.canvas) viewer.scene.canvas.style.cursor = "";
    if (view.zoom !== 1 && view.baseFov !== null && Number.isFinite(camera.frustum?.fov)) camera.frustum.fov = view.baseFov;
    view.zoom = 1;
    lockControls(false);
    camera.setView({ destination: view.restore.position, orientation: view.restore.orientation });
    clearWalk();
    viewer.scene.requestRender();
    emit("view-left", { panoId: view.panoId });
  }

  function destroyView() {
    if (!view) return;
    if (view.entered) leaveView();
    clearBalls();
    if (gl && view.texture) {
      try {
        gl.deleteTexture(view.texture);
      } catch {
        /* context gone */
      }
    }
    view = undefined;
    syncSiteTags();
  }

  function setViewAlpha(message) {
    if (!view || !attach()) throw new Error("Load the panorama into the 3D scene first.");
    const alpha = Math.min(1, Math.max(0.15, Number(message.alpha) || view.alpha));
    view.alpha = alpha;
    if (lens) lens.style.opacity = String(alpha);
    viewer.scene.requestRender();
    emit("view-alpha", { alpha });
  }

  /* ---- point-to-go: aim at the photo, walk the target with the keyboard ---- */

  const WALK_STEP_M = 5;
  const WALK_FINE_M = 1;
  const WALK_REACH_M = 25;
  const WALK_PIN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a7 7 0 0 0-7 7c0 5.2 7 13 7 13s7-7.8 7-13a7 7 0 0 0-7-7Zm0 9.6A2.6 2.6 0 1 1 12 6.4a2.6 2.6 0 0 1 0 5.2Z"/></svg>';

  // Invert a lens pixel through the basis the shader uses (dir = fwd + right·nx·tanH + up·ny·tanV)
  // and take the ground position the ray points at, so a click on the photo names a place to stand.
  // A ray that never meets the street (sky, upper floors) still resolves to the road ahead of it.
  function groundUnderPixel(clientX, clientY) {
    if (!view?.entered || !lens?.clientWidth || !lens?.clientHeight) return null;
    const rect = lens.getBoundingClientRect();
    if (!(rect.width > 1 && rect.height > 1)) return null;
    const h = viewer.camera.heading, p = viewer.camera.pitch;
    const sh = Math.sin(h), ch = Math.cos(h), sp = Math.sin(p), cp = Math.cos(p);
    const fwd = [sh * cp, ch * cp, sp], right = [ch, -sh, 0], up = [-sh * sp, -ch * sp, cp];
    const fov = Number.isFinite(viewer.camera.frustum?.fov) ? viewer.camera.frustum.fov : Math.PI / 3;
    const [tanH, tanV] = lensTan(fov, lens.width / lens.height);
    const nx = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ny = 1 - ((clientY - rect.top) / rect.height) * 2;
    const dx = fwd[0] + right[0] * nx * tanH + up[0] * ny * tanV;
    const dy = fwd[1] + right[1] * nx * tanH + up[1] * ny * tanV;
    const dz = fwd[2] + right[2] * nx * tanH + up[2] * ny * tanV;
    const hl = Math.hypot(dx, dy);
    if (!(hl > 1e-6)) return null;
    const ux = dx / hl, uy = dy / hl, uz = dz / Math.hypot(dx, dy, dz);
    const stand = Number.isFinite(view.stand) && view.stand > 0 ? view.stand : 2.5;
    // Where the sight line meets the street; looking at the horizon (or above it) walks a full step
    // block instead, so an aim at a distant tower still moves you toward it.
    const range = Math.min(120, Math.max(8, stand / Math.max(0.05, -uz)));
    const at = core.offsetByMetres(view.lat, view.lng, ux * range, uy * range);
    return { lat: at.lat, lng: at.lng, range, east: ux, north: uy };
  }

  // Ask Google for imagery at a place and remember it as the point the keyboard walks from.
  // Held keys repeat ~30 times a second, so a walk asks once the movement stops: Google refuses
  // callers that hammer the search endpoint, and only the final position matters.
  let walkAskTimer = null;
  function goTo(lat, lng, reason) {
    if (!view?.entered) return;
    const compass = core.normalizeHeading(cesium().Math.toDegrees(viewer.camera.heading));
    walkTarget = { lat, lng };
    const dist = core.preciseMetres(view.lat, view.lng, lat, lng);
    const ask = () => emit("ground-picked", {
      lat, lng, compass, reason,
      offsetMeters: Math.round(dist * 10) / 10,
      compassPoint: core.compassPoint(core.bearing(view.lat, view.lng, lat, lng))
    });
    clearTimeout(walkAskTimer);
    if (reason === "walk") walkAskTimer = setTimeout(ask, 260);
    else ask();
    placeWalkPin();
    emitWalkState();
    viewer.scene.requestRender();
  }

  // Metres along a ground direction: keys use the camera's own bearing (forward is where you look,
  // left/right strafe without turning), a click uses the bearing of the pixel it points at. Steps
  // come from WGS84 arc lengths, so a 5 m key is 5 m on the ground.
  function walkVec(east, north, metres) {
    if (!view?.entered) return;
    const step = Math.min(25, Math.max(0.5, Number(metres) || WALK_STEP_M));
    const from = walkTarget || { lat: view.lat, lng: view.lng };
    const at = core.offsetByMetres(from.lat, from.lng, east * step, north * step);
    goTo(at.lat, at.lng, "walk");
  }

  // Both the keys and a pointing click go the same way: they follow the link graph. A panorama that
  // Google links in that direction is taken straight away, using its own link bearing, which is the
  // same hop the chevron on the road offers. Only when no link points that way does the request
  // become a search, and the aimed point the thing that moves.
  function travel(want, east, north, metres) {
    if (!view?.entered) return;
    // Shift is the precision tool: it never hops and never reaches, it moves the aimed point by the
    // stated metre.
    const fine = Number(metres) < WALK_STEP_M;
    if (!fine && (view.neighbours || []).length) {
      const hop = core.neighbourForHeading({ neighbours: view.neighbours }, want);
      const to = hop?.neighbour;
      if (to && hop.gap <= 70 && to.panoId && Number.isFinite(to.lat) && Number.isFinite(to.lng)) {
        emit("ball-picked", { panoId: to.panoId, lat: to.lat, lng: to.lng, compass: want });
        return;
      }
    }
    // Nothing linked that way: a fresh aim asks the imagery a block ahead, and once a point is aimed
    // at, further presses creep toward it 5 m at a time.
    walkVec(east, north, fine || walkTarget ? metres : WALK_REACH_M);
  }

  function stepDir(forward, sideways, metres) {
    if (!view?.entered) return;
    const h = viewer.camera.heading;
    const east = forward * Math.sin(h) + sideways * Math.cos(h);
    const north = forward * Math.cos(h) - sideways * Math.sin(h);
    travel(core.normalizeHeading((Math.atan2(east, north) * 180) / Math.PI), east, north, metres);
  }

  function clearWalk() {
    walkTarget = null;
    placeWalkPin();
    emitWalkState();
  }

  function emitWalkState() {
    if (!view) return;
    emit("walk-state", {
      panoId: view.panoId,
      active: Boolean(walkTarget),
      lat: walkTarget?.lat ?? null,
      lng: walkTarget?.lng ?? null,
      offsetMeters: walkTarget ? Math.round(core.preciseMetres(view.lat, view.lng, walkTarget.lat, walkTarget.lng) * 10) / 10 : 0,
      compassPoint: walkTarget ? core.compassPoint(core.bearing(view.lat, view.lng, walkTarget.lat, walkTarget.lng)) : ""
    });
  }

  // The pin is drawn where the mesh actually is, so the target you see is the target you asked for.
  function placeWalkPin() {
    if (!walkTarget || !view?.entered || !viewer) {
      if (walkHost?.parentElement) walkHost.remove();
      walkHost = null;
      walkEl = null;
      return;
    }
    if (!walkHost || !walkHost.isConnected) {
      walkHost = document.createElement("div");
      walkHost.id = "svk-walk-target";
      walkHost.style.cssText = "position:fixed;left:0;top:0;width:100%;height:100%;pointer-events:none;overflow:hidden;z-index:9551;";
      walkEl = document.createElement("div");
      walkEl.className = "svk-walk-pin";
      walkEl.innerHTML = `${WALK_PIN}<span></span>`;
      walkHost.appendChild(walkEl);
      document.body.appendChild(walkHost);
    }
    const C = cesium();
    const transforms = C.SceneTransforms;
    const toWindow = transforms?.worldToWindowCoordinates || transforms?.wgs84ToWindowCoordinates;
    if (!toWindow) return;
    const stand = Number.isFinite(view.stand) && view.stand > 0 ? view.stand : 2.5;
    let level = (Number.isFinite(view.height) ? view.height : 0) - stand;
    try {
      const globe = viewer.scene?.globe;
      if (globe?.getHeight && C.Cartographic) {
        const gh = globe.getHeight(C.Cartographic.fromDegrees(walkTarget.lng, walkTarget.lat));
        if (Number.isFinite(gh) && Math.abs(gh - level) < 60) level = gh;
      }
    } catch { /* no terrain sample: keep the pano street level */ }
    const frame = viewer.scene.canvas.getBoundingClientRect();
    const point = C.Cartesian3.fromDegrees(walkTarget.lng, walkTarget.lat, level + 0.9);
    const eye = viewer.scene.camera;
    // Behind the eye there is no screen position for it at all.
    if (C.Cartesian3.dot(C.Cartesian3.subtract(point, eye.positionWC, new C.Cartesian3()), eye.directionWC) <= 0) {
      walkHost.style.display = "none";
      return;
    }
    const sp = toWindow(viewer.scene, point, new C.Cartesian2());
    if (!sp || !Number.isFinite(sp.x) || !Number.isFinite(sp.y)) {
      walkHost.style.display = "none";
      return;
    }
    // A target 5 m away on the street sits far below the frame while the camera is level, so an
    // unclamped pin is invisible exactly when it is needed. Ride the edge instead: the pin then
    // reads as a direction to walk rather than a spot you can see.
    walkHost.style.display = "block";
    const x = Math.round(Math.min(frame.right - 54, Math.max(frame.left + 54, frame.left + sp.x)));
    const y = Math.round(Math.min(frame.bottom - 12, Math.max(frame.top + 46, frame.top + sp.y)));
    walkEl.classList.toggle("svk-edge", Math.abs(x - (frame.left + sp.x)) > 1 || Math.abs(y - (frame.top + sp.y)) > 1);
    if (walkEl._sx !== x) { walkEl.style.left = `${x}px`; walkEl._sx = x; }
    if (walkEl._sy !== y) { walkEl.style.top = `${y}px`; walkEl._sy = y; }
    const dist = core.preciseMetres(view.lat, view.lng, walkTarget.lat, walkTarget.lng);
    const label = `${dist < 9.95 ? (Math.round(dist * 10) / 10).toFixed(1) : Math.round(dist)} m ${core.compassPoint(core.bearing(view.lat, view.lng, walkTarget.lat, walkTarget.lng))}`;
    if (walkEl.lastChild.textContent !== label) walkEl.lastChild.textContent = label;
  }

  const WALK_KEYS = {
    arrowup: [1, 0], w: [1, 0],
    arrowdown: [-1, 0], s: [-1, 0],
    arrowleft: [0, -1], a: [0, -1],
    arrowright: [0, 1], d: [0, 1]
  };

  window.addEventListener("keydown", event => {
    if (!event.isTrusted || !view?.entered || event.ctrlKey || event.metaKey || event.altKey) return;
    const el = event.target;
    if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return;
    const step = event.shiftKey ? WALK_FINE_M : WALK_STEP_M;
    const move = WALK_KEYS[String(event.key).toLowerCase()];
    if (move) {
      stepDir(move[0], move[1], step);
    } else if (event.key === "Enter") {
      const at = walkTarget || { lat: view.lat, lng: view.lng };
      goTo(at.lat, at.lng, "walk");
    } else if (event.key === "Backspace") {
      clearWalk();
      return;
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }, true);

  /* ---- Street View controls while standing at the eye point: drag looks, wheel zooms ---- */

  function canvasEvent(event) {
    if (!view?.entered || !viewer) return false;
    const path = event.composedPath ? event.composedPath() : [];
    // Clicks on a neighbour ball are navigation, not a look drag.
    if (path.some(node => node?.classList?.contains?.("svk-ball"))) return false;
    return path.includes(viewer.scene.canvas);
  }

  window.addEventListener("pointerdown", event => {
    // The site animates its intro with synthetic pointer/wheel events at the canvas centre;
    // only trusted input (a real user or the test harness) may steer the entered view.
    if (event.button !== 0 || !event.isTrusted || !canvasEvent(event)) return;
    const camera = viewer.camera;
    look = { id: event.pointerId, x: event.clientX, y: event.clientY, heading: camera.heading, pitch: camera.pitch, moved: 0 };
    if (viewer.scene.canvas) viewer.scene.canvas.style.cursor = "grabbing";
    event.preventDefault();
    event.stopPropagation();
  }, true);

  window.addEventListener("pointermove", event => {
    if (!look || !event.isTrusted || event.pointerId !== look.id) return;
    const canvas = viewer.scene.canvas;
    const fov = Number.isFinite(viewer.camera.frustum?.fov) ? viewer.camera.frustum.fov : Math.PI / 3;
    const aspect = (canvas.clientWidth || 1) / (canvas.clientHeight || 1);
    const perPixel = (2 * Math.atan(lensTan(fov, aspect)[0])) / Math.max(1, canvas.clientWidth);
    const heading = look.heading - (event.clientX - look.x) * perPixel;
    const pitch = Math.max(-1.4, Math.min(1.4, look.pitch + (event.clientY - look.y) * perPixel));
    viewer.camera.setView({ orientation: { heading, pitch, roll: 0 } });
    if (view?.want) { view.want.heading = viewer.camera.heading; view.want.pitch = viewer.camera.pitch; }
    look.moved = Math.max(look.moved, Math.abs(event.clientX - look.x), Math.abs(event.clientY - look.y));
    viewer.scene.requestRender();
    event.preventDefault();
    event.stopPropagation();
  }, true);

  const endLook = event => {
    if (!look || (event.pointerId !== undefined && event.pointerId !== look.id)) return;
    // Remember a gesture that never turned the pano: the click that follows it is "take me there".
    if (event.type === "pointerup") lookTap = { x: look.x, y: look.y, moved: look.moved, at: Date.now() };
    look = null;
    if (view?.entered && viewer?.scene?.canvas) viewer.scene.canvas.style.cursor = "grab";
    event.stopPropagation();
  };
  window.addEventListener("pointerup", endLook, true);
  window.addEventListener("pointercancel", endLook, true);

  // A look-drag ends in a click the site's feature picker would otherwise read as "open this
  // building", popping its popup and flying the camera away from the eye point. While inside the
  // 360 view, clicks and the compat mouse pair on the map canvas are ours alone.
  for (const kind of ["click", "mousedown", "mouseup", "dblclick"]) {
    window.addEventListener(kind, event => {
      if (!event.isTrusted || !canvasEvent(event)) return;
      // Clicking anywhere on the map other than an annotation clears the selection.
      if (kind === "click") {
        setSelectedBuilding(null);
        emit("view-select-building", { id: null });
        const tap = lookTap;
        lookTap = null;
        clearTimeout(aimTimer);
        aimTimer = null;
        // A single click that never turned the pano points at somewhere to go. A double click is the
        // site's own zoom gesture, so the aim waits just long enough to learn which one it was.
        if (tap && tap.moved <= 6 && event.detail < 2 && Date.now() - tap.at <= 1500) {
          const at = groundUnderPixel(event.clientX, event.clientY);
          if (at) {
            aimTimer = setTimeout(() => {
              aimTimer = null;
              travel(core.bearing(view.lat, view.lng, at.lat, at.lng), at.east, at.north, WALK_STEP_M);
            }, 240);
          }
        }
      }
      event.stopPropagation();
      event.preventDefault();
    }, true);
  }

  window.addEventListener("wheel", event => {
    if (!event.isTrusted || !canvasEvent(event)) return;
    const frustum = viewer.camera.frustum;
    if (!Number.isFinite(frustum?.fov) || !view.baseFov) return;
    view.zoom = Math.max(0.45, Math.min(2.2, (view.zoom || 1) * Math.exp(event.deltaY * 0.001)));
    frustum.fov = view.baseFov * view.zoom;
    if (view.want) view.want.fov = frustum.fov;
    viewer.scene.requestRender();
    event.preventDefault();
    event.stopPropagation();
  }, { capture: true, passive: false });

  // Lets a test compare what the lens actually drew against the equirect / Google's crop.
  function captureView() {
    if (!attach()) throw new Error("Open3DHK's Cesium viewer is not ready.");
    // requestRenderMode: without a request the render() call is a no-op and the canvas holds an old frame.
    viewer.scene.requestRender();
    viewer.render();
    try {
      emit("view-captured", {
        data: (lens || viewer.scene.canvas).toDataURL("image/jpeg", 0.9),
        mesh: viewer.scene.canvas.toDataURL("image/jpeg", 0.9),
        pose: {
          compass: core.normalizeHeading(cesium().Math.toDegrees(viewer.camera.heading)),
          pitch: cesium().Math.toDegrees(viewer.camera.pitch),
          height: viewer.camera.positionCartographic.height,
          entered: Boolean(view?.entered)
        }
      });
    } catch (error) {
      fail(error);
    }
  }

  // What the user sees: the mesh frame with the lens blended over it at the current opacity.
  /* Draw the painted street names into a 2D canvas for the exported view: every character is
   * placed on the road plane and scaled by its distance, so the saved image keeps the same
   * perspective as the live pano. */
  function drawPaintedRoadText(context, ratio) {
    if (!roadState.size || !lens?.clientWidth) return;
    const h = viewer.camera.heading, p = viewer.camera.pitch;
    const sh = Math.sin(h), ch = Math.cos(h), sp = Math.sin(p), cp = Math.cos(p);
    const fwd = [sh * cp, ch * cp, sp], right = [ch, -sh, 0], up = [-sh * sp, -ch * sp, cp];
    const fov = Number.isFinite(viewer.camera.frustum?.fov) ? viewer.camera.frustum.fov : Math.PI / 3;
    const w = lens.clientWidth, ht = lens.clientHeight;
    const [tanH, tanV] = lensTan(fov, w / Math.max(1, ht));
    const focal = w / (2 * tanH);
    const proj = (dx, dy, dz) => {
      const z = fwd[0] * dx + fwd[1] * dy + fwd[2] * dz;
      if (z <= 1.5) return null;
      const nx = (right[0] * dx + right[1] * dy + right[2] * dz) / (z * tanH);
      const ny = (up[0] * dx + up[1] * dy + up[2] * dz) / (z * tanV);
      return [((nx + 1) / 2) * w, ((1 - ny) / 2) * ht, z];
    };
    const paint = (st, text, metres, offsetMetres, weight, alpha) => {
      const chars = [...text];
      if (!chars.length) return;
      const step = metres * 1.25;
      const runLen = Math.max(0, chars.length - 1) * step;
      for (let i = 0; i < chars.length; i += 1) {
        const t = -runLen / 2 + (i + 0.5) * step;
        const cx = st.x + st.rE * t + st.rN * offsetMetres;
        const cy = st.y + st.rN * t - st.rE * offsetMetres;
        const pt = proj(cx, cy, st.z);
        if (!pt) continue;
        const ahead = proj(cx + st.rE * 0.5, cy + st.rN * 0.5, st.z);
        const ang = ahead ? Math.atan2(ahead[1] - pt[1], ahead[0] - pt[0]) : 0;
        const size = (metres / pt[2]) * focal;
        // Same vertical foreshortening the CSS ground scene applies to the live paint.
        const squash = Math.min(1, Math.max(0.08, (st.stretch * -st.z) / pt[2]));
        context.save();
        context.translate(pt[0] * ratio, pt[1] * ratio);
        context.rotate(ang);
        context.scale(1, squash);
        context.font = `${weight} ${(size * ratio).toFixed(1)}px 'Microsoft JhengHei', 'Segoe UI', Arial, sans-serif`;
        context.fillStyle = `rgba(255, 255, 255, ${alpha})`;
        context.shadowColor = "rgba(0, 0, 0, 0.45)";
        context.shadowBlur = 6 * ratio;
        context.fillText(chars[i], 0, 0);
        context.restore();
      }
      context.shadowBlur = 0;
    };
    context.textAlign = "center";
    context.textBaseline = "middle";
    for (const st of roadState.values()) {
      paint(st, st.nameTC, st.hw, 0, 700, 0.95);
      paint(st, st.nameEN, st.hw * 0.52, st.hv * 0.5 + st.hw * 0.45, 600, 0.85);
    }
  }

  function snapshotView() {
    if (!attach()) throw new Error("Open3DHK's Cesium viewer is not ready.");
    viewer.scene.requestRender();
    viewer.render();
    const canvas = viewer.scene.canvas;
    const out = document.createElement("canvas");
    out.width = canvas.width;
    out.height = canvas.height;
    const context = out.getContext("2d");
    context.drawImage(canvas, 0, 0);
    if (view?.entered && lens && lens.style.display !== "none") {
      context.globalAlpha = view.alpha;
      context.drawImage(lens, 0, 0);
      context.globalAlpha = 1;
      placeOutline();
      if (hl3dCanvas && hl3dCanvas.style.display !== "none") {
        context.drawImage(hl3dCanvas, 0, 0, out.width, out.height);
      }
      // Include the floating building annotations in the saved rendered view.
      const ratio = out.width / Math.max(1, lens.clientWidth);
      for (const { b, sx, sy } of visibleLabels()) {
        const x = sx * ratio, y = sy * ratio;
        context.beginPath();
        context.arc(x, y, 4 * ratio, 0, Math.PI * 2);
        context.fillStyle = "#fff";
        context.fill();
        context.lineWidth = 2 * ratio;
        context.strokeStyle = "#b26a00";
        context.stroke();
        const font = 12 * ratio;
        context.font = `600 ${font}px 'Segoe UI', Arial, sans-serif`;
        const width = Math.max(context.measureText(b.nameTC).width, context.measureText(b.nameEN).width) + 16 * ratio;
        const height = 36 * ratio;
        const bx = x - width / 2, by = y - height - 8 * ratio;
        context.fillStyle = "rgba(255, 255, 255, 0.92)";
        context.fillRect(bx, by, width, height);
        context.strokeStyle = "rgba(178, 106, 0, 0.6)";
        context.lineWidth = 1 * ratio;
        context.strokeRect(bx, by, width, height);
        context.fillStyle = "#10454f";
        context.textAlign = "center";
        context.fillText(b.nameTC, x, by + 15 * ratio);
        context.fillStyle = "#5f6368";
        context.fillText(b.nameEN, x, by + 30 * ratio);
      }
      // Include the street names painted on the road, with the same perspective the live view
      // has (each character is placed and scaled on the ground plane).
      if (view.roadsEnabled) drawPaintedRoadText(context, ratio);
    }
    emit("view-snapshot", {
      panoId: view?.panoId ?? null,
      data: out.toDataURL("image/png"),
      width: out.width,
      height: out.height,
      compass: core.normalizeHeading(cesium().Math.toDegrees(viewer.camera.heading))
    });
  }

  window.addEventListener("message", event => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const message = event.data;
    if (!message || message.channel !== channel || message.source !== "extension") return;
    try {
      switch (message.type) {
        case "ping": emit("ready", { ready: attach() }); break;
        case "set-picking":
          if (message.enabled === true && !attach()) throw new Error("Open3DHK's Cesium viewer is not ready.");
          setPicking(message.enabled === true, message.once !== false);
          emit("picking", { enabled: armed });
          break;
        case "view-load": loadView(message).catch(fail); break;
        case "view-enter":
          // A click that arrives while the panorama is still being wrapped waits for it.
          if (viewLoading || !view) { pendingEnter = message; break; }
          enterView(message);
          break;
        case "view-leave": leaveView(); break;
        case "walk-step": stepDir(Number(message.forward) || 0, Number(message.right) || 0, Number(message.metres) || WALK_STEP_M); break;
        case "walk-clear": clearWalk(); break;
        case "view-alpha": setViewAlpha(message); break;
        case "view-remove":
          pendingEnter = null;
          destroyView();
          viewer?.scene?.requestRender();
          emit("view-removed", {});
          break;
        case "capture-view": captureView(); break;
        case "view-snapshot": snapshotView(); break;
        case "view-buildings": setBuildings(message); break;
        case "view-roads": setRoads(message); break;
        case "view-select-building": setSelectedBuilding(message.id); break;
        case "fly-to": {
          if (!attach()) throw new Error("Open3DHK's Cesium viewer is not ready.");
          const C = cesium();
          const where = core.parseCoordinates(message.lat, message.lng);
          const target = {
            destination: C.Cartesian3.fromDegrees(where.lng, where.lat, Number(message.height) || 80),
            orientation: {
              heading: C.Math.toRadians(core.normalizeHeading(message.compass)),
              pitch: C.Math.toRadians(Number(message.pitch) ?? -35),
              roll: 0
            }
          };
          // A hidden page draws no frames, so an animation would never finish.
          if (document.visibilityState === "visible") viewer.camera.flyTo(target);
          else viewer.camera.setView(target);
          break;
        }
        case "dispose":
          setPicking(false);
          pendingEnter = null;
          destroyView();
          lockControls(false);
          clearTimeout(readyTimer);
          viewer = undefined;
          hooked = undefined;
          break;
      }
    } catch (error) {
      fail(error);
    }
  });

  let attempts = 0;
  (function waitForViewer() {
    const ready = announceReady();
    if (!ready && ++attempts < 40) readyTimer = setTimeout(waitForViewer, 1000);
  })();
})();
