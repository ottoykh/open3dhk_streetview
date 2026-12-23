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
  let gl;
  let lensGL;
  let ballsHost;
  let look = null;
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
    if (lens && lens.parentElement === host && gl && !gl.isContextLost()) return;
    if (lens?.parentElement) lens.remove();
    lens = document.createElement("canvas");
    lens.id = "svk-lens";
    lens.style.cssText = "position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;display:none;";
    host.insertBefore(lens, target.nextSibling);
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

  function siftGray(data, w, h) {
    const g = new Float32Array(w * h);
    for (let i = 0, p = 0; i < w * h; i += 1, p += 4) g[i] = (data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114) / 255;
    // The mesh render and the photo differ in exposure and contrast; standardising each panorama
    // lets descriptors compare structure instead of brightness.
    let mean = 0;
    for (let i = 0; i < g.length; i += 1) mean += g[i];
    mean /= g.length;
    let sd = 0;
    for (let i = 0; i < g.length; i += 1) sd += (g[i] - mean) ** 2;
    sd = Math.sqrt(sd / g.length) || 1e-6;
    for (let i = 0; i < g.length; i += 1) g[i] = Math.max(0, Math.min(1, 0.5 + ((g[i] - mean) / sd) * 0.2));
    return g;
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

  // Scale-space DoG extrema, edge rejection, dominant orientations and 4x4x8 descriptors:
  // the SIFT pipeline, run on both compass-space panoramas so matches are world-referenced.
  function siftFeatures(gray, W, H) {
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
      for (let s = 1; s <= S; s += 1) {
        const cur = dog[s], prev = dog[s - 1], next = dog[s + 1];
        const img = gauss[s];
        const sigLocal = sigma0 * Math.pow(k, s);
        for (let y = 1; y < bh - 1; y += 1) {
          for (let x = 1; x < bw - 1; x += 1) {
            const i = y * bw + x;
            const v = cur[i];
            if (Math.abs(v) < 0.015) continue;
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
              keys.push({ x: x * Math.pow(2, oct), y: y * Math.pow(2, oct), contrast: Math.abs(v), desc });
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

  // Lowe ratio test, then RANSAC on a circular-translation model: the two compass panoramas differ
  // by a heading shift (wrap-around) and a horizon shift, so one match proposes the whole transform.
  function siftMatch(a, b, W, H) {
    const pairs = [];
    for (let i = 0; i < a.length; i += 1) {
      let best = Infinity, second = Infinity, bi = -1;
      for (let j = 0; j < b.length; j += 1) {
        let d = 0;
        const da = a[i].desc, db = b[j].desc;
        for (let c = 0; c < 128; c += 1) { const t = da[c] - db[c]; d += t * t; }
        if (d < best) { second = best; best = d; bi = j; } else if (d < second) second = d;
      }
      if (bi >= 0 && best < 0.7225 * second) {
        let du = b[bi].x - a[i].x;
        du = ((du % W) + W) % W;
        if (du > W / 2) du -= W;
        pairs.push({ du, dv: b[bi].y - a[i].y });
      }
    }
    if (pairs.length < 4) return { pairs: pairs.length, inliers: 0, du: 0, dv: 0 };
    const wrap = d => { d = ((d % W) + W) % W; return d > W / 2 ? d - W : d; };
    let bestSet = null;
    for (let it = 0; it < 300; it += 1) {
      const h = pairs[(Math.random() * pairs.length) | 0];
      const set = [];
      for (const p of pairs) if (Math.abs(wrap(p.du - h.du)) <= 2 && Math.abs(p.dv - h.dv) <= 2) set.push(p);
      if (!bestSet || set.length > bestSet.length) bestSet = set;
    }
    let sx = 0, sy = 0, dv = 0;
    for (const p of bestSet) {
      const ang = (p.du / W) * 2 * Math.PI;
      sx += Math.cos(ang); sy += Math.sin(ang);
      dv += p.dv;
    }
    const du = (Math.atan2(sy, sx) / (2 * Math.PI)) * W;
    return { pairs: pairs.length, inliers: bestSet.length, du, dv: dv / bestSet.length };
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
  const MESH_PANO_W = 256;
  const MESH_PANO_H = 128;
  const MESH_HEADINGS = 12;
  const MESH_FRAME = 128;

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
    const tan = lensTan(C.Math.toRadians(100), 1);
    for (let hi = 0; hi < MESH_HEADINGS; hi += 1) {
      const hdeg = (hi * 360) / MESH_HEADINGS;
      camera.setView({ destination: eye, orientation: { heading: C.Math.toRadians(hdeg), pitch: 0, roll: 0 } });
      viewer.render();
      ctx.drawImage(canvas, 0, 0, FS, FS);
      const d = ctx.getImageData(0, 0, FS, FS).data;
      const hrad = (hdeg * Math.PI) / 180;
      const sh = Math.sin(hrad), ch = Math.cos(hrad);
      for (let y = 0; y < FS; y += 1) {
        const t = (1 - ((y + 0.5) / FS) * 2) * tan[1];
        for (let x = 0; x < FS; x += 1) {
          const s = (((x + 0.5) / FS) * 2 - 1) * tan[0];
          const east = sh + s * ch, north = ch - s * sh, up = t;
          const len = Math.sqrt(east * east + north * north + up * up);
          const compass = Math.atan2(east, north);
          const elev = Math.asin(Math.max(-1, Math.min(1, up / len)));
          let u = compass / (2 * Math.PI);
          u -= Math.floor(u);
          const v = 0.5 - elev / Math.PI;
          const mx = Math.floor(u * MW), my = Math.floor(v * MH);
          if (my < 0 || my >= MH) continue;
          const o = (my * MW + mx) * 4, p = (y * FS + x) * 4;
          out[o] = d[p]; out[o + 1] = d[p + 1]; out[o + 2] = d[p + 2]; out[o + 3] = 255;
        }
      }
    }
    return out;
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
      const meshPano = buildMeshPano(target, eye);
      camera.setView({ destination: restore.position, orientation: restore.orientation });
      viewer.render();
      const googlePano = googleCompassPano(target);
      const meshKeys = siftFeatures(siftGray(meshPano, MW, MH), MW, MH);
      const googleKeys = siftFeatures(siftGray(googlePano, MW, MH), MW, MH);
      // Only the horizon band carries street-level signal; the mesh pano has no zenith or nadir,
      // so keypoints outside that band cannot correspond and are dropped before matching.
      const band0 = MH * 0.28, band1 = MH * 0.72;
      const inBand = kp => kp.y >= band0 && kp.y < band1;
      const mk = meshKeys.filter(inBand);
      const gk = googleKeys.filter(inBand);
      if (mk.length < 4 || gk.length < 4) return skip("too few SIFT keypoints in the horizon band");
      const fit = siftMatch(mk, gk, MW, MH);
      const offset = (fit.du / MW) * 360;
      const pitchOffset = (fit.dv / MH) * 180;
      const ratio = fit.pairs ? fit.inliers / fit.pairs : 0;
      // Trust the fit only when enough RANSAC inliers agree on one circular shift; the heading
      // bound keeps a stray repetitive match from swinging the view tens of degrees.
      const accepted = fit.inliers >= 6 && ratio >= 0.25 && Math.abs(offset) <= 30 && Math.abs(pitchOffset) <= 12;
      return {
        method: "sift",
        offset,
        pitchOffset,
        pitchAccepted: accepted,
        pitchConfidence: fit.inliers,
        keypoints: { mesh: mk.length, google: gk.length },
        matches: fit.pairs,
        inliers: fit.inliers,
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
      emit("view-loaded", {
        panoId: view.panoId, lat: view.lat, lng: view.lng, width: view.imageWidth, height: view.imageHeight, alpha: view.alpha,
        alignOffset: 0, alignment: null, eyeHeight: height, groundHeight: ground, googleEyeHeight: googleEye,
        cameraHeight: stand, neighbours: neighbours.length, keptPose: Boolean(keep)
      });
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
        emit("view-entered", {
          panoId: view.panoId,
          compass: core.normalizeHeading(C.Math.toDegrees(viewer.camera.heading)),
          pitch: C.Math.toDegrees(viewer.camera.pitch)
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
    emit("view-entered", { panoId: view.panoId, compass, pitch });
  }

  function leaveView() {
    if (!view || !view.entered || !attach()) return;
    const camera = viewer.camera;
    view.entered = false;
    syncSiteTags();
    look = null;
    hideBalls();
    if (lens) lens.style.display = "none";
    if (viewer.scene.canvas) viewer.scene.canvas.style.cursor = "";
    if (view.zoom !== 1 && view.baseFov !== null && Number.isFinite(camera.frustum?.fov)) camera.frustum.fov = view.baseFov;
    view.zoom = 1;
    lockControls(false);
    camera.setView({ destination: view.restore.position, orientation: view.restore.orientation });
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
    look = { id: event.pointerId, x: event.clientX, y: event.clientY, heading: camera.heading, pitch: camera.pitch };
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
    viewer.scene.requestRender();
    event.preventDefault();
    event.stopPropagation();
  }, true);

  const endLook = event => {
    if (!look || (event.pointerId !== undefined && event.pointerId !== look.id)) return;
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
        case "view-alpha": setViewAlpha(message); break;
        case "view-remove":
          pendingEnter = null;
          destroyView();
          viewer?.scene?.requestRender();
          emit("view-removed", {});
          break;
        case "capture-view": captureView(); break;
        case "view-snapshot": snapshotView(); break;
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
