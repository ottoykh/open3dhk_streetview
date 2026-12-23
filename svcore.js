/* Shared, DOM-free Street View logic for the keyless Open3DHK extension.
 * Field indices were read off live responses on 2026-12-22 (see README). */
(function (root) {
  "use strict";

  const SEARCH_URL =
    "https://maps.googleapis.com/$rpc/google.internal.maps.mapsjs.v1.MapsJsInternalService/SingleImageSearch";
  const BY_ID_URL = "https://www.google.com/maps/photometa/v1";
  const TILE_URL = "https://streetviewpixels-pa.googleapis.com/v1/tile";
  const THUMB_URL = "https://streetviewpixels-pa.googleapis.com/v1/thumbnail";
  const CB_CLIENT = "maps_sv.tactile";
  const ANTI_HIJACK = ")]}'";

  const errors = {
    noKey: "No Google API key is needed by this extension.",
    coordinates: "Enter a latitude between -90 and 90 and a longitude between -180 and 180.",
    radius: "Enter a radius between 1 and 5000 metres.",
    panoId: "Enter a Google panorama ID.",
    zoom: "That zoom level does not exist for this panorama.",
    empty: "Google named no panorama for this place. Try a point on a street.",
    metadata: "Google returned panorama data this extension does not understand.",
    network: "Google could not be reached. Check the network and try again.",
    denied: "Google refused the request, usually after too many tries. Wait and retry.",
    tile: "Google returned something that is not an image tile."
  };

  class Enum {
    constructor(value) { this.value = value; }
  }

  /* Google's text form of a protobuf message: !<field><type><value>, where m is a
   * nested message followed by its child count. */
  function toProtobufUrl(fields) {
    return message(fields)[1];
  }

  function message(fields) {
    let out = "";
    let count = 0;
    for (const [tag, value] of Object.entries(fields)) {
      const [children, text] = field(Number(tag), value);
      out += text;
      count += children;
    }
    return [count, out];
  }

  function field(tag, value) {
    if (Array.isArray(value)) {
      let out = "";
      let count = 0;
      for (const entry of value) {
        const [children, text] = field(tag, entry);
        out += text;
        count += children;
      }
      return [count, out];
    }
    if (value instanceof Enum) return [1, `!${tag}e${value.value}`];
    if (value && typeof value === "object") {
      const [children, text] = message(value);
      return [children + 1, `!${tag}m${children}${text}`];
    }
    if (typeof value === "boolean") return [1, `!${tag}b${value ? 1 : 0}`];
    if (typeof value === "number") {
      return Number.isInteger(value) ? [1, `!${tag}i${value}`] : [1, `!${tag}d${value}`];
    }
    return [1, `!${tag}s${value}`];
  }

  function parseCoordinates(lat, lng) {
    const a = Number(lat), b = Number(lng);
    if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a) > 90 || Math.abs(b) > 180) {
      throw new Error(errors.coordinates);
    }
    return { lat: a, lng: b };
  }

  function parseRadius(radius) {
    const value = Number(radius);
    if (!Number.isFinite(value) || value < 1 || value > 5000) throw new Error(errors.radius);
    return value;
  }

  function validatePanoId(panoId) {
    if (typeof panoId !== "string" || !/^[A-Za-z0-9_-]{12,128}$/.test(panoId)) throw new Error(errors.panoId);
    return panoId;
  }

  function normalizeHeading(heading) {
    const value = Number(heading);
    if (!Number.isFinite(value)) return 0;
    return ((value % 360) + 360) % 360;
  }

  function splitLocale(locale) {
    const parts = String(locale || "en").split("-");
    return [parts[0], parts[1] || parts[0]];
  }

  /* The search request is JSON in protobuf field order, so a null is an absent field. */
  function searchBody(lat, lng, radius = 50, locale = "en") {
    const [lang, region] = splitLocale(locale);
    return [
      ["apiv3", null, null, null, region.toUpperCase()],
      [[null, null, lat, lng], radius],
      [null, [lang, region], null, null, null, null, null, null, [2], null, [[[2, true, 2]]]],
      [[1, 2, 3, 4, 6, 8, 12], null, null, null, [], []]
    ];
  }

  function byIdUrl(panoId, locale = "en") {
    const [lang, region] = splitLocale(locale);
    const pb = toProtobufUrl({
      1: { 1: CB_CLIENT, 11: { 2: { 1: true } } },
      2: { 1: lang, 2: region },
      3: { 1: { 1: new Enum(2), 2: validatePanoId(panoId) } },
      4: {
        1: [1, 2, 3, 4, 5, 6, 8, 12].map(value => new Enum(value)),
        2: { 1: new Enum(1) },
        4: { 1: 48 },
        5: [{}],
        6: [{}]
      }
    });
    return `${BY_ID_URL}?authuser=0&hl=${lang}&gl=${region}&pb=${pb}`;
  }

  function stripGuard(text) {
    const body = String(text).startsWith(ANTI_HIJACK) ? String(text).slice(ANTI_HIJACK.length) : String(text);
    return JSON.parse(body);
  }

  function numberAt(list, ...path) {
    let node = list;
    for (const step of path) {
      if (!Array.isArray(node)) return null;
      node = node[step];
    }
    return typeof node === "number" && Number.isFinite(node) ? node : null;
  }

  function textAt(list, ...path) {
    let node = list;
    for (const step of path) {
      if (!Array.isArray(node)) return null;
      node = node[step];
    }
    return typeof node === "string" ? node : null;
  }

  function readSizes(msg) {
    const raw = msg?.[2]?.[3]?.[0];
    if (!Array.isArray(raw)) return null;
    const sizes = raw.map(entry => Array.isArray(entry?.[0]) ? entry[0] : null).filter(Boolean);
    return sizes.every(([h, w]) => Number.isFinite(h) && Number.isFinite(w)) ? sizes : null;
  }

  /* One parser for both endpoints; only the root differs. */
  function parsePanoMessage(msg) {
    const panoId = textAt(msg, 1, 1);
    const pose = msg?.[5]?.[0]?.[1];
    const sizes = readSizes(msg);
    if (!panoId || !Array.isArray(pose) || !sizes) throw new Error(errors.metadata);
    const lat = numberAt(pose, 0, 2);
    const lng = numberAt(pose, 0, 3);
    const heading = numberAt(pose, 2, 0);
    if (lat === null || lng === null || heading === null) throw new Error(errors.metadata);
    const info = msg[5][0];
    const tileSize = numberAt(msg, 2, 3, 1, 0) !== null
      ? { width: msg[2][3][1][0], height: msg[2][3][1][1] }
      : { width: 512, height: 512 };
    const others = Array.isArray(info?.[3]?.[0]) ? info[3][0] : [];
    const linkAngles = {};
    for (const link of (Array.isArray(info?.[6]) ? info[6] : [])) {
      const angle = numberAt(link, 1, 3);
      if (Number.isInteger(link?.[0]) && angle !== null) linkAngles[link[0]] = angle;
    }
    const historyDates = {};
    for (const entry of (Array.isArray(info?.[8]) ? info[8] : [])) {
      if (Number.isInteger(entry?.[0]) && Array.isArray(entry[1])) historyDates[entry[0]] = entry[1];
    }
    const neighbours = [];
    for (let index = 0; index < others.length; index += 1) {
      const other = others[index];
      const id = textAt(other, 0, 1);
      const oLat = numberAt(other, 2, 0, 2);
      const oLng = numberAt(other, 2, 0, 3);
      if (!id || oLat === null || oLng === null) continue;
      if (id === panoId) continue;
      neighbours.push({
        panoId: id,
        index,
        lat: oLat,
        lng: oLng,
        poseHeading: numberAt(other, 2, 2, 0),
        linkBearing: linkAngles[index] ?? null,
        distanceMeters: metresBetween(lat, lng, oLat, oLng),
        bearingFromPano: bearing(lat, lng, oLat, oLng),
        captureDate: Array.isArray(historyDates[index]) ? { year: historyDates[index][0], month: historyDates[index][1] } : null
      });
    }
    const address = Array.isArray(msg?.[3]?.[2]) ? msg[3][2].map(part => part?.[0]).filter(Boolean) : [];
    const year = numberAt(msg, 6, 7, 0);
    const month = numberAt(msg, 6, 7, 1);
    return {
      panoId,
      lat,
      lng,
      poseHeading: normalizeHeading(heading),
      pitchUp: numberAt(pose, 2, 1) === null ? null : 90 - numberAt(pose, 2, 1),
      roll: numberAt(pose, 2, 2),
      elevation: numberAt(pose, 1, 0),
      cameraHeight: numberAt(pose, 1, 2),
      countryCode: textAt(pose, 4),
      lookBackHeading: null,
      address,
      captureDate: year === null ? null : { year, month },
      source: textAt(msg, 6, 5, 2),
      copyright: textAt(msg, 4, 0, 0, 0, 0),
      imageSizes: sizes,
      tileSize,
      maxZoom: sizes.length - 1,
      neighbours,
      linkCount: Object.keys(linkAngles).length
    };
  }

  function parseSearchResponse(data) {
    if (!Array.isArray(data) || data?.[0]?.[0] !== 0) throw new Error(errors.empty);
    const pano = parsePanoMessage(data[1]);
    // Google's own suggested view: the compass bearing from the panorama back to
    // the point that was asked about. Measured exact for far-off points.
    pano.lookBackHeading = typeof data[2]?.[0] === "number" ? normalizeHeading(data[2][0]) : null;
    return pano;
  }

  function parsePhotometaResponse(data) {
    const msg = data?.[1]?.[0];
    if (!Array.isArray(msg)) throw new Error(errors.metadata);
    const code = numberAt(msg, 0, 0);
    if (code !== 1 && code !== 3) throw new Error(errors.empty);
    return parsePanoMessage(msg);
  }

  function tilePlan(pano, zoom) {
    const requested = zoom === undefined || zoom === null ? pano.maxZoom : Number(zoom);
    if (!Number.isInteger(requested) || requested < 0 || requested > pano.maxZoom) throw new Error(errors.zoom);
    const [height, width] = pano.imageSizes[requested];
    const cols = Math.ceil(width / pano.tileSize.width);
    const rows = Math.ceil(height / pano.tileSize.height);
    const tiles = [];
    for (let y = 0; y < rows; y += 1) {
      for (let x = 0; x < cols; x += 1) tiles.push({ x, y });
    }
    return { zoom: requested, width, height, cols, rows, count: tiles.length, tiles };
  }

  function tileUrl(panoId, zoom, x, y) {
    const query = new URLSearchParams({ cb_client: CB_CLIENT, panoid: validatePanoId(panoId), zoom: String(zoom), x: String(x), y: String(y) });
    return `${TILE_URL}?${query}`;
  }

  function thumbnailUrl(panoId, options = {}) {
    const query = new URLSearchParams({
      cb_client: CB_CLIENT,
      panoid: validatePanoId(panoId),
      w: String(Math.round(Number(options.width) || 1024)),
      h: String(Math.round(Number(options.height) || 576)),
      yaw: String(normalizeHeading(options.compass ?? 0)),
      pitch: String(Number(options.pitch) || 0),
      thumbfov: String(Math.min(120, Math.max(1, Number(options.fov) || 90)))
    });
    return `${THUMB_URL}?${query}`;
  }

  // Measured against stitched imagery and real landmarks: the middle column of the
  // equirect faces the panorama's pose heading, so the seam faces the opposite way.
  function compassAtColumn(columnDegrees, poseHeading) {
    return normalizeHeading(Number(poseHeading) + Number(columnDegrees) - 180);
  }

  function columnForCompass(compass, poseHeading) {
    return normalizeHeading(Number(compass) - Number(poseHeading) + 180);
  }

  function bearing(latFrom, lngFrom, latTo, lngTo) {
    const p1 = (latFrom * Math.PI) / 180;
    const p2 = (latTo * Math.PI) / 180;
    const dl = ((lngTo - lngFrom) * Math.PI) / 180;
    const y = Math.sin(dl) * Math.cos(p2);
    const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
    return normalizeHeading((Math.atan2(y, x) * 180) / Math.PI);
  }

  function metresBetween(latFrom, lngFrom, latTo, lngTo) {
    const lat = (latTo - latFrom) * 111320;
    const lng = (lngTo - lngFrom) * 111320 * Math.cos(((latFrom + latTo) / 2) * Math.PI / 180);
    return Math.hypot(lat, lng);
  }

  function angleDifference(a, b) {
    return Math.abs(((normalizeHeading(a) - normalizeHeading(b) + 540) % 360) - 180);
  }

  /* "Walk that way": the link bearings Google supplies beat the straight-line
   * bearing, because they follow the street rather than cutting across blocks. */
  function neighbourForHeading(pano, compass) {
    let best = null;
    for (const neighbour of pano.neighbours) {
      if (neighbour.distanceMeters > 200) continue;
      const direction = neighbour.linkBearing ?? neighbour.bearingFromPano;
      if (direction === null) continue;
      const gap = angleDifference(direction, compass);
      if (!best || gap < best.gap) best = { neighbour, gap, direction };
    }
    return best;
  }

  function fileName(pano, suffix, extension) {
    const stamp = pano.captureDate ? `${pano.captureDate.year}${String(pano.captureDate.month ?? 1).padStart(2, "0")}` : "unknown";
    return `streetview_${pano.panoId}_${stamp}_${suffix}.${extension}`;
  }

  const core = {
    SEARCH_URL, BY_ID_URL, TILE_URL, THUMB_URL, errors,
    Enum, toProtobufUrl, searchBody, byIdUrl, stripGuard,
    parseCoordinates, parseRadius, validatePanoId, normalizeHeading,
    parsePanoMessage, parseSearchResponse, parsePhotometaResponse,
    tilePlan, tileUrl, thumbnailUrl,
    compassAtColumn, columnForCompass, bearing, metresBetween, angleDifference,
    neighbourForHeading, fileName
  };

  root.SVCore = core;
  if (typeof module !== "undefined" && module.exports) module.exports = core;
})(globalThis);
