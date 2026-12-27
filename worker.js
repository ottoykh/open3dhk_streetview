/* All Google traffic runs here: a service worker is the only context that has the
 * host permissions and is not bound by the map page's own content security policy. */
"use strict";

importScripts("svcore.js");

const TILE_CONCURRENCY = 16;
const TILE_TIMEOUT_MS = 20000;
const PREVIEW_ZOOM = 3;
const BASEMAP_TIMEOUT_MS = 12000;
const BASEMAP_CACHE_MAX = 240;
const BASEMAP_CONCURRENCY = 8;

function describe(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (/Failed to fetch|NetworkError|ERR_/i.test(message)) return SVCore.errors.network;
  return message;
}

async function request(url, init) {
  let response;
  try {
    response = await fetch(url, { ...init, credentials: "omit", signal: AbortSignal.timeout(25000) });
  } catch {
    throw new Error(SVCore.errors.network);
  }
  if (!response.ok) {
    if (response.status === 404) throw new Error(SVCore.errors.empty);
    if (response.status === 401 || response.status === 403) throw new Error(SVCore.errors.denied);
    if (response.status === 429) throw new Error(SVCore.errors.denied);
    throw new Error(`Google answered ${response.status}.`);
  }
  return response;
}

async function resolveByCoordinates({ lat, lng, radius }) {
  const where = SVCore.parseCoordinates(lat, lng);
  const body = SVCore.searchBody(where.lat, where.lng, SVCore.parseRadius(radius ?? 50));
  const response = await request(SVCore.SEARCH_URL, {
    method: "POST",
    headers: { "content-type": "application/json+protobuf" },
    body: JSON.stringify(body)
  });
  return SVCore.parseSearchResponse(await response.json());
}

async function resolveById({ panoId }) {
  const response = await request(SVCore.byIdUrl(panoId), { method: "GET" });
  return SVCore.parsePhotometaResponse(SVCore.stripGuard(await response.text()));
}

async function gatherTiles(pano, zoom) {
  const plan = SVCore.tilePlan(pano, zoom);
  const queue = plan.tiles.slice();
  const done = [];
  let failure = null;
  const worker = async () => {
    while (!failure && queue.length) {
      const job = queue.shift();
      try {
        const response = await request(SVCore.tileUrl(pano.panoId, plan.zoom, job.x, job.y), {
          signal: AbortSignal.timeout(TILE_TIMEOUT_MS)
        });
        const type = (response.headers.get("content-type") || "").split(";")[0];
        if (!/^image\//.test(type)) throw new Error(SVCore.errors.tile);
        const blob = await response.blob();
        if (blob.size < 12) throw new Error(SVCore.errors.tile);
        done.push({ ...job, blob });
      } catch (error) {
        failure = failure || error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(TILE_CONCURRENCY, plan.count) }, worker));
  if (failure) throw failure;
  return { plan, tiles: done };
}

async function stitch(pano, zoom) {
  const { plan, tiles } = await gatherTiles(pano, zoom);
  const canvas = new OffscreenCanvas(plan.width, plan.height);
  const context = canvas.getContext("2d", { alpha: false });
  context.fillStyle = "#101010";
  context.fillRect(0, 0, plan.width, plan.height);
  for (const tile of tiles) {
    const bitmap = await createImageBitmap(tile.blob);
    context.drawImage(bitmap, tile.x * pano.tileSize.width, tile.y * pano.tileSize.height,
      pano.tileSize.width, pano.tileSize.height);
    bitmap.close();
  }
  return { plan, canvas };
}

async function encode(canvas, format, quality) {
  const mime = format === "png" ? "image/png" : "image/jpeg";
  const blob = await canvas.convertToBlob(mime === "image/jpeg" ? { type: mime, quality } : { type: mime });
  return { blob, mime, bytes: new Uint8Array(await blob.arrayBuffer()) };
}

// chrome.runtime.sendMessage serialises with JSON, which turns a Uint8Array into a plain
// object, so binary crosses the boundary as base64.
function toBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function dataUrl(mime, bytes) {
  return `data:${mime};base64,${toBase64(bytes)}`;
}

function notify(payload) {
  try {
    chrome.runtime.sendMessage({ channel: "open3dhk-sv-worker", type: "pano-progress", ...payload }, () => void chrome.runtime.lastError);
  } catch {
    /* no listeners */
  }
}

async function saveFiles(files) {
  if (!Array.isArray(files) || !files.length) throw new Error("Nothing to save.");
  if (!await chrome.offscreen.hasDocument()) {
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["BLOBS"],
      justification: "Save panorama downloads with extension-origin blob URLs."
    });
  }
  const made = await chrome.runtime.sendMessage({ action: "save-blobs", files });
  if (!made?.ok) throw new Error(made?.error || "Could not save the image files.");
  return made.saved;
}

