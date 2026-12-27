# Open3DHK Street View (keyless)

A Chrome extension that puts Google Street View inside the Hong Kong government's
[Open3DHK](https://3d.map.gov.hk) map. Click a point on the mesh and the nearest Street View
panorama renders as a perspective view from the panorama's own eye point, layered over the 3D
city model — no Google Maps API key, no billing account.

## What it does

- **Click to open a panorama.** One click on the mesh resolves the nearest panorama and renders it
  from its measured eye point in a WebGL canvas stacked directly above Cesium's canvas, so the
  pano and the mesh share a camera.
- **Opacity blending.** Opens at 100% photo opacity; a slider fades the panorama over the mesh so
  you can compare imagery against the building model at the same viewpoint.
- **Neighbour arrows.** Step along the road network to adjacent panoramas.
- **Point at a place in the photo to go there.** Hold and drag to turn the panorama, release, then
  click inside the photo. That pixel is inverted through the same lens basis the shader, the labels
  and the road paint use, giving the bearing it points at, and movement follows **how Google actually
  links its panoramas**: the hop whose own link bearing lies nearest that bearing (within 70°) is
  taken, which is the same move the chevron painted on the road offers — so a click never teleports
  you to an unreachable spot, it walks you down the street. The arrows work identically: ↑↓←→ (keys,
  `W A S D`, or the four buttons under the minimap) take the linked panorama in that direction.
  Only when **no link points that way** does the request become a search: it reaches out 25 m, and if
  the imagery still has nothing, an **amber pin drops on the aimed point** for the fine work —
  **each further press moves it exactly 5 m, Shift makes it 1 m**, and every move re-searches.
  Steps are measured on the WGS84 ellipsoid with the arc lengths for this latitude (110734.6 m per
  degree of latitude and 103029.4 m per degree of longitude at 22.32°N, not the 111320 m mean-radius
  constant the distance readouts use), so a moved metre is the same length as a measured metre.
  A **double click never moves you** — that stays the site's own zoom gesture, so the aim waits
  240 ms to tell one click from two. `Enter` re-searches without moving; `Backspace` drops the pin.
  The result reads on the map instead of in sentences: an amber ring on a dashed line out from where
  you stand, the pin labelled with its distance and compass point (riding the nearest frame edge,
  dimmed, when the target itself falls below the view), and one quiet line under the map —
  `target 15 m NNE`. Nothing else is said: no panorama IDs, no capture counts, no commentary on
  where a move landed.
- **Capture history.** Panoramas near the point from other survey dates, within 5 m. Dates warm in
  the background, so switching is instant rather than a re-download.
- **LandsD minimap with heading and view cone.** A compact minimap in the bottom-left (zoom 17 by
  default) shows the live heading, cardinal point and FOV, the panorama's position on the Lands
  Department basemap with place-name labels (English / 繁 / 简), neighbour panoramas, and a view-cone
  fan whose angle follows the live horizontal FOV — so the fan narrows as you zoom in and widens as
  you zoom out. A small map chip in the panel's top row toggles the minimap, and `− / +` changes
  map zoom independently (z10–z20).
- **Building name annotations within 100 m.** Queries the Lands Department's WFS Building service
  for building footprints around the viewpoint, marks each building's centroid on the minimap and
  places a label on the visible facade in the 360 view showing both its Traditional Chinese and English
  name (hover for height, storeys and distance). **True 3D line-of-sight blockage**: the eye is
  placed by its measured height *above the street* rather than by its absolute elevation — Cesium
  reports it on the WGS84 ellipsoid and Google on MSL, while `BaseHeight`/`TopHeight` are absolute
  mPD — anchored to the median `BaseHeight` of the buildings within 60 m so the eye shares the
  datum the prisms use; rays are then tested against every nearby building's 3D volume (footprint
  extruded from `BaseHeight` to `TopHeight`). A building is only annotated when an actual point on
  its own wall is visible from that eye, and the card sits at the **facade's own street level**: the
  anchor is that building's `BaseHeight`, capped so it can never rise above the eye line — a name
  written above the horizon floats off the wall that carries it and reads against open sky. When a
  nearer wall shadows exactly that band, the anchor walks **up from the base to the lowest genuinely
  open level that is still below the eye**, so a wall behind a low neighbour still gets a card, while
  a block whose only open band stands above the eye is simply not readable from here; **any building
  annotation
  blocked by another building's 3D volume is removed entirely** (never drawn floating over a
  foreground facade). A footprint that contains the eye never shadows anything: LandsD generalises
  dense blocks into coarse polygons that swallow the pavement. Only buildings whose visible facade lies inside
  the minimap's view-cone fan
  (heading ± horizontal FOV / 2) are annotated, so labels follow your look direction and zoom.
  **"Directly visible" rules** — an annotation appears only when the building can genuinely be
  read from the viewpoint:
  - *Blocked* — every sight line to the facade hits another building's 3D volume first, so the
    annotation is dropped.
  - *Sliver* — only a narrow strip of facade is open (through a gap between two buildings, or
    under the raised base of a podium). The open strip must be wide enough to carry the label
    (~0.085 m of facade per metre of distance), otherwise the annotation is dropped.
  - *Card hidden* — the label card itself must be clear: its screen rectangle (the real rendered
    card, at the live horizontal FOV) is ray-tested at its corners against the same 3D volumes, so
    a label is never drawn inside a foreground building's roofline even when the zoom makes the
    card span tens of metres of facade.
  - *Unnamed walls* — LandsD footprints without a name are still loaded as occluders (never as
    labels), so an unnamed terrace in front hides the buildings behind it.
  - *Own wings* — LandsD splits many buildings into several overlapping footprint polygons. Those
    wings are treated as one building and never hide it; only a genuinely different building in
    front can block the annotation.
  - *Front not open enough* — the ray cast counts, per building, how many of its facade rays a
    nearer building leaves open. The annotation needs the **street-facing face to be at least 35%
    open**: a tower whose front wall sits almost entirely behind the row in front gets no card. The
    side and rear no longer matter, because the name is read off the wall that faces the street — an
    earlier rule that also required 70% of the whole facade open cost labels at three of three test
    viewpoints without ever hiding a card that the front-face test had already approved.
  Clicking an annotation (or its minimap diamond) fills and outlines that building's footprint
  polygon in red on the minimap (no bounding box); clicking anywhere else clears the selection.
  On the pano image itself, **only the clicked building is highlighted**, at a **35% red fill with
  no outline**. The highlight is rendered as true 3D volumes on a WebGL overlay with a depth buffer
  and **respects viewpoint blockage from adjoining buildings**: all nearby building blocks within
  160 m are extruded from their `BaseHeight` to `TopHeight` and drawn into the depth buffer first
  (colour writes off), then the clicked building's footprint polygons (buffered outward by 2 m and
  extruded from `BaseHeight` to `TopHeight`) are drawn depth-tested (`LEQUAL` with a small depth
  bias). Only surfaces actually visible from the eye's perspective survive, so parts of the
  selected building hidden behind adjoining buildings' 3D volumes are not highlighted, and
  overlapping surfaces never stack alpha. Clicking anywhere else removes it.
