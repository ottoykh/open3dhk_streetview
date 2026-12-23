# Open3DHK Street View (keyless)

A Chrome extension that puts Google Street View inside the Hong Kong government's
[Open3DHK](https://3d.map.gov.hk) map. Click a point on the mesh and the nearest Street View
panorama renders as a perspective view from the panorama's own eye point, layered over the 3D
city model — no Google Maps API key, no billing account.

## What it does

- **Click to open a panorama.** One click on the mesh resolves the nearest panorama and renders it
  from its measured eye point in a WebGL canvas stacked directly above Cesium's canvas, so the
  pano and the mesh share a camera.
- **Opacity blending.** A slider fades the panorama over the mesh so you can compare imagery against
  the building model at the same viewpoint.
- **Neighbour arrows.** Step along the road network to adjacent panoramas.
- **Capture history.** Panoramas near the point from other survey dates, within 5 m. Dates warm in
  the background, so switching is instant rather than a re-download.
- **Download the rendered view.** Saves what you are actually looking at (mesh + panorama blended at
  the current opacity) as PNG or JPEG, plus an optical crop of the panorama.

## Install

There is no Chrome Web Store listing — this is distributed from GitHub.

1. Download and unzip `open3dhk-streetview-v0.1.0.zip` from the [latest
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

## Permissions

Declared in `manifest.json`, and each one is used:

| Permission | Why |
| --- | --- |
| `offscreen` | Saves rendered-view downloads with an extension-origin blob URL so the suggested filename survives; `chrome.downloads` drops filenames for blob URLs. |
| `maps.googleapis.com` | Panorama search. |
| `www.google.com` | Panorama metadata. |
| `streetviewpixels-pa.googleapis.com` | Image tiles and thumbnails. |
| Content script on `3d.map.gov.hk` | The extension only runs on that one site. |

No host permission covers general browsing, and there is no broad `<all_urls>` access.

## Privacy

Nothing is collected, stored, or sent anywhere except Google. Every request from the service worker
uses `credentials: "omit"`, so your Google cookies are not attached. There is no analytics, no
storage of coordinates or panorama IDs, and no server of the author's in the loop. Coordinates and
panorama IDs you cause to be looked up are sent to Google as part of the ordinary request.

## How it is built

| File | Role |
| --- | --- |
| `manifest.json` | MV3 manifest. |
| `guard.js` | Runs in the page's main world at `document_start`. |
| `page.js` → `page.bundle.js` | Main-world bridge: mesh picking, the WebGL lens, camera sync. |
| `panel.js` → `panel.bundle.js` | Isolated-world UI: the icon and popover. |
| `svcore.js` | Shared, DOM-free logic: protobuf field encoding, tile planning, response parsing. |
| `worker.js` | Service worker; the only context with host permissions, so all Google traffic runs here. |
| `offscreen.html` / `offscreen.js` | Offscreen document for blob downloads. |

`page.bundle.js` and `panel.bundle.js` are built from `page.js` / `panel.js` plus `svcore.js`. The
bundles are committed so an unpacked install works straight from the folder with no build step.

## Limitations

- Hong Kong coverage only, and it is patchy: Open3DHK's mesh and Google's panorama coverage do not
  line up everywhere, so some clicks name no panorama.
- Google's endpoints are undocumented and can change without notice. If requests start failing with
  refusals, back off — 429 responses come from asking too often.
- Panorama imagery is Google's copyright work. Treat downloads as personal reference material and
  check Google's terms before republishing them.

## License

Not yet chosen. All code is the author's; Street View imagery is Google's.