// Quick date switching: metadata and stitched previews are kept per worker lifetime, and an
// in-flight stitch is shared so a click during a background warm awaits the same job rather
// than launching a second tile pyramid.
const PREVIEW_CACHE_MAX = 12;
const metaCache = new Map();
const previewCache = new Map();
const stitching = new Map();

async function getMeta(panoId) {
  if (metaCache.has(panoId)) return metaCache.get(panoId);
  const pano = await resolveById({ panoId });
  metaCache.set(panoId, pano);
  return pano;
}

function cachePreview(key, result) {
  previewCache.set(key, result);
  while (previewCache.size > PREVIEW_CACHE_MAX) {
    previewCache.delete(previewCache.keys().next().value);
  }
}

async function getPreview(pano, zoom) {
  const key = `${pano.panoId}|${zoom}`;
  if (previewCache.has(key)) return { ...previewCache.get(key), pano };
  if (stitching.has(key)) return { ...(await stitching.get(key)), pano };
  const job = (async () => {
    const { plan, canvas } = await stitch(pano, zoom);
    const image = await encode(canvas, "jpeg", 0.85);
    const result = { zoom: plan.zoom, width: plan.width, height: plan.height, bytes: toBase64(image.bytes), mime: image.mime };
    cachePreview(key, result);
    return result;
  })();
  stitching.set(key, job);
  try {
    return { ...(await job), pano };
  } finally {
    stitching.delete(key);
  }
}

// LandsD basemap and label tiles are cached by URL for the worker's lifetime. An empty string
// means 204 No Content (a label tile with no names), so it is cached too and not re-fetched.
const basemapCache = new Map();
// Larger-area building footprint cache: 300 m radius tiles anchored on a 200 m grid, plus
// in-flight requests shared so simultaneous viewpoint updates never duplicate a WFS fetch.
const buildingAreaCache = new Map();
const buildingAreaInflight = new Map();
const BUILDING_AREA_CACHE_MAX = 24;
// Per-viewpoint label results cached so revisiting a panorama never re-runs ray casting.
const buildingViewCache = new Map();
const BUILDING_VIEW_CACHE_MAX = 120;

// Eye/ground pair handed to SVCore.buildingsForViewpoint for building-label line-of-sight.
// The caller's datum is not assumed: svcore re-anchors the camera's stand above the street onto
// the LandsD mPD bases it extrudes against.
function buildingOrigin3D(lat, lng, eyeHeight, groundHeight) {
  const ground = Number.isFinite(groundHeight) ? groundHeight : undefined;
  const eye = Number.isFinite(eyeHeight) ? eyeHeight : (Number.isFinite(ground) ? ground + 2.5 : undefined);
  return { lat: Number(lat), lng: Number(lng), eyeHeight: eye, groundHeight: ground };
}
function buildingViewKey(lat, lng, eyeHeight) {
  const radius = SVCore.BUILDING_LABEL_RADIUS;
  const bucket = Number.isFinite(eyeHeight) ? (Math.round(eyeHeight * 2) / 2).toFixed(1) : "est";
  return `${Number(lat).toFixed(5)}|${Number(lng).toFixed(5)}|${radius}|${bucket}`;
}

