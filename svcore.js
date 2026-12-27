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

  // Lands Department Map API (XYZ basemap tiles, WGS84 / Web Mercator). The new domain is the
  // current one; the old one stays as a fallback until it is retired on 15 March 2027.
  // Documented at https://portal.csdi.gov.hk/csdi-webpage/apidoc/TopographicMapAPI
  // and https://portal.csdi.gov.hk/csdi-webpage/apidoc/MapLabelAPI
  const BASEMAP_HOSTS = [
    "https://mapapi.hkmapservice.gov.hk",
    "https://mapapi.geodata.gov.hk"
  ];
  const BASEMAP_PATH = "/gs/api/v1.0.0/xyz/basemap/WGS84";
  // The label layer is a transparent PNG of place names, drawn over the basemap.
  const LABEL_PATH = "/gs/api/v1.0.0/xyz/label/hk";
  const LABEL_LANGUAGES = ["en", "tc", "sc"];
  const BASEMAP_TILE_SIZE = 256;
  const BASEMAP_MIN_ZOOM = 0;
  const BASEMAP_MAX_ZOOM = 20;
  const BASEMAP_ATTRIBUTION = "Map from Lands Department";
  // LandsD building footprints (WFS / GeoJSON), for centroid labels near the viewpoint.
  const WFS_BUILDING_URL =
    "https://portal.csdi.gov.hk/server/services/common/landsd_rcd_1637211194312_35158/MapServer/WFSServer";
  const WFS_ROAD_URL =
    "https://portal.csdi.gov.hk/server/services/common/landsd_rcd_1637310758814_80061/MapServer/WFSServer";
  const BUILDING_LABEL_RADIUS = 100;
  const ROAD_LABEL_RADIUS = 150;
  const ROAD_MAX_LABELS = 12;
  // Building footprints are fetched and cached in larger area tiles (300 m radius around a
  // 200 m grid node), then filtered per exact viewpoint for distance, bearing and occlusion.
  const BUILDING_CACHE_TILE_RADIUS = 300;
  const BUILDING_CACHE_GRID_METERS = 200;
  // Open3DHK's own map imagery stays under the site's licence, so only the LandsD tiles
  // carry an attribution line in the minimap.
  const DEFAULT_LOCALE = "en";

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

  // WGS84 meridian and parallel arc lengths per degree. The 111320 m/deg mean-radius constant the
  // distance readouts use is 0.4% long in Hong Kong, which is 2 cm on a 5 m keyboard step; these
  // make a moved metre the same length as a measured metre.
  function metresPerDegree(latDeg) {
    const a = 6378137, e2 = 0.00669437999014;
    const s = Math.sin((Number(latDeg) * Math.PI) / 180);
    const w = Math.sqrt(1 - e2 * s * s);
    return [
      (Math.PI / 180) * a * (1 - e2) / (w * w * w),
      (Math.PI / 180) * a * Math.cos((Number(latDeg) * Math.PI) / 180) / w
    ];
  }

  // Shift a geodetic position by local east/north metres (the eye's tangent plane).
  function offsetByMetres(lat, lng, east, north) {
    const [mLat, mLng] = metresPerDegree(lat);
    return { lat: lat + north / mLat, lng: lng + east / mLng };
  }

  // Exact ground distance for the walk readout, in metres.
  function preciseMetres(latFrom, lngFrom, latTo, lngTo) {
    const [mLat, mLng] = metresPerDegree((latFrom + latTo) / 2);
    return Math.hypot((latTo - latFrom) * mLat, (lngTo - lngFrom) * mLng);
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

  /* ---- LandsD basemap + label tiles (Web Mercator / WGS84 XYZ) ---- */

  function labelLanguage(locale) {
    const value = String(locale || DEFAULT_LOCALE).toLowerCase();
    if (value.startsWith("tc") || value === "zh-hk" || value === "zh-mo" || value === "zh-hant") return "tc";
    if (value.startsWith("sc") || value === "zh-cn" || value === "zh-sg" || value === "zh-hans") return "sc";
    return "en";
  }

  function basemapTileUrl(z, x, y, options = {}) {
    const host = BASEMAP_HOSTS[Number(options.hostIndex) || 0] || BASEMAP_HOSTS[0];
    const zoom = Math.min(BASEMAP_MAX_ZOOM, Math.max(BASEMAP_MIN_ZOOM, Number(z)));
    if (options.layer === "label") {
      const lang = LABEL_LANGUAGES.includes(options.lang) ? options.lang : "en";
      return `${host}${LABEL_PATH}/${lang}/WGS84/${zoom}/${x}/${y}.png`;
    }
    return `${host}${BASEMAP_PATH}/${zoom}/${x}/${y}.png`;
  }

  // Fractional XYZ tile coordinates for a WGS84 point at a given zoom.
  function mercatorTile(lat, lng, zoom) {
    const z = Math.min(BASEMAP_MAX_ZOOM, Math.max(BASEMAP_MIN_ZOOM, Number(zoom)));
    const n = 2 ** z;
    const fx = ((Number(lng) + 180) / 360) * n;
    const rad = (Number(lat) * Math.PI) / 180;
    const fy = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n;
    return { z, x: Math.floor(fx), y: Math.floor(fy), fx, fy };
  }

  // Ground resolution of a Web Mercator tile at this latitude and zoom, in metres / pixel.
  function mercatorMetresPerPixel(lat, zoom) {
    return (40075016.68557849 * Math.cos((Number(lat) * Math.PI) / 180)) /
      (BASEMAP_TILE_SIZE * 2 ** Number(zoom));
  }

  /* Tiles needed to cover a north-up width x height minimap centred on lat/lng.
   * cx/cy are world-pixel coordinates of the centre; a tile (x,y) goes at
   * (x * T - cx + width/2, y * T - cy + height/2). */
  function basemapPlan(options) {
    const { lat, lng } = parseCoordinates(options.lat, options.lng);
    const zoom = Math.min(BASEMAP_MAX_ZOOM, Math.max(BASEMAP_MIN_ZOOM, Math.round(Number(options.zoom ?? 16))));
    const width = Math.max(1, Math.round(Number(options.width) || 240));
    const height = Math.max(1, Math.round(Number(options.height) || 240));
    const lang = labelLanguage(options.lang);
    const includeLabels = options.includeLabels !== false;
    const center = mercatorTile(lat, lng, zoom);
    const cx = center.fx * BASEMAP_TILE_SIZE;
    const cy = center.fy * BASEMAP_TILE_SIZE;
    const left = cx - width / 2;
    const top = cy - height / 2;
    const minX = Math.floor(left / BASEMAP_TILE_SIZE);
    const maxX = Math.floor((left + width - 1) / BASEMAP_TILE_SIZE);
    const minY = Math.floor(top / BASEMAP_TILE_SIZE);
    const maxY = Math.floor((top + height - 1) / BASEMAP_TILE_SIZE);
    const tiles = [];
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        tiles.push({
          x, y, z: zoom,
          layer: "basemap",
          url: basemapTileUrl(zoom, x, y, { layer: "basemap", hostIndex: options.hostIndex })
        });
        if (includeLabels) {
          tiles.push({
            x, y, z: zoom,
            layer: "label",
            url: basemapTileUrl(zoom, x, y, { layer: "label", lang, hostIndex: options.hostIndex })
          });
        }
      }
    }
    return {
      zoom, width, height, lang, includeLabels, center: { lat, lng },
      cx, cy, metresPerPixel: mercatorMetresPerPixel(lat, zoom),
      attribution: BASEMAP_ATTRIBUTION, tiles
    };
  }

  const COMPASS_POINTS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];

  function compassPoint(heading) {
    return COMPASS_POINTS[Math.round(normalizeHeading(heading) / 22.5) % 16];
  }

  // Match lensTan() in page.js: Cesium's fov is vertical in landscape, horizontal in portrait.
  function fovDegrees(fovRad, aspect) {
    const half = Number(fovRad) / 2;
    const a = Number(aspect) > 0 ? Number(aspect) : 1;
    const [tanH, tanV] = a >= 1
      ? [Math.tan(half), Math.tan(half) / a]
      : [Math.tan(half) * a, Math.tan(half)];
    return { horizontal: (2 * Math.atan(tanH) * 180) / Math.PI, vertical: (2 * Math.atan(tanV) * 180) / Math.PI };
  }

  /* Everything worth keeping about a panorama, in one downloadable JSON document.
   * All distances are metres, all angles degrees clockwise from true north. */
  function metadataDocument(pano, extras = {}) {
    if (!pano || !pano.panoId) throw new Error(errors.metadata);
    const sizes = (pano.imageSizes || []).map(([height, width], zoom) => ({
      zoom, width, height,
      cols: Math.ceil(width / pano.tileSize.width),
      rows: Math.ceil(height / pano.tileSize.height)
    }));
    const full = sizes[sizes.length - 1] || null;
    return {
      generator: "Open3DHK Street View (keyless)",
      version: "0.2.0",
      generatedAt: new Date().toISOString(),
      panorama: {
        panoId: pano.panoId,
        latitude: pano.lat,
        longitude: pano.lng,
        poseHeading: pano.poseHeading,
        lookBackHeading: pano.lookBackHeading ?? null,
        headingCompass: compassPoint(pano.poseHeading),
        pitchUp: pano.pitchUp ?? null,
        roll: pano.roll ?? null,
        elevationMeters: pano.elevation ?? null,
        cameraHeightMeters: pano.cameraHeight ?? null,
        countryCode: pano.countryCode ?? null,
        captureDate: pano.captureDate ?? null,
        address: pano.address || [],
        source: pano.source ?? null,
        copyright: pano.copyright ?? null
      },
      imagery: {
        maxZoom: pano.maxZoom,
        tileSize: pano.tileSize,
        levels: sizes,
        fullResolution: full ? { zoom: full.zoom, width: full.width, height: full.height, tiles: full.cols * full.rows } : null
      },
      navigation: {
        linkCount: pano.linkCount ?? 0,
        neighbours: (pano.neighbours || []).map(n => ({
          panoId: n.panoId,
          latitude: n.lat,
          longitude: n.lng,
          captureDate: n.captureDate ?? null,
          distanceMeters: n.distanceMeters,
          bearingFromPano: n.bearingFromPano,
          linkBearing: n.linkBearing ?? null,
          poseHeading: n.poseHeading ?? null
        }))
      },
      view: extras.view || null,
      basemap: extras.basemap || null,
      buildingsWithinRadius: (extras.buildings || []).map(({ rings, blockShapes, allBlockShapes, ...rest }) => rest),
      buildingRadiusMeters: extras.buildingRadiusMeters ?? BUILDING_LABEL_RADIUS,
      notes: {
        coordinateSystem: "WGS84",
        headingConvention: "degrees clockwise from true north",
        basemapAttribution: BASEMAP_ATTRIBUTION
      }
    };
  }

  /* ---- LandsD building footprints near the panorama (WFS / GeoJSON) ---- */

  function buildingUrl(lat, lng, radiusMeters = BUILDING_LABEL_RADIUS, count = 600) {
    const where = parseCoordinates(lat, lng);
    const radius = Math.min(600, Math.max(1, Number(radiusMeters) || BUILDING_LABEL_RADIUS));
    // Query a slightly wider envelope so footprints that cross the 20 m circle are included,
    // then filter by centroid distance when parsing.
    const dLat = (radius * 1.4) / 111320;
    const dLng = (radius * 1.4) / (111320 * Math.cos((where.lat * Math.PI) / 180));
    const lower = `${(where.lat - dLat).toFixed(6)} ${(where.lng - dLng).toFixed(6)}`;
    const upper = `${(where.lat + dLat).toFixed(6)} ${(where.lng + dLng).toFixed(6)}`;
    const filter = `<Filter><Intersects><PropertyName>SHAPE</PropertyName>` +
      `<gml:Envelope srsName='EPSG:4326'><gml:lowerCorner>${lower}</gml:lowerCorner>` +
      `<gml:upperCorner>${upper}</gml:upperCorner></gml:Envelope></Intersects></Filter>`;
    const query = new URLSearchParams({
      service: "wfs", request: "GetFeature", typenames: "Building",
      outputFormat: "geojson", count: String(count), srsName: "EPSG:4326", filter
    });
    return `${WFS_BUILDING_URL}?${query}`;
  }

  function ringMeasure(ring) {
    if (!Array.isArray(ring) || ring.length < 3) return null;
    let area2 = 0, cx = 0, cy = 0;
    for (let i = 0; i < ring.length - 1; i += 1) {
      const a = ring[i], b = ring[i + 1];
      if (!Array.isArray(a) || !Array.isArray(b) || !Number.isFinite(a[0]) || !Number.isFinite(a[1])
        || !Number.isFinite(b[0]) || !Number.isFinite(b[1])) return null;
      const cross = a[0] * b[1] - b[0] * a[1];
      area2 += cross;
      cx += (a[0] + b[0]) * cross;
      cy += (a[1] + b[1]) * cross;
    }
    if (Math.abs(area2) < 1e-12) {
      const n = ring.length - 1;
      return {
        lng: ring.slice(0, n).reduce((sum, p) => sum + p[0], 0) / n,
        lat: ring.slice(0, n).reduce((sum, p) => sum + p[1], 0) / n,
        area: 0
      };
    }
    return { lng: cx / (3 * area2), lat: cy / (3 * area2), area: Math.abs(area2) / 2 };
  }

  function geometryCentroid(geometry) {
    if (!geometry || !Array.isArray(geometry.coordinates)) return null;
    const parts = geometry.type === "MultiPolygon" ? geometry.coordinates
      : geometry.type === "Polygon" ? [geometry.coordinates] : [];
    let sumLat = 0, sumLng = 0, sumArea = 0;
    for (const polygon of parts) {
      const ring = ringMeasure(polygon?.[0]);
      if (!ring || ring.area <= 0) continue;
      sumLat += ring.lat * ring.area;
      sumLng += ring.lng * ring.area;
      sumArea += ring.area;
    }
    if (sumArea > 0) return { lat: sumLat / sumArea, lng: sumLng / sumArea };
    const first = ringMeasure(parts[0]?.[0]);
    return first ? { lat: first.lat, lng: first.lng } : null;
  }

  function pointInRing(lat, lng, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
      const a = ring[i], b = ring[j];
      if (!Array.isArray(a) || !Array.isArray(b)) continue;
      if ((a[1] > lat) !== (b[1] > lat) && lng < ((b[0] - a[0]) * (lat - a[1])) / (b[1] - a[1]) + a[0]) {
        inside = !inside;
      }
    }
    return inside;
  }

  // Shortest distance in metres from a WGS84 point to a GeoJSON Polygon or MultiPolygon,
  // so a tower whose facade is 5 m away still counts even if its centroid is 40 m away.
  function geometryDistanceMetres(geometry, lat, lng) {
    if (!geometry || !Array.isArray(geometry.coordinates)) return Infinity;
    const polygons = geometry.type === "MultiPolygon" ? geometry.coordinates
      : geometry.type === "Polygon" ? [geometry.coordinates] : [];
    const scaleX = 111320 * Math.cos((lat * Math.PI) / 180);
    const scaleY = 111320;
    let best = Infinity;
    for (const polygon of polygons) {
      const ring = polygon?.[0];
      if (!Array.isArray(ring) || ring.length < 3) continue;
      if (pointInRing(lat, lng, ring)) return 0;
      const pts = ring.map(p => [(p[0] - lng) * scaleX, (p[1] - lat) * scaleY]);
      for (let i = 0; i < pts.length - 1; i += 1) {
        const [ax, ay] = pts[i], [bx, by] = pts[i + 1];
        const dx = bx - ax, dy = by - ay;
        const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)));
        best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
      }
    }
    return best;
  }

  function geometryRings(geometry) {
    if (!geometry || !Array.isArray(geometry.coordinates)) return [];
    const polygons = geometry.type === "MultiPolygon" ? geometry.coordinates
      : geometry.type === "Polygon" ? [geometry.coordinates] : [];
    return polygons.map(p => p?.[0]).filter(ring => Array.isArray(ring) && ring.length >= 3);
  }

  function parseBuildingBlocks(data, origin, radiusMeters = BUILDING_LABEL_RADIUS) {
    const where = parseCoordinates(origin.lat, origin.lng);
    const radius = Math.min(600, Math.max(1, Number(radiusMeters) || BUILDING_LABEL_RADIUS));
    if (!data || data.type !== "FeatureCollection" || !Array.isArray(data.features)) return [];
    const blocks = [];
    for (const feature of data.features) {
      const p = feature?.properties || {};
      const nameTC = typeof p.BuildingNameTC === "string" ? p.BuildingNameTC.trim() : "";
      const nameEN = typeof p.BuildingNameEN === "string" ? p.BuildingNameEN.trim() : "";
      // Unnamed footprints are still real walls: keep them as occluders so they shadow labelled
      // buildings, but never annotate them.
      const anonymous = !nameTC && !nameEN;
      const centre = geometryCentroid(feature.geometry);
      if (!centre) continue;
      const rings = geometryRings(feature.geometry);
      if (!rings.length) continue;
      const distanceMeters = geometryDistanceMetres(feature.geometry, where.lat, where.lng);
      if (distanceMeters > radius) continue;
      blocks.push({
        id: String(p.GmlID ?? p.OBJECTID ?? p.BuildingID ?? `${centre.lat},${centre.lng}`),
        nameTC: nameTC || nameEN,
        nameEN: nameEN || nameTC,
        anonymous,
        lat: centre.lat,
        lng: centre.lng,
        distanceMeters,
        centroidDistanceMeters: metresBetween(where.lat, where.lng, centre.lat, centre.lng),
        bearingFromPano: bearing(where.lat, where.lng, centre.lat, centre.lng),
        baseHeight: Number.isFinite(p.BaseHeight) ? p.BaseHeight : null,
        topHeight: Number.isFinite(p.TopHeight) ? p.TopHeight : null,
        storeys: Number.isFinite(p.Storeys) ? p.Storeys : null,
        blockType: p.BuildingBlockType || null,
        rings
      });
    }
    return blocks;
  }

  /* ---- 2D line-of-sight against building polygons ---- */

  function pointInRingXY(x, y, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
      const a = ring[i], b = ring[j];
      if ((a[1] > y) !== (b[1] > y) && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
    }
    return inside;
  }

  function nearestOnRingsXY(x, y, rings) {
    let best = { x, y, dist: 0 };
    if (rings.some(ring => pointInRingXY(x, y, ring))) return best;
    best.dist = Infinity;
    for (const ring of rings) {
      for (let i = 0; i < ring.length - 1; i += 1) {
        const [ax, ay] = ring[i], [bx, by] = ring[i + 1];
        const dx = bx - ax, dy = by - ay;
        const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
        const px = ax + t * dx, py = ay + t * dy;
        const dist = Math.hypot(x - px, y - py);
        if (dist < best.dist) best = { x: px, y: py, dist };
      }
    }
    return best;
  }

  function segmentIntersection(a, b, c, d) {
    const rx = b[0] - a[0], ry = b[1] - a[1];
    const sx = d[0] - c[0], sy = d[1] - c[1];
    const denom = rx * sy - ry * sx;
    if (Math.abs(denom) < 1e-9) return null;
    const qx = c[0] - a[0], qy = c[1] - a[1];
    const t = (qx * sy - qy * sx) / denom;
    const u = (qx * ry - qy * rx) / denom;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return [a[0] + t * rx, a[1] + t * ry];
    return null;
  }

  function pointToSegmentDistance(p, a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
  }

  /* Exact 3D occlusion test: does the segment from the eye (0,0,0) to target point (x1,y1,z1)
   * pass through prism p (local metric rings extruded zb..zt relative to eye) within the
   * parameter interval [tMin, tMax]? Computes exact 2D crossing intervals of the segment with
   * the footprint polygon, then intersects them with the height-slab interval [zb/z1, zt/z1]. */
  const _prismTs = [];
  function segmentCrossesPrism(p, x1, y1, z1, tMin, tMax) {
    let tzLo = 0, tzHi = 1;
    if (z1 > -1e-9 && z1 < 1e-9) {
      if (p.zb > 0 || p.zt < 0) return false;
    } else {
      const inv = 1 / z1;
      let a = p.zb * inv, b = p.zt * inv;
      if (a > b) { const tmp = a; a = b; b = tmp; }
      tzLo = a > 0 ? a : 0; tzHi = b < 1 ? b : 1;
      if (tzLo > tzHi) return false;
    }
    const lo = tMin > tzLo ? tMin : tzLo, hi = tMax < tzHi ? tMax : tzHi;
    if (lo >= hi - 1e-7) return false;
    const ts = _prismTs;
    ts.length = 0;
    ts.push(lo, hi);
    const rings = p.rings;
    for (let r = 0; r < rings.length; r += 1) {
      const ring = rings[r], n = ring.length;
      for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
        const ax = ring[j][0], ay = ring[j][1];
        const sx = ring[i][0] - ax, sy = ring[i][1] - ay;
        const denom = x1 * sy - y1 * sx;
        if (denom > -1e-12 && denom < 1e-12) continue;
        const t = (ax * sy - ay * sx) / denom;
        if (t <= lo || t >= hi) continue;
        const u = (ax * y1 - ay * x1) / denom;
        if (u >= 0 && u <= 1) ts.push(t);
      }
    }
    ts.sort((a, b) => a - b);
    for (let k = 0; k < ts.length - 1; k += 1) {
      const ta = ts[k], tb = ts[k + 1];
      if (tb - ta < 1e-7) continue;
      const tm = (ta + tb) * 0.5, mx = x1 * tm, my = y1 * tm;
      for (let r = 0; r < rings.length; r += 1) {
        if (pointInRingXY(mx, my, rings[r])) return true;
      }
    }
    return false;
  }

  /* Line-of-sight from the 3D eye point against every building's 3D prism volume (BaseHeight to
   * TopHeight in the same datum as the label projection). Also tracks 2D polygon ray casting for
   * candidate facade points and angular spans. An annotation is only kept when a 3D-unoccluded
   * base-level anchor point on the building itself exists from this eye; otherwise it is removed. */
  function filterVisibleBuildings(blocks, origin, labelRadius = BUILDING_LABEL_RADIUS, minFrontFraction = 0.35) {
    const where = parseCoordinates(origin.lat, origin.lng);
    const radius = Number.isFinite(labelRadius) ? labelRadius : BUILDING_LABEL_RADIUS;
    const scaleX = 111320 * Math.cos((where.lat * Math.PI) / 180);
    const scaleY = 111320;
    const groupKey = b => b.anonymous ? `anon:${b.id}` : (b.nameTC || b.nameEN.toUpperCase());

    // LandsD BaseHeight/TopHeight are absolute mPD elevations, not heights above local ground
    // (median BaseHeight measures 432 m at Victoria Peak against 4 m in Causeway Bay), while the
    // caller's eyeHeight/groundHeight arrive either from Cesium (ellipsoid) or from Google (MSL).
    // Only their difference - the camera's stand above the surface it was shot from - is free of
    // datum, so anchor that stand to the median base of the surrounding buildings instead of to
    // either absolute number.
    const nearbyBases = [];
    for (const b of blocks) {
      if (Number.isFinite(b.baseHeight) && b.distanceMeters <= 60) nearbyBases.push(b.baseHeight);
    }
    nearbyBases.sort((a, b) => a - b);
    const baseGround = nearbyBases.length ? nearbyBases[Math.floor(nearbyBases.length / 2)] : null;
    const reported = Number.isFinite(origin.eyeHeight) && Number.isFinite(origin.groundHeight)
      ? origin.eyeHeight - origin.groundHeight : null;
    const stand = reported !== null && reported > 0 && reported < 12 ? reported : 2.5;
    const groundEstimate = baseGround !== null ? baseGround
      : (Number.isFinite(origin.groundHeight) ? origin.groundHeight : 0);
    const eyeZ = groundEstimate + stand;

    // Assign integer group ids so segments store a number rather than a string reference.
    const groupIds = new Map();
    const groupList = [];
    const groupIdOf = key => {
      let id = groupIds.get(key);
      if (id === undefined) {
        id = groupList.length;
        groupIds.set(key, id);
        groupList.push(key);
      }
      return id;
    };

    const rawSegs = [];
    const insideGroup = new Set();
    const prisms = [];

    for (let bi = 0; bi < blocks.length; bi += 1) {
      const b = blocks[bi];
      const gid = groupIdOf(groupKey(b));
      const localRings = b.rings.map(ring =>
        ring.map(([lng, lat]) => [(lng - where.lng) * scaleX, (lat - where.lat) * scaleY]));
      if (localRings.some(ring => pointInRingXY(0, 0, ring))) insideGroup.add(gid);
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const ring of localRings) {
        for (const [px, py] of ring) {
          if (px < minX) minX = px; if (px > maxX) maxX = px;
          if (py < minY) minY = py; if (py > maxY) maxY = py;
        }
      }
      const base = Number.isFinite(b.baseHeight) ? b.baseHeight : groundEstimate;
      const top = Number.isFinite(b.topHeight) ? Math.max(b.topHeight, base + 1.5) : base + 12;
      prisms.push({
        rings: localRings, zb: base - eyeZ, zt: top - eyeZ,
        minX, maxX, minY, maxY, bi, baseAbs: base, gid, anon: !!b.anonymous
      });
      for (const ring of localRings) {
        for (let k = 0; k < ring.length - 1; k += 1) {
          const [x1, y1] = ring[k], [x2, y2] = ring[k + 1];
          const sx = x2 - x1, sy = y2 - y1;
          if (sx * sx + sy * sy < 1e-6) continue;
          if (Math.max(x1, x2) < -radius || Math.min(x1, x2) > radius ||
            Math.max(y1, y2) < -radius || Math.min(y1, y2) > radius) continue;
          rawSegs.push(x1, y1, sx, sy, x1 * sy - y1 * sx, bi);
        }
      }
    }
    // Uniform angular rays (~0.4 deg) so visible facade anchors are evenly spaced in bearing.
    const angles = [];
    for (let a = 0; a < 360; a += 0.4) angles.push((a * Math.PI) / 180);

    const segData = new Float64Array(rawSegs);

    // Per ray: find each block's nearest wall intersection tNear. Since tNear is the first
    // boundary crossing of that block along the ray, the open segment (0, tNear) never enters
    // that block's own footprint (assuming eye is outside it), so self-prism never occludes it.
    const byGroupCands = Array.from({ length: groupList.length }, () => []);
    const byBlockHits = Array.from({ length: blocks.length }, () => []);
    const blockHitCount = new Int32Array(blocks.length);
    // Facade rays that reach the group's front wall vs those a nearer building actually leaves
    // open: an annotation needs at least a third of the front-facing wall open to itself. Sides and
    // rear may hide behind neighbours - the name is read off the wall that faces the street anyway.
    const frontCount = new Int32Array(blocks.length);
    const openCount = new Int32Array(blocks.length);
    const allCount = new Int32Array(blocks.length);
    const allOpen = new Int32Array(blocks.length);
    const rayBest = new Map();
    const nPrisms = prisms.length;
    const isAnchorBlocked3D = (x, y, zAnchor, selfBi, selfGid) => {
      const minX0 = x < 0 ? x : 0, maxX0 = x > 0 ? x : 0;
      const minY0 = y < 0 ? y : 0, maxY0 = y > 0 ? y : 0;
      for (let i = 0; i < nPrisms; i += 1) {
        if (i === selfBi) continue;
        const p = prisms[i];
        // LandsD splits many buildings into several overlapping footprint polygons. Those
        // wings are the building itself, so they must never hide it - only a different
        // building in front can block the annotation.
        if (selfGid !== undefined && p.gid === selfGid) continue;
        // A footprint that contains the eye cannot hide anything: LandsD generalises dense
        // blocks into coarse polygons (York House is 8 vertices over 110 x 170 m) that swallow
        // the pavement, and every sight line starting inside such a volume reads as blocked,
        // which silently removes all annotations at those viewpoints.
        if (insideGroup.has(p.gid)) continue;
        if (minX0 > p.maxX || maxX0 < p.minX || minY0 > p.maxY || maxY0 < p.minY) continue;
        if (segmentCrossesPrism(p, x, y, zAnchor, 0.0008, 0.985)) return true;
      }
      return false;
    };

    for (const ang of angles) {
      const dx = Math.cos(ang), dy = Math.sin(ang);
      rayBest.clear();
      for (let p = 0; p < segData.length; p += 6) {
        const denom = dx * segData[p + 3] - dy * segData[p + 2];
        if (denom > -1e-12 && denom < 1e-12) continue;
        const t = segData[p + 4] / denom;
        if (t <= 0.25 || t >= radius) continue;
        const u = (segData[p] * dy - segData[p + 1] * dx) / denom;
        if (u < -1e-7 || u > 1 + 1e-7) continue;
        const bi = segData[p + 5];
        const prev = rayBest.get(bi);
        if (prev === undefined || t < prev) rayBest.set(bi, t);
      }
      if (!rayBest.size) continue;
      // Nearest hit of every building group along this ray: a group that is hit further away
      // than its own front wing is standing behind that wing and is not directly visible.
      const groupBestT = new Map();
      for (const [bi, t] of rayBest) {
        const g = prisms[bi].gid;
        const cur = groupBestT.get(g);
        if (cur === undefined || t < cur) groupBestT.set(g, t);
      }
      for (const [bi, tNear] of rayBest) {
        // Subsample every 2nd ray (~0.8 deg angular spacing) per block to halve 3D tests.
        const cnt = blockHitCount[bi]++;
        if (cnt % 2 !== 0) continue;
        const pr = prisms[bi];
        if (pr.anon || insideGroup.has(pr.gid)) continue;
        const frontT = groupBestT.get(pr.gid);
        const isFront = !(frontT !== undefined && tNear > frontT + 0.75); // else hidden behind its own wing
        allCount[bi] += 1;
        if (isFront) frontCount[bi] += 1;
        const x = tNear * dx, y = tNear * dy;
        // Names are read off the facade at street level, and a card never sits above the eye:
        // anything higher floats off the wall it belongs to and is drawn against open sky. So the
        // anchor is the building's own BaseHeight when that lies below the horizon, the rise below
        // is capped to the same line, and a block whose base stands above it is not readable here.
        const topAbs = pr.zt + eyeZ;
        const maxLvl = Math.min(eyeZ - 0.5, topAbs);
        const baseLvl = Math.min(pr.baseAbs, maxLvl);
        let anchorAbs = baseLvl < pr.baseAbs - 1e-9
          || isAnchorBlocked3D(x, y, baseLvl - eyeZ, bi, pr.gid) ? null : baseLvl;
        // Fallback: walk up from the base and keep the lowest level that is genuinely open.
        // Requiring only the ground contact reads as invisible far too often - a single neighbouring
        // block a metre from the eye, whose LandsD polygon spills over the pavement, eclipses every
        // base behind it.
        for (let f = 0.25; anchorAbs === null && f <= 1.0001; f += 0.25) {
          const lvl = Math.min(maxLvl, pr.baseAbs + (maxLvl - pr.baseAbs) * f);
          if (lvl < pr.baseAbs - 1e-9) break;
          if (!isAnchorBlocked3D(x, y, lvl - eyeZ, bi, pr.gid)) { anchorAbs = lvl; break; }
        }
        if (anchorAbs === null) continue;
        allOpen[bi] += 1;
        if (!isFront) continue; // own-wing-hidden walls may still cast shadows, but never anchor
        openCount[bi] += 1;
        const rec = { x, y, ang, bi, baseAbs: pr.baseAbs, lvl: anchorAbs };
        byGroupCands[pr.gid].push(rec);
        byBlockHits[bi].push(rec);
      }
    }

    // Widest contiguous angular run of 3D-unoccluded hits (allow up to 0.85 deg sampling gaps),
    // cut at the largest circular angle gap first so bearings near +/-180 deg never split.
    const widest3DRun = rawList => {
      if (!rawList || rawList.length < 2) return null;
      const sorted = rawList.slice().sort((a, b) => a.ang - b.ang);
      let cut = 0, maxGap = -1;
      for (let i = 0; i < sorted.length; i += 1) {
        const nextAng = i + 1 < sorted.length ? sorted[i + 1].ang : sorted[0].ang + Math.PI * 2;
        const g = nextAng - sorted[i].ang;
        if (g > maxGap) { maxGap = g; cut = (i + 1) % sorted.length; }
      }
      const baseAng = sorted[cut].ang;
      const list = [];
      for (let i = 0; i < sorted.length; i += 1) {
        const src = sorted[(cut + i) % sorted.length];
        let a = src.ang < baseAng ? src.ang + Math.PI * 2 : src.ang;
        list.push({ ref: src, ang: a });
      }
      let bestStart = 0, bestEnd = 0, bestSpan = -1, bestLen = 0;
      let runStart = 0, prevAng = list[0].ang;
      for (let i = 1; i <= list.length; i += 1) {
        const curAng = i < list.length ? list[i].ang : Infinity;
        if (i === list.length || curAng - prevAng >= 0.024) {
          const len = i - runStart, span = list[i - 1].ang - list[runStart].ang;
          if (span > bestSpan || (span === bestSpan && len > bestLen)) {
            bestSpan = span; bestLen = len; bestStart = runStart; bestEnd = i - 1;
          }
          runStart = i;
        }
        if (i < list.length) prevAng = curAng;
      }
      if (bestLen < 2 || (bestSpan < 0.0045 && bestLen < 6)) return null;
      return { start: bestStart, end: bestEnd, span: Math.max(0, bestSpan), len: bestLen, items: list };
    };

    const groupBis = Array.from({ length: groupList.length }, () => []);
    for (let bi = 0; bi < prisms.length; bi += 1) groupBis[prisms[bi].gid].push(bi);

    const visible = [];
    for (let gid = 0; gid < groupList.length; gid += 1) {
      if (insideGroup.has(gid) || groupList[gid].startsWith("anon:")) continue;
      const run = widest3DRun(byGroupCands[gid]);
      if (!run) continue; // blocked in 3D from this eye point -> remove annotation.
      let front = 0, open = 0, allF = 0, allO = 0;
      for (const bi of groupBis[gid]) {
        front += frontCount[bi]; open += openCount[bi];
        allF += allCount[bi]; allO += allOpen[bi];
      }
      const openFraction = front ? open / front : 0;
      const wholeOpen = allF ? allO / allF : 0; // reported only: sides may hide, the front must not
      if (openFraction < minFrontFraction) continue; // under a third of the front-facing wall is open

      // Take the run's middle ray, but only among rays open at the lowest level: an anchor that
      // sits on the street where its neighbours do keeps the card probe from falling on a
      // facade band that adjacent rays cannot see.
      let lowestLvl = Infinity;
      for (let i = run.start; i <= run.end; i += 1) lowestLvl = Math.min(lowestLvl, run.items[i].ref.lvl);
      const midIdx = Math.floor((run.start + run.end) / 2);
      let pickIdx = midIdx;
      if (run.items[midIdx].ref.lvl > lowestLvl + 1e-6) {
        let bestDist = Infinity;
        for (let i = run.start; i <= run.end; i += 1) {
          if (run.items[i].ref.lvl > lowestLvl + 1e-6) continue;
          const dd = Math.abs(i - midIdx);
          if (dd < bestDist) { bestDist = dd; pickIdx = i; }
        }
      }
      const mid = run.items[pickIdx].ref;
      const anchorPrism = prisms[mid.bi];
      const visLat = where.lat + mid.y / scaleY;
      const visLng = where.lng + mid.x / scaleX;

      // "Directly visible" means a real slice of facade, not a sliver through a narrow gap:
      // the unoccluded wall must be wide enough to actually carry the label at that distance
      // (a ~95 px wide label needs about 0.085 m of facade per metre of distance).
      const visDistance = Math.hypot(mid.x, mid.y);
      const minVisibleWidth = Math.max(2.2, 0.085 * visDistance);
      if (run.span * visDistance < minVisibleWidth && run.len < 14) continue;

      // The label card sits just above the anchor and is as wide as the annotation itself, so
      // that area must be clear too - otherwise the annotation would float on a foreground
      // building that hides it. Sizes follow the real card: ~95 px wide / ~38 px tall on a
      // 1280 px wide, 60 deg horizontal field of view, so the card covers ~0.043 m of facade
      // width and ~0.034 m of height per metre of distance.
      const firstRef = run.items[run.start].ref;
      const lastRef = run.items[run.end].ref;
      let tx = lastRef.x - firstRef.x, ty = lastRef.y - firstRef.y;
      const tl = Math.hypot(tx, ty);
      if (tl < 1e-6) { tx = -mid.y; ty = mid.x; } else { tx /= tl; ty /= tl; }
      const baseZ = mid.lvl - eyeZ;
      const cardHalfWidth = Math.max(0.9, 0.05 * visDistance);
      const cardHeight = Math.max(1.1, 0.042 * visDistance);
      const probes = [[mid.x, mid.y, baseZ + cardHeight]];
      for (const side of [cardHalfWidth, -cardHalfWidth]) {
        const px = mid.x + tx * side, py = mid.y + ty * side;
        if (anchorPrism.rings.some(ring => pointInRingXY(px, py, ring))) probes.push([px, py, baseZ]);
      }
      let covered = false;
      for (const [px, py, pz] of probes) {
        if (isAnchorBlocked3D(px, py, pz, mid.bi, gid)) { covered = true; break; }
      }
      if (covered) continue; // the annotation itself would be hidden -> do not show it

      const gBis = groupBis[gid];
      const groupBlocks = gBis.map(bi => blocks[bi]);
      let bestBlock = groupBlocks[0];
      for (let k = 1; k < groupBlocks.length; k += 1) {
        if ((groupBlocks[k].topHeight ?? 0) > (bestBlock.topHeight ?? 0)) bestBlock = groupBlocks[k];
      }
      const blockShapes = gBis.filter(bi => byBlockHits[bi].length >= 3).map(bi => {
        const gb = blocks[bi];
        return {
          rings: gb.rings,
          baseHeight: gb.baseHeight,
          topHeight: gb.topHeight,
          distanceMeters: Number.isFinite(gb.distanceMeters) ? gb.distanceMeters : metresBetween(where.lat, where.lng, gb.lat, gb.lng),
          centroidDistanceMeters: Number.isFinite(gb.centroidDistanceMeters) ? gb.centroidDistanceMeters : metresBetween(where.lat, where.lng, gb.lat, gb.lng)
        };
      });
      blockShapes.sort((a, b) => (b.centroidDistanceMeters || 0) - (a.centroidDistanceMeters || 0));
      visible.push({
        ...bestBlock,
        baseHeight: Number.isFinite(anchorPrism.baseAbs) ? anchorPrism.baseAbs : bestBlock.baseHeight,
        blockShapes,
        allBlockShapes: groupBlocks.map(gb => ({ rings: gb.rings, baseHeight: gb.baseHeight, topHeight: gb.topHeight })),
        visiblePoint: { lat: visLat, lng: visLng },
        visibleLevel: mid.lvl,
        visibleBearing: bearing(where.lat, where.lng, visLat, visLng),
        visibleSpanDeg: (run.span * 180) / Math.PI,
        visibleFraction: openFraction,
        blockedFraction: 1 - wholeOpen,
        eyeHeightMpd: eyeZ
      });
    }
    return visible;
  }

  // Shortest distance in metres from a point to cached polygon rings.
  function ringsDistanceMetres(rings, lat, lng) {
    if (!Array.isArray(rings) || !rings.length) return Infinity;
    const scaleX = 111320 * Math.cos((lat * Math.PI) / 180);
    const scaleY = 111320;
    let best = Infinity;
    for (const ring of rings) {
      if (!Array.isArray(ring) || ring.length < 3) continue;
      if (pointInRing(lat, lng, ring)) return 0;
      for (let i = 0; i < ring.length - 1; i += 1) {
        const [ax, ay] = [(ring[i][0] - lng) * scaleX, (ring[i][1] - lat) * scaleY];
        const [bx, by] = [(ring[i + 1][0] - lng) * scaleX, (ring[i + 1][1] - lat) * scaleY];
        const dx = bx - ax, dy = by - ay;
        const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)));
        best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
      }
    }
    return best;
  }

  /* Snap a viewpoint to the nearest node of a 200 m grid. The furthest a viewpoint can be from
   * its node is 200 / sqrt(2) = 141.4 m, and 141.4 + 100 (label radius) = 241.4 m < 300 m cache
   * tile radius, so one cached tile always covers the whole label circle of its cell. */
  function buildingCacheGrid(lat, lng) {
    const where = parseCoordinates(lat, lng);
    const stepLat = BUILDING_CACHE_GRID_METERS / 111320;
    const stepLng = BUILDING_CACHE_GRID_METERS / (111320 * Math.cos((where.lat * Math.PI) / 180));
    const gy = Math.round(where.lat / stepLat);
    const gx = Math.round(where.lng / stepLng);
    return {
      key: `${gx}|${gy}`,
      lat: gy * stepLat,
      lng: gx * stepLng,
      radiusMeters: BUILDING_CACHE_TILE_RADIUS
    };
  }

  /* Slice a cached pool of building blocks for one exact viewpoint: filter by polygon distance
   * to this viewpoint, recompute bearing/distance, run line-of-sight visibility from here, and
   * keep the tallest visible block per building name. Cached blocks are never mutated. */
  function buildingsForViewpoint(cachedBlocks, origin, radiusMeters = BUILDING_LABEL_RADIUS, maxLabels = 40) {
    const where = parseCoordinates(origin.lat, origin.lng);
    const radius = Math.min(600, Math.max(1, Number(radiusMeters) || BUILDING_LABEL_RADIUS));
    if (!Array.isArray(cachedBlocks)) return [];
    const local = [];
    for (const b of cachedBlocks) {
      const distanceMeters = ringsDistanceMetres(b.rings, where.lat, where.lng);
      if (distanceMeters > radius) continue;
      local.push({
        ...b,
        distanceMeters,
        centroidDistanceMeters: metresBetween(where.lat, where.lng, b.lat, b.lng),
        bearingFromPano: bearing(where.lat, where.lng, b.lat, b.lng)
      });
    }
    const visible = filterVisibleBuildings(local, { ...where, eyeHeight: origin.eyeHeight, groundHeight: origin.groundHeight }, radius);
    const byName = new Map();
    for (const item of visible) {
      const key = item.nameTC || item.nameEN.toUpperCase();
      const prev = byName.get(key);
      if (!prev || (item.topHeight ?? 0) > (prev.topHeight ?? 0)) byName.set(key, item);
    }
    return [...byName.values()].sort((a, b) => a.distanceMeters - b.distanceMeters).slice(0, maxLabels);
  }

  /* GeoJSON FeatureCollection -> visible building labels within radius metres of the viewpoint. */
  function parseBuildings(data, origin, radiusMeters = BUILDING_LABEL_RADIUS, maxLabels = 40) {
    const where = parseCoordinates(origin.lat, origin.lng);
    const blocks = parseBuildingBlocks(data, where, radiusMeters);
    return buildingsForViewpoint(blocks, where, radiusMeters, maxLabels);
  }

  /* ---- LandsD RoadCentreLine WFS street names ---- */

  function roadCentreUrl(lat, lng, radiusMeters = BUILDING_CACHE_TILE_RADIUS, count = 1500) {
    const where = parseCoordinates(lat, lng);
    const radius = Math.min(600, Math.max(20, Number(radiusMeters) || BUILDING_CACHE_TILE_RADIUS));
    const dLat = radius / 111320;
    const dLng = radius / (111320 * Math.cos((where.lat * Math.PI) / 180));
    const lower = `${(where.lat - dLat).toFixed(6)} ${(where.lng - dLng).toFixed(6)}`;
    const upper = `${(where.lat + dLat).toFixed(6)} ${(where.lng + dLng).toFixed(6)}`;
    const filter = `<Filter><Intersects><PropertyName>SHAPE</PropertyName>` +
      `<gml:Envelope srsName='EPSG:4326'><gml:lowerCorner>${lower}</gml:lowerCorner>` +
      `<gml:upperCorner>${upper}</gml:upperCorner></gml:Envelope></Intersects></Filter>`;
    const query = new URLSearchParams({
      service: "wfs", request: "GetFeature", typenames: "RoadCentreLine",
      outputFormat: "geojson", count: String(count), srsName: "EPSG:4326", filter
    });
    return `${WFS_ROAD_URL}?${query}`;
  }

  function titleCaseStreetEN(name) {
    if (!name || name !== name.toUpperCase()) return name;
    return name.toLowerCase().replace(/(^|[\s'(-])[a-z]/g, m => m.toUpperCase()).replace(/'S(?=\s|$)/g, "'s");
  }

  function geometryLines(geometry) {
    if (!geometry || !Array.isArray(geometry.coordinates)) return [];
    const lines = geometry.type === "MultiLineString" ? geometry.coordinates
      : geometry.type === "LineString" ? [geometry.coordinates] : [];
    return lines.filter(line => Array.isArray(line) && line.length >= 2);
  }

  // Parse WFS RoadCentreLine FeatureCollection into named polyline pieces (filtered spatially
  // by the WFS envelope; per-viewpoint distance and deduplication run in roadsForViewpoint).
  function parseRoadLines(data) {
    if (!data || data.type !== "FeatureCollection" || !Array.isArray(data.features)) return [];
    const out = [];
    for (const feature of data.features) {
      const p = feature?.properties || {};
      const nameTC = typeof p.CHINESESTREETNAME === "string" ? p.CHINESESTREETNAME.trim() : "";
      const rawEN = typeof p.ENGLISHSTREETNAME === "string" ? p.ENGLISHSTREETNAME.trim() : "";
      if (!nameTC && !rawEN) continue;
      const lines = geometryLines(feature.geometry).map(line =>
        line.filter(pt => Array.isArray(pt) && Number.isFinite(pt[0]) && Number.isFinite(pt[1])).map(pt => [pt[0], pt[1]])
      ).filter(line => line.length >= 2);
      if (!lines.length) continue;
      out.push({
        id: String(p.STREETCENTRELINEID ?? p.OBJECTID ?? p.GmlID ?? out.length),
        nameTC: nameTC || rawEN,
        nameEN: titleCaseStreetEN(rawEN || nameTC),
        lines
      });
    }
    return out;
  }

  // Nearest point on a set of polylines to (lat, lng); returns { lat, lng, distanceMeters, dirX, dirY }.
  function nearestOnLines(lines, lat, lng) {
    const scaleX = 111320 * Math.cos((lat * Math.PI) / 180);
    const scaleY = 111320;
    let best = null;
    for (const line of lines) {
      for (let i = 0; i < line.length - 1; i += 1) {
        const ax = (line[i][0] - lng) * scaleX, ay = (line[i][1] - lat) * scaleY;
        const bx = (line[i + 1][0] - lng) * scaleX, by = (line[i + 1][1] - lat) * scaleY;
        const dx = bx - ax, dy = by - ay;
        const len2 = dx * dx + dy * dy;
        const t = len2 > 1e-9 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
        const d = Math.hypot(ax + t * dx, ay + t * dy);
        if (!best || d < best.distanceMeters) {
          const len = Math.sqrt(len2) || 1;
          best = { lat: lat + (ay + t * dy) / scaleY, lng: lng + (ax + t * dx) / scaleX, distanceMeters: d, dirX: dx / len, dirY: dy / len };
        }
      }
    }
    return best;
  }

  function pointSegmentDist(x, y, x0, y0, x1, y1) {
    const dx = x1 - x0, dy = y1 - y0;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 1e-9 ? Math.max(0, Math.min(1, -(x0 * dx + y0 * dy) / len2)) : 0;
    return Math.hypot(x0 + t * dx, y0 + t * dy);
  }

  /* Simple street label slicing: keep only street names whose centreline comes within 3 m of the
   * viewpoint, with sampled points every ~8 m along those lines (tangent dir + bearing) so the
   * page can place one label on an in-view, unoccluded stretch at road level. The road itself is
   * never drawn or highlighted. */
  function roadsForViewpoint(cachedRoads, origin, radiusMeters = ROAD_LABEL_RADIUS, maxLabels = ROAD_MAX_LABELS) {
    const where = parseCoordinates(origin.lat, origin.lng);
    const radius = Math.min(400, Math.max(10, Number(radiusMeters) || ROAD_LABEL_RADIUS));
    if (!Array.isArray(cachedRoads)) return [];
    const scaleX = 111320 * Math.cos((where.lat * Math.PI) / 180);
    const scaleY = 111320;
    const byName = new Map();
    for (const piece of cachedRoads) {
      const key = piece.nameTC || piece.nameEN.toUpperCase();
      if (!byName.has(key)) byName.set(key, { nameTC: piece.nameTC, nameEN: piece.nameEN, lines: [] });
      for (const line of piece.lines) byName.get(key).lines.push(line);
    }
    const out = [];
    for (const [key, g] of byName) {
      const samples = [];
      let minDist = Infinity;
      for (const line of g.lines) {
        for (let i = 0; i < line.length - 1; i += 1) {
          const x0 = (line[i][0] - where.lng) * scaleX, y0 = (line[i][1] - where.lat) * scaleY;
          const x1 = (line[i + 1][0] - where.lng) * scaleX, y1 = (line[i + 1][1] - where.lat) * scaleY;
          const segLen = Math.hypot(x1 - x0, y1 - y0);
          if (segLen < 0.05) continue;
          const dMinSeg = pointSegmentDist(0, 0, x0, y0, x1, y1);
          if (dMinSeg < minDist) minDist = dMinSeg;
          const dirX = (x1 - x0) / segLen, dirY = (y1 - y0) / segLen;
          const steps = Math.max(1, Math.ceil(segLen / 5));
          for (let s = 0; s < steps; s += 1) {
            const t = s / steps;
            const px = x0 + (x1 - x0) * t, py = y0 + (y1 - y0) * t;
            const d = Math.hypot(px, py);
            if (d < 5 || d > radius) continue;
            const latP = where.lat + py / scaleY, lngP = where.lng + px / scaleX;
            samples.push({
              lat: latP, lng: lngP,
              distanceMeters: d,
              bearingFromPano: bearing(where.lat, where.lng, latP, lngP),
              dirX, dirY
            });
          }
        }
      }
      // The eye stands on the pavement, not on the centreline (Des Voeux Rd Central measures 14 m
      // from its own centreline), so a street qualifies by having any stretch at all inside the
      // label ring; the panel's frame placement and occlusion tests decide what gets painted.
      if (!samples.length) continue;
      out.push({
        id: key,
        nameTC: g.nameTC,
        nameEN: g.nameEN,
        distanceMeters: minDist,
        samples
      });
    }
    return out.sort((a, b) => a.distanceMeters - b.distanceMeters).slice(0, maxLabels);
  }

  /* All nearby building blocks (within radius metres) as 3D occlusion volumes, so the selected
   * building's highlight is blocked by adjoining buildings' real heights and footprints. */
  function occludersForViewpoint(cachedBlocks, origin, radiusMeters = 160) {
    const where = parseCoordinates(origin.lat, origin.lng);
    const radius = Number.isFinite(radiusMeters) ? radiusMeters : 160;
    if (!Array.isArray(cachedBlocks)) return [];
    const out = [];
    for (const b of cachedBlocks) {
      const distanceMeters = ringsDistanceMetres(b.rings, where.lat, where.lng);
      if (distanceMeters > radius) continue;
      out.push({
        rings: b.rings,
        baseHeight: Number.isFinite(b.baseHeight) ? b.baseHeight : null,
        topHeight: Number.isFinite(b.topHeight) ? b.topHeight : null,
        key: b.anonymous ? `anon:${b.id}` : (b.nameTC || String(b.nameEN || "").toUpperCase()),
        distanceMeters
      });
    }
    return out.sort((a, b) => a.distanceMeters - b.distanceMeters);
  }

  const _occPrismCache = new WeakMap();
  /* True when a nearby building's 3D volume (BaseHeight..TopHeight) blocks the line of sight from
   * the eye (fromLat, fromLng, fromZ mPD) to target point (toLat, toLng, toZ mPD). Used so street
   * labels on the blue road line never float over stretches hidden behind buildings. */
  function occludersBlockPoint(occluders, fromLat, fromLng, fromZ, toLat, toLng, toZ, selfKey) {
    if (!Array.isArray(occluders) || !occluders.length || !Number.isFinite(fromZ)) return false;
    let entry = _occPrismCache.get(occluders);
    const scaleX = 111320 * Math.cos((fromLat * Math.PI) / 180), scaleY = 111320;
    if (!entry || entry.fromLat !== fromLat || entry.fromLng !== fromLng || entry.eyeZ !== fromZ) {
      const prisms = [];
      for (const o of occluders) {
        if (!o || !Array.isArray(o.rings)) continue;
        const base = Number.isFinite(o.baseHeight) ? o.baseHeight : fromZ - 2.5;
        const top = Number.isFinite(o.topHeight) ? Math.max(o.topHeight, base + 1.5) : base + 12;
        const rings = o.rings.map(r => r.map(([lng, lat]) => [(lng - fromLng) * scaleX, (lat - fromLat) * scaleY]));
        // Same rule as the building annotations: a coarse footprint the eye stands inside is a
        // generalisation artefact and must not shadow every street name in the view.
        if (rings.some(ring => pointInRingXY(0, 0, ring))) continue;
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const ring of rings) {
          for (const pt of ring) {
            if (pt[0] < minX) minX = pt[0]; if (pt[0] > maxX) maxX = pt[0];
            if (pt[1] < minY) minY = pt[1]; if (pt[1] > maxY) maxY = pt[1];
          }
        }
        const v0 = o.rings[0]?.[0];
        prisms.push({ rings, zb: base - fromZ, zt: top - fromZ, minX, maxX, minY, maxY,
          key: o.key || "", sig: v0 ? `${v0[0].toFixed(6)},${v0[1].toFixed(6)}` : "" });
      }
      entry = { fromLat, fromLng, eyeZ: fromZ, prisms };
      _occPrismCache.set(occluders, entry);
    }
    const x = (toLng - fromLng) * scaleX, y = (toLat - fromLat) * scaleY, z1 = toZ - fromZ;
    for (const p of entry.prisms) {
      // LandsD splits one building into several wings; none of them may hide its own card.
      if (selfKey && p.key === selfKey) continue;
      if (segmentCrossesPrism(p, x, y, z1, 0.0008, 0.99)) return true;
    }
    return false;
  }

  const core = {
    SEARCH_URL, BY_ID_URL, TILE_URL, THUMB_URL, WFS_BUILDING_URL, WFS_ROAD_URL, errors,
    BASEMAP_HOSTS, BASEMAP_PATH, LABEL_PATH, LABEL_LANGUAGES,
    BASEMAP_TILE_SIZE, BASEMAP_MIN_ZOOM, BASEMAP_MAX_ZOOM, BASEMAP_ATTRIBUTION,
    BUILDING_LABEL_RADIUS, BUILDING_CACHE_TILE_RADIUS, BUILDING_CACHE_GRID_METERS,
    ROAD_LABEL_RADIUS, ROAD_MAX_LABELS, roadCentreUrl, parseRoadLines, roadsForViewpoint,
    Enum, toProtobufUrl, searchBody, byIdUrl, stripGuard,
    parseCoordinates, parseRadius, validatePanoId, normalizeHeading,
    parsePanoMessage, parseSearchResponse, parsePhotometaResponse,
    tilePlan, tileUrl, thumbnailUrl,
    compassAtColumn, columnForCompass, bearing, metresBetween, angleDifference,
    metresPerDegree, offsetByMetres, preciseMetres,
    neighbourForHeading, fileName,
    labelLanguage, basemapTileUrl, mercatorTile, mercatorMetresPerPixel,
    basemapPlan, compassPoint, fovDegrees, metadataDocument,
    buildingUrl, geometryCentroid, geometryDistanceMetres,
    parseBuildingBlocks, filterVisibleBuildings, parseBuildings,
    ringsDistanceMetres, buildingCacheGrid, buildingsForViewpoint, occludersForViewpoint,
    occludersBlockPoint
  };

  root.SVCore = core;
  if (typeof module !== "undefined" && module.exports) module.exports = core;
})(globalThis);