- **Street names painted on the road (LandsD RoadCentreLine).** Fetches `RoadCentreLine` from LandsD
  WFS (`CHINESESTREETNAME` and `ENGLISHSTREETNAME`, filtered by a 300 m envelope and cached in the
  same area tiles as buildings). **Only the street name text is shown — the road centreline itself
  is not drawn or highlighted.** The name is **painted flat on the tarmac**, the way Google Maps
  paints it: the characters lie in the road plane, their baseline runs along the street, and they
  read away from the driver. The paint is a DOM element inside a **CSS 3D ground scene** whose axes
  are east / south / up at 100 px per metre; a single `matrix3d` on the scene node carries the same
  camera basis the panorama shader uses, so the browser's own perspective reproduces the pano's
  foreshortening exactly — the ground plane, the pitch and the zoom all fall out of it (verified to
  within 0.85 px against the lens projection). A street's name is a candidate once **any stretch of
  its centreline lies 5–150 m from the viewpoint** (the eye stands on the pavement, never on the
  centreline — Des Voeux Road Central measures 14 m from its own); the stretch that carries the name
  is a **near one (6–26 m) in the lower part of the frame**, inside your view fan, **not hidden
  behind a building's 3D volume**, clear of the building label cards, and clear of every other
  street name: **each painted character — Chinese run and English line — keeps its own screen box**,
  so two street names can never share a pixel (audited at 0 px of overlap across three viewpoints and
  eight headings). Because flat paint foreshortens by stand/distance, each run is **sized from its own
  distance** (one character projects ~62 px wide, stretched across the run so the foreshortened
  cap height stays readable), and along-view runs start at the near sample so the first character
  is the readable one while the rest recede with the street. Road surface height follows the
  terrain only as a *relative* slope from the viewpoint: globe heights are ellipsoidal while the
  eye bridge is mPD, so mixing them absolutely would sink the paint ~20 m below the tarmac.
  A small building chip in the panel's top row turns building and street annotations on or off;
  building names are also included in the metadata download, and both labels and the highlight
  appear in rendered-view saves.
