/* All Google traffic runs here: a service worker is the only context that has the
 * host permissions and is not bound by the map page's own content security policy. */
"use strict";

importScripts("svcore.js");

const TILE_CONCURRENCY = 16;
const TILE_TIMEOUT_MS = 20000;
const PREVIEW_ZOOM = 3;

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

const handlers = {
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
    const files = Array.isArray(message.files) ? message.files : [];
    if (!files.length) throw new Error("Nothing to save.");
    if (!await chrome.offscreen.hasDocument()) {
      await chrome.offscreen.createDocument({
        url: "offscreen.html",
        reasons: ["BLOBS"],
        justification: "Save rendered-view downloads with extension-origin blob URLs."
      });
    }
    const made = await chrome.runtime.sendMessage({ action: "save-blobs", files });
    if (!made?.ok) throw new Error(made?.error || "Could not save the image files.");
    return { saved: made.saved };
  }
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = handlers[message?.action];
  if (!handler) return false;
  handler(message).then(result => sendResponse({ ok: true, ...result })).catch(error => sendResponse({ ok: false, error: describe(error) }));
  return true;
});