async function getBuildingArea(grid) {
  if (buildingAreaCache.has(grid.key)) {
    const cached = buildingAreaCache.get(grid.key);
    buildingAreaCache.delete(grid.key);
    buildingAreaCache.set(grid.key, cached);
    return cached;
  }
  if (buildingAreaInflight.has(grid.key)) return buildingAreaInflight.get(grid.key);
  const job = (async () => {
    const url = SVCore.buildingUrl(grid.lat, grid.lng, grid.radiusMeters, 2500);
    const response = await fetch(url, { credentials: "omit", signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`LandsD building service answered ${response.status}.`);
    const data = await response.json();
    const tile = { anchor: { lat: grid.lat, lng: grid.lng }, blocks: SVCore.parseBuildingBlocks(data, grid, grid.radiusMeters) };
    buildingAreaCache.set(grid.key, tile);
    while (buildingAreaCache.size > BUILDING_AREA_CACHE_MAX) {
      buildingAreaCache.delete(buildingAreaCache.keys().next().value);
    }
    return tile;
  })();
  buildingAreaInflight.set(grid.key, job);
  try {
    return await job;
  } finally {
    buildingAreaInflight.delete(grid.key);
  }
}

const roadAreaCache = new Map();
const roadAreaInflight = new Map();
const ROAD_AREA_CACHE_MAX = 20;
const roadViewCache = new Map();
const ROAD_VIEW_CACHE_MAX = 120;

async function getRoadArea(grid) {
  if (roadAreaCache.has(grid.key)) {
    const cached = roadAreaCache.get(grid.key);
    roadAreaCache.delete(grid.key);
    roadAreaCache.set(grid.key, cached);
    return cached;
  }
  if (roadAreaInflight.has(grid.key)) return roadAreaInflight.get(grid.key);
  const job = (async () => {
    const url = SVCore.roadCentreUrl(grid.lat, grid.lng, grid.radiusMeters, 1500);
    const response = await fetch(url, { credentials: "omit", signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`LandsD road service answered ${response.status}.`);
    const data = await response.json();
    const tile = { anchor: { lat: grid.lat, lng: grid.lng }, roads: SVCore.parseRoadLines(data) };
    roadAreaCache.set(grid.key, tile);
    while (roadAreaCache.size > ROAD_AREA_CACHE_MAX) {
      roadAreaCache.delete(roadAreaCache.keys().next().value);
    }
    return tile;
  })();
  roadAreaInflight.set(grid.key, job);
  try {
    return await job;
  } finally {
    roadAreaInflight.delete(grid.key);
  }
}

function rememberBasemap(url, data) {
  basemapCache.delete(url);
  basemapCache.set(url, data);
  while (basemapCache.size > BASEMAP_CACHE_MAX) {
    basemapCache.delete(basemapCache.keys().next().value);
  }
}

async function mapLimit(items, limit, workerFn) {
  const queue = items.slice();
  const out = new Array(items.length);
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (queue.length) {
      const index = items.length - queue.length;
      out[index] = await workerFn(queue.shift(), index);
    }
  }));
  return out;
}

// Try the current LandsD domain, then the legacy domain before it is retired in March 2027.
async function fetchBasemapTile(tile, lang) {
  const key = `${tile.layer}|${tile.z}|${tile.x}|${tile.y}|${lang}`;
  if (basemapCache.has(key)) return { ...tile, data: basemapCache.get(key) || null };
  let result = null;
  for (let hostIndex = 0; hostIndex < SVCore.BASEMAP_HOSTS.length; hostIndex += 1) {
    const url = SVCore.basemapTileUrl(tile.z, tile.x, tile.y, { layer: tile.layer, lang, hostIndex });
    try {
      const response = await fetch(url, { credentials: "omit", signal: AbortSignal.timeout(BASEMAP_TIMEOUT_MS) });
      // 204 means the label layer has no names here; 404 means outside the served area.
      if (response.status === 204 || response.status === 404) { result = null; break; }
      if (!response.ok) continue;
      const type = (response.headers.get("content-type") || "").split(";")[0];
      if (!/^image\//.test(type)) continue;
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length < 12) { result = null; break; }
      result = dataUrl(type === "image/png" ? "image/png" : type, bytes);
      break;
    } catch {
      /* next host */
    }
  }
  rememberBasemap(key, result || "");
  return { ...tile, data: result };
}