- **Capture index on the minimap.** Every panorama Google has taken around the point is listed by
  the metadata service. On the **minimap** they appear as blue coverage dots (the captures that are
  linked to this one in the navigation graph are drawn solid), and clicking one loads that exact
  capture — so the index can be read off the flat map. The 3D model itself carries no pano markers.
- **Automatic heading alignment (pano ↔ mesh).** Google reports a camera pose that is sometimes
  off by a few degrees, which leaves the panorama visibly sliding against the building model. When
  a panorama is opened, the mesh is **rendered from the panorama's own eye point** into a compass
  space panorama (through the site's real camera frustum, so the frames line up exactly), Google's
  equirectangular photo is resampled into the same space, and the two are matched: SIFT keypoints
  and descriptors, a Lowe ratio test, and a RANSAC fit to a circular translation give the heading
  shift; a normalised cross-correlation over the same band reads the shift to sub-pixel accuracy
  and the feature inliers confirm it, so a repetitive facade cannot fake a match. The correction is
  applied to the panorama shader's pose, and it is only used when the evidence is solid (enough
  inliers, a low residual, and the two methods agreeing). Measured against a known ground truth,
  the recovered heading is accurate to **0.05°**; an unrelated photo is rejected outright.
- **One integrated download menu.** A single download button opens three save options:
  - *rendered view* — what you are actually looking at (mesh + panorama blended at the current
    opacity), as PNG + JPEG;
  - *full panorama* — every max-zoom tile stitched into the original equirectangular image
    (typically 16384 × 8192), saved as a high-quality JPEG with a live tile/encoding progress bar;
  - *metadata* — a JSON document with the panorama ID, coordinates, capture date, camera pose,
    address, copyright, all zoom levels and tile dimensions, linked neighbours with bearings, and
    the current view heading / FOV / minimap settings.

## Install

There is no Chrome Web Store listing — this is distributed from GitHub.

