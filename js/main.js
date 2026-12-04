/**
 * main.js - application entry point (loaded by index.html as an ES module).
 *
 * Start-up order:
 *   1. read URL overrides and the server's settings,
 *   2. ask the server which 3D models exist,
 *   3. create the MapLibre map (street + satellite base maps),
 *   4. once the map has loaded: add the 3D aircraft layer, wire up the UI,
 *      and start polling for aircraft.
 *
 * Module map:
 *   config.js          tunable numbers, URL overrides
 *   state.js           aircraft store + UI state shared between modules
 *   aircraft-types.js  aircraft type -> 3D model table
 *   models.js          loading / baking the .glb models
 *   layer.js           three.js drawing inside the map, picking
 *   feed.js            polling the server, flight / airport lookups
 *   follow.js          camera that follows a plane (camera angles)
 *   controls.js        exit / gear / info buttons in the top-right control column
 *   ui.js              settings panel, selection ring, info card, flight bar
 *   tracked.js         map.html?track=ID: follow a scheduled flight for good
 */

import { CONFIG, applyUrlOverrides } from "./config.js";
import { aircraftStore } from "./state.js";
import { loadModelIndex } from "./models.js";
import { createAircraftLayer } from "./layer.js";
import { loadServerConfig, startFeed } from "./feed.js";
import { initUi } from "./ui.js";
import { ButtonGroupControl, ICONS } from "./controls.js";
import { enterTrackedMode, fetchTrackedView, runTrackedMode } from "./tracked.js";

/**
 * MapLibre style containing BOTH base maps; the switcher in ui.js shows one
 * and hides the other (`setMapType`), so switching is instant:
 *   - "street":    OpenStreetMap standard tiles
 *   - "satellite": Esri World Imagery, plus an optional (initially hidden)
 *                  overlay of place names and borders
 * No API key is needed.
 */
function buildMapStyle() {
  const satellite = CONFIG.mapType === "satellite";
  return {
    version: 8,
    sources: {
      street: {
        type: "raster",
        tiles: CONFIG.streetTiles,
        tileSize: 256,
        maxzoom: 19,
        attribution: "© OpenStreetMap contributors"
      },
      satellite: {
        type: "raster",
        tiles: [CONFIG.satelliteTiles],
        tileSize: 256,
        maxzoom: 19,
        attribution:
          "Imagery © Esri, Maxar, Earthstar Geographics, and the GIS User Community"
      },
      labels: {
        type: "raster",
        tiles: [CONFIG.labelTiles],
        tileSize: 256,
        maxzoom: 19
      }
    },
    layers: [
      // Deep blue shows only while tiles are still loading
      { id: "background", type: "background", paint: { "background-color": "#0b2538" } },
      {
        id: "street",
        type: "raster",
        source: "street",
        layout: { visibility: satellite ? "none" : "visible" }
      },
      {
        id: "satellite",
        type: "raster",
        source: "satellite",
        layout: { visibility: satellite ? "visible" : "none" }
      },
      {
        id: "labels",
        type: "raster",
        source: "labels",
        layout: { visibility: "none" }
      }
    ]
  };
}

/** Full-screen message (e.g. the tracked flight does not exist) with a way back. */
function showFatal(message) {
  const box = document.createElement("div");
  box.id = "fatal";
  const text = document.createElement("p");
  text.textContent = message;
  const link = document.createElement("a");
  link.href = "/";
  link.textContent = "Back to the dashboard";
  box.append(text, link);
  document.body.append(box);
}

async function main() {
  applyUrlOverrides();

  const status = document.getElementById("status-text");

  // map.html?track=<id>: the map follows one scheduled flight (tracked.js).
  const trackId = new URLSearchParams(location.search).get("track");
  let trackedView = null;
  if (trackId) {
    try {
      trackedView = await fetchTrackedView(trackId);
    } catch (error) {
      return showFatal(error.message);
    }
    enterTrackedMode(trackedView);
  }

  await Promise.all([loadServerConfig(), loadModelIndex().catch((error) => {
    console.error("Could not load the model list:", error);
    status.textContent = "No 3D models found";
  })]);

  const map = new maplibregl.Map({
    container: "map",
    style: buildMapStyle(),
    center: CONFIG.center,
    zoom: CONFIG.zoom,
    pitch: CONFIG.pitch,
    bearing: CONFIG.bearing,
    maxPitch: 80,
    maxZoom: 20,
    antialias: true
  });

  // Top of the right-hand button column: back to the dashboard.
  map.addControl(
    new ButtonGroupControl([
      {
        id: "exit-button",
        title: "Exit to the dashboard",
        icon: ICONS.exit,
        onClick: () => { location.href = "/"; }
      }
    ]),
    "top-right"
  );
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), "top-right");

  map.on("load", () => {
    const layer = createAircraftLayer();
    map.addLayer(layer);

    const ui = initUi({ map, layer });

    startFeed((info) => {
      if (!info.ok) ui.setStatus(info.message);
      else if (info.stale) ui.setStatus("Live (cached)");
      else ui.setStatus(`Live · ${CONFIG.pollIntervalMs / 1000}s updates`);
    });

    if (trackedView) runTrackedMode({ ui });
  });

  // Handy for debugging in the browser console / automated tests.
  window.__tinyAirspace = { map, CONFIG, aircraftStore };
}

main().catch((error) => {
  console.error(error);
  document.getElementById("status-text").textContent = "Failed to start";
});