// Stitch every max-zoom tile in a streaming fashion: each tile is drawn into the full-size
// OffscreenCanvas as it arrives, so 512 tiles never sit in memory at once.
async function stitchFull(pano, onProgress) {
  const plan = SVCore.tilePlan(pano, pano.maxZoom);
  const canvas = new OffscreenCanvas(plan.width, plan.height);
  const context = canvas.getContext("2d", { alpha: false });
  context.fillStyle = "#101010";
  context.fillRect(0, 0, plan.width, plan.height);
  const queue = plan.tiles.slice();
  let done = 0;
  let failure = null;
  const worker = async () => {
    while (!failure && queue.length) {
      const job = queue.shift();
      try {
        const response = await request(SVCore.tileUrl(pano.panoId, plan.zoom, job.x, job.y), {
          signal: AbortSignal.timeout(TILE_TIMEOUT_MS)
        });
        const type = (response.headers.get("content-type") || "").split(";")[0];
        if (!/^image\//.test(type)) throw new Error(SVCore.errors.tile);
        const blob = await response.blob();
        if (blob.size < 12) throw new Error(SVCore.errors.tile);
        const bitmap = await createImageBitmap(blob);
        context.drawImage(bitmap, job.x * pano.tileSize.width, job.y * pano.tileSize.height,
          pano.tileSize.width, pano.tileSize.height);
        bitmap.close();
        done += 1;
        if (done % 8 === 0 || done === plan.count) onProgress(done, plan.count);
      } catch (error) {
        failure = failure || error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(TILE_CONCURRENCY, plan.count) }, worker));
  if (failure) throw failure;
  return { plan, canvas };
}

const handlers = {
  async "basemap-tiles"(message) {
    const plan = SVCore.basemapPlan(message);
    const results = await mapLimit(plan.tiles, BASEMAP_CONCURRENCY, tile => fetchBasemapTile(tile, plan.lang));
    return {
      zoom: plan.zoom, width: plan.width, height: plan.height, lang: plan.lang,
      cx: plan.cx, cy: plan.cy, metresPerPixel: plan.metresPerPixel,
      attribution: plan.attribution, center: plan.center,
      tiles: results.filter(tile => tile.data)
    };
  },

  // LandsD WFS building footprints: fetched and cached as a larger area tile around the
  // viewpoint's grid node, then filtered per exact viewpoint (cached per viewpoint too).
  async buildings(message) {
    if (!message?.lat || !message?.lng) throw new Error("No viewpoint for building labels.");
    const radius = SVCore.BUILDING_LABEL_RADIUS;
    const origin = buildingOrigin3D(message.lat, message.lng, message.eyeHeight, message.groundHeight);
    const viewKey = buildingViewKey(message.lat, message.lng, origin.eyeHeight);
    if (buildingViewCache.has(viewKey)) {
      const hit = buildingViewCache.get(viewKey);
      buildingViewCache.delete(viewKey);
      buildingViewCache.set(viewKey, hit);
      return { buildings: hit.buildings, occluders: hit.occluders, fromViewCache: true };
    }
    const grid = SVCore.buildingCacheGrid(message.lat, message.lng);
    const tile = await getBuildingArea(grid);
    const buildings = SVCore.buildingsForViewpoint(tile.blocks, origin, radius);
    const occluders = SVCore.occludersForViewpoint(tile.blocks, { lat: message.lat, lng: message.lng }, 160);
    buildingViewCache.set(viewKey, { buildings, occluders });
    while (buildingViewCache.size > BUILDING_VIEW_CACHE_MAX) {
      buildingViewCache.delete(buildingViewCache.keys().next().value);
    }
    return {
      buildings,
      occluders,
      cacheArea: { lat: tile.anchor.lat, lng: tile.anchor.lng, radiusMeters: grid.radiusMeters, blocks: tile.blocks.length }
    };
  },

  // LandsD WFS road centrelines: area-tile cache + per-viewpoint street label cache.
  async roads(message) {
    if (!message?.lat || !message?.lng) throw new Error("No viewpoint for street labels.");
    const radius = SVCore.ROAD_LABEL_RADIUS;
    const viewKey = `${Number(message.lat).toFixed(5)}|${Number(message.lng).toFixed(5)}|${radius}`;
    if (roadViewCache.has(viewKey)) {
      const hit = roadViewCache.get(viewKey);
      roadViewCache.delete(viewKey);
      roadViewCache.set(viewKey, hit);
      return { roads: hit, fromViewCache: true };
    }
    const grid = SVCore.buildingCacheGrid(message.lat, message.lng);
    const tile = await getRoadArea(grid);
    const roads = SVCore.roadsForViewpoint(tile.roads, { lat: message.lat, lng: message.lng }, radius);
    roadViewCache.set(viewKey, roads);
    while (roadViewCache.size > ROAD_VIEW_CACHE_MAX) {
      roadViewCache.delete(roadViewCache.keys().next().value);
    }
    return { roads };
  },

  async "pano-full"(message) {
    const pano = message.pano || await getMeta(message.panoId);
    metaCache.set(pano.panoId, pano);
    notify({ phase: "tiles", done: 0, total: SVCore.tilePlan(pano, pano.maxZoom).count, panoId: pano.panoId });
    const { plan, canvas } = await stitchFull(pano, (done, total) => notify({ phase: "tiles", done, total, panoId: pano.panoId }));
    notify({ phase: "encode", done: plan.count, total: plan.count, panoId: pano.panoId });
    const image = await encode(canvas, "jpeg", 0.92);
    const filename = SVCore.fileName(pano, `full_${plan.width}x${plan.height}`, "jpg");
    await saveFiles([{ data: dataUrl(image.mime, image.bytes), filename }]);
    return { filename, width: plan.width, height: plan.height, zoom: plan.zoom, bytes: image.bytes.length };
  },

  async "pano-metadata"(message) {
    const pano = message.pano || await getMeta(message.panoId);
    metaCache.set(pano.panoId, pano);
    const doc = SVCore.metadataDocument(pano, {
      view: message.view || null,
      basemap: message.basemap || null,
      buildings: message.buildings || [],
      buildingRadiusMeters: SVCore.BUILDING_LABEL_RADIUS
    });
    const bytes = new TextEncoder().encode(JSON.stringify(doc, null, 2));
    const filename = SVCore.fileName(pano, "metadata", "json");
    await saveFiles([{ data: dataUrl("application/json;charset=utf-8", bytes), filename }]);
    return { filename, bytes: bytes.length, document: doc };
  },

  async resolve(message) {
    const pano = message.panoId ? await getMeta(message.panoId) : await resolveByCoordinates(message);
    metaCache.set(pano.panoId, pano);
    return { pano };
  },

  // The lens works from this smaller image; full resolution is never fetched. A date already
  // stitched (or being warmed in the background) is served from cache, so switching capture
  // dates does not re-download the tile pyramid.
  async preview(message) {
    const pano = message.pano || await getMeta(message.panoId);
    const zoom = Math.min(message.zoom ?? PREVIEW_ZOOM, pano.maxZoom);
    return getPreview(pano, zoom);
  },

  // Warm a history candidate before it is clicked: resolve its metadata and stitch its preview
  // into the cache. Sequential from the panel, so this never floods Google with tile requests.
  async prefetch(message) {
    const pano = await getMeta(message.panoId);
    // Warm the 300 m building footprint area tile (and its sliced labels) for this neighbour in
    // the background so stepping to it needs neither a WFS fetch nor ray-casting delay.
    const grid = SVCore.buildingCacheGrid(pano.lat, pano.lng);
    getBuildingArea(grid).then(tile => {
      const radius = SVCore.BUILDING_LABEL_RADIUS;
      const origin = buildingOrigin3D(pano.lat, pano.lng, undefined, pano.elevation);
      const viewKey = buildingViewKey(pano.lat, pano.lng, origin.eyeHeight);
      if (!buildingViewCache.has(viewKey)) {
        buildingViewCache.set(viewKey, {
          buildings: SVCore.buildingsForViewpoint(tile.blocks, origin, radius),
          occluders: SVCore.occludersForViewpoint(tile.blocks, { lat: pano.lat, lng: pano.lng }, 160)
        });
      }
    }).catch(() => {});
    getRoadArea(grid).then(tile => {
      const radius = SVCore.ROAD_LABEL_RADIUS;
      const viewKey = `${Number(pano.lat).toFixed(5)}|${Number(pano.lng).toFixed(5)}|${radius}`;
      if (!roadViewCache.has(viewKey)) {
        roadViewCache.set(viewKey, SVCore.roadsForViewpoint(tile.roads, { lat: pano.lat, lng: pano.lng }, radius));
      }
    }).catch(() => {});
    const zoom = Math.min(message.zoom ?? PREVIEW_ZOOM, pano.maxZoom);
    await getPreview(pano, zoom);
    return { panoId: pano.panoId, zoom };
  },

  async crop(message) {
    const url = SVCore.thumbnailUrl(message.panoId, message);
    const response = await request(url, { method: "GET" });
    return { bytes: toBase64(new Uint8Array(await response.arrayBuffer())), mime: "image/jpeg" };
  },

  // The rendered view (mesh + lens at the current opacity) is encoded in the panel, which
  // owns the DOM canvas. The offscreen document saves it with an extension-origin blob and
  // an anchor download, because chrome.downloads drops suggested filenames for blob URLs.
  async "save-files"(message) {
    return { saved: await saveFiles(message.files) };
  }
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = handlers[message?.action];
  if (!handler) return false;
  handler(message).then(result => sendResponse({ ok: true, ...result })).catch(error => sendResponse({ ok: false, error: describe(error) }));
  return true;
});