1. Download and unzip `open3dhk-streetview-v0.2.0.zip` from the [latest
   release](https://github.com/ottoykh/open3dhk_streetview/releases/latest), or clone the repo:
   ```
   git clone https://github.com/ottoykh/open3dhk_streetview.git
   ```
2. Open `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the folder that contains `manifest.json`.
5. Reload any open `3d.map.gov.hk` tab. The Street View icon appears in the map controls.

> Unpacked extensions are a developer-install path. Chrome may prompt to disable them when it
> restarts — re-enable from `chrome://extensions`.

## Usage

The icon sits with the other map controls and is deliberately quiet: one button, and a small
popover only once a panorama exists.

1. Load Open3DHK and let the scene settle.
2. Turn on pick mode in the panel, then click a street-level point on the mesh.
3. Drag to look around; use the arrows to move along the road, the calendar to change survey date,
   and the opacity slider to blend against the model.
4. To move: an arrow key (or the ↑↓←→ buttons under the minimap) takes the panorama Google links
   that way, and a click inside the photo takes the link that points at the place you aimed at. A
   double click does nothing — that gesture stays the site's zoom. Only where no link goes that way
   does the amber pin appear for 5 m nudging (Shift: 1 m), re-searching each press; `Backspace`
   clears it.
5. In the 360 view, read the heading and FOV from the bottom-left LandsD minimap header and watch
   its view cone follow your heading and wheel zoom. Use the minimap's `EN / 繁 / 简` buttons to
   switch label language and `− / +` to change map zoom.
6. The panel has two icon-only buttons: **Download** (left — opens one compact menu for *view*,
   *full pano* or *info*) and **Exit** (right, blue — step out of the 360 view and clear the
   panorama from the map). Both have tooltips and accessible labels. Exiting hides the pano
   information and minimap and removes the panorama; clicking the icon starts a new pick whenever
   you want another street.

## Permissions

Declared in `manifest.json`, and each one is used:

| Permission | Why |
| --- | --- |
| `offscreen` | Saves rendered-view, full-pano and metadata downloads with an extension-origin blob URL so the suggested filename survives; `chrome.downloads` drops filenames for blob URLs. |
| `maps.googleapis.com` | Panorama search. |
| `www.google.com` | Panorama metadata. |
| `streetviewpixels-pa.googleapis.com` | Image tiles, thumbnails and full-resolution stitching. |
| `mapapi.hkmapservice.gov.hk` | Lands Department basemap and topo label tiles for the minimap. |
| `mapapi.geodata.gov.hk` | Legacy LandsD Map API host, used as a fallback until 15 March 2027. |
| `portal.csdi.gov.hk` | LandsD WFS Building footprints and RoadCentreLine centrelines for annotations. |
| Content script on `3d.map.gov.hk` | The extension only runs on that one site. |

No host permission covers general browsing, and there is no broad `<all_urls>` access.

## Privacy

Nothing is collected, stored, or sent anywhere except Google and the Lands Department's public Map
API. Every request from the service worker uses `credentials: "omit"`, so your Google cookies are not
attached. There is no analytics, no storage of coordinates or panorama IDs, and no server of the
author's in the loop. Coordinates and panorama IDs you cause to be looked up are sent to Google as
part of the ordinary request; minimap tiles are fetched anonymously from LandsD. The minimap carries
the required "Map from Lands Department" attribution.

## How it is built

| File | Role |
| --- | --- |
| `manifest.json` | MV3 manifest. |
| `guard.js` | Runs in the page's main world at `document_start`. |
| `page.js` → `page.bundle.js` | Main-world bridge: mesh picking, the WebGL lens, camera sync. |
| `panel.js` → `panel.bundle.js` | Isolated-world UI: icon, popover, LandsD minimap and download buttons. |
| `svcore.js` | Shared, DOM-free logic: protobuf field encoding, tile planning, response parsing, Web Mercator basemap/label planning, compass/FOV and metadata document. |
| `worker.js` | Service worker; the only context with host permissions, so all Google and LandsD traffic runs here. |
| `offscreen.html` / `offscreen.js` | Offscreen document for blob downloads. |
| `build-keyless.cjs` | Rebuilds the two committed bundles from `svcore.js` + `page.js` / `panel.js`. |

`page.bundle.js` and `panel.bundle.js` are built from `page.js` / `panel.js` plus `svcore.js` via
`node build-keyless.cjs`. The bundles are committed so an unpacked install works straight from the
folder with no build step.

## LandsD Map API

The minimap uses the [Lands Department Topographic Map (basemap)
API](https://portal.csdi.gov.hk/csdi-webpage/apidoc/TopographicMapAPI) and [Map Label
API](https://portal.csdi.gov.hk/csdi-webpage/apidoc/MapLabelAPI) — WGS84 XYZ tiles at
`.../xyz/basemap/WGS84/{z}/{x}/{y}.png` and `.../xyz/label/hk/{en|tc|sc}/WGS84/{z}/{x}/{y}.png`.
Requests are cached per worker lifetime and capped at 8 concurrent tiles; 204 No Content label tiles
are cached as empty so blank tiles are not re-fetched. Attribution: **Map from Lands Department**.

Building annotations use the [LandsD WFS Building
layer](https://portal.csdi.gov.hk/server/services/common/landsd_rcd_1637211194312_35158/MapServer/WFSServer)
(`typenames=Building`, `outputFormat=geojson`, `srsName=EPSG:4326`, `SHAPE` Intersects filter).
Buildings whose footprint lies within 100 m of the viewpoint are candidates for 3D visibility:
rays are cast from the eye point at a uniform 0.4° grid, each ray is stopped at the first
wall of every footprint it meets, and each wall point is then tested with an exact segment-vs-prism
intersection against all other buildings (footprint extruded from `BaseHeight` to `TopHeight`,
against the eye resolved onto that same mPD datum). A building is annotated only if a contiguous angular run of
unblocked wall points survives — the run's midpoint becomes `visiblePoint`, a facade point in the
middle of the building's widest visible arc, taken at the **lowest level of that wall the sight line
is genuinely open at** (searched up from `BaseHeight`, capped at `min(TopHeight, eye + max(4 m,
0.6 × distance))` so an anchor cannot escape to a roofline), and the label is projected from that
`visibleLevel` with no artificial upward floating or
vertical nudging, using the lens camera basis and showing `BuildingNameTC` and `BuildingNameEN`.
Footprints that contain the eye — LandsD generalises dense blocks into coarse polygons that swallow
the pavement — are skipped as shadow casters. The same resolved eye also gates street names and
fills the highlight depth buffer, so projection and visibility agree.
Fully occluded buildings, slivers seen through gaps, and annotations whose label card would sit
inside a foreground building are dropped before they reach the panel; the ray cast also measures
what fraction of each building's front-facing rays nearer buildings leave open, and drops any
building whose street-facing face is less than 35% open. The panel then
re-tests each surviving card's screen rectangle at the live FOV against the occluder prisms (which
include unnamed LandsD footprints, and exclude every wing of the card's own building), so widening
the zoom can never leave a card painted over a nearer wall. To avoid re-fetching on every
step, footprints are downloaded in larger area tiles (300 m radius around a 200 m grid node, up to
30 tiles kept in the service worker) and sliced per exact viewpoint — distances, bearings and
3D line-of-sight visibility are always computed for the current camera position, so moving to a nearby
panorama reuses the cached area without another WFS request. Street centrelines use the same
area-tile grid cache against the RoadCentreLine WFS endpoint, deduplicated by Chinese/English
street name and anchored on the nearest point of each street's polyline within 150 m. Visibility runs
on flat typed arrays (8–13 ms per viewpoint), finished viewpoints are cached per worker and per panel
(keyed by viewpoint and eye-height bucket), and neighbour `prefetch` also warms their building areas and
labels in the background. The minimap bakes
basemap and label tiles into one offscreen bitmap and coalesces heading repaints per animation frame,
while floating labels reuse DOM nodes and pre-sorted lists during look-drags.

## Limitations

- Hong Kong coverage only, and it is patchy: Open3DHK's mesh and Google's panorama coverage do not
  line up everywhere, so some clicks name no panorama.
- Because a card is capped at the eye line, a hillside viewpoint sees fewer names than there are
  buildings: at the Central test point only one annotation survives, because 君頤峰第八座, 君頤峰
  第九座 and 東華學院馬錦燦紀念大樓 have no open facade below the eye there (their bases stand
  16–21 m above the resolved eye), where the previous build anchored them at that above-eye band;
  at the TST aim point the same rule drops 東寶大廈, 旺角中心, 東方大廈 and 偉基樓. They are
  unreadable there, not missing imagery — and no visibility fraction can bring them back, which is
  why widening the front-face rule adds names elsewhere but not at that hillside.
- Google's endpoints are undocumented and can change without notice. If requests start failing with
  refusals, back off — 429 responses come from asking too often.
- Panorama imagery is Google's copyright work. Treat downloads as personal reference material and
  check Google's terms before republishing them.
- LandsD footprints are extruded from `BaseHeight`/`TopHeight`, which are coarse: podiums, canopies
  and arcades are not modelled, so an annotation can survive that a real-world overhang would have
  hidden. The rules are deliberately conservative for that reason — slivers and label cards that
  are not provably clear are dropped rather than shown.

## License

Not yet chosen. All code is the author's; Street View imagery is Google's.
