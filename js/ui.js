/**
 * ui.js - everything the user can see or touch outside the map itself:
 *
 *   - the top-left Settings panel (filter box, map type, plane size,
 *     location: coordinates / airport code / search range, aircraft count,
 *     connection status),
 *   - the gear and info buttons in the top-right control column, which
 *     minimise / restore the Settings panel and the info card,
 *   - clicking a plane: selection ring + the info card,
 *   - following the selected plane (Follow button; the camera angles live in
 *     the Settings panel; the bottom flight bar shows speed and times),
 *   - the "tracked flight" rules (map.html?track=ID, see tracked.js): the plane
 *     cannot be unfollowed, the location settings are hidden, both cards start
 *     minimised,
 *   - the pointer cursor while hovering a plane.
 *
 * All text coming from FlightRadar24 is inserted with `textContent` (never
 * innerHTML), so odd callsigns or airport names cannot inject markup.
 */

import { CONFIG } from "./config.js";
import { aircraftStore, state } from "./state.js";
import { pickAircraft } from "./layer.js";
import { fetchDetails, lookupAirport, refreshFeed } from "./feed.js";
import { ButtonGroupControl, ICONS } from "./controls.js";
import { CAMERA_MODES, createFollowController } from "./follow.js";

// ----------------------------------------------------------------------
// Formatting helpers
// ----------------------------------------------------------------------

const COMPASS = [
  "N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
  "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"
];

/** 0..360 degrees -> "NNE". */
function compass(degrees) {
  return COMPASS[Math.round(degrees / 22.5) % 16];
}

function formatAltitude(ac) {
  if (ac.onGround) return "On the ground";
  const feet = ac.altFt || 0;
  const level = feet >= 18000 ? `  (FL${String(Math.round(feet / 100)).padStart(3, "0")})` : "";
  return `${feet.toLocaleString()} ft${level}`;
}

function formatSpeed(ac) {
  const kt = ac.groundSpeedKt || 0;
  return `${kt} kt  (${Math.round(kt * 1.852)} km/h)`;
}

function formatVertical(ac) {
  const fpm = ac.verticalSpeedFpm || 0;
  if (Math.abs(fpm) < 50) return "Level";
  return `${fpm > 0 ? "Climbing" : "Descending"} ${Math.abs(fpm).toLocaleString()} ft/min`;
}

/** Unix seconds -> local "14:05", or null. */
function formatClock(unixSeconds) {
  if (!unixSeconds) return null;
  return new Date(unixSeconds * 1000).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit"
  });
}

/** Unix seconds -> clock text for the flight bar ("—" when unknown). */
const clockOrDash = (unixSeconds) => formatClock(unixSeconds) || "—";

/** Airport -> "Heathrow Airport, London, United Kingdom" (whatever is known). */
function describeAirport(airport) {
  if (!airport) return "";
  return [airport.name, airport.city, airport.country]
    .filter(Boolean)
    .filter((part, i, all) => all.indexOf(part) === i)
    .join(", ");
}

// ----------------------------------------------------------------------
// DOM lookup
// ----------------------------------------------------------------------

const $ = (id) => document.getElementById(id);

// ----------------------------------------------------------------------
// Public entry point
// ----------------------------------------------------------------------

/** Open / minimised state of the two floating cards. */
const ui = { settingsOpen: true, infoOpen: true };

/** The top-right gear / info buttons (see `initControls`). */
let controlButtons = null;

/** Camera controller (see follow.js), created in `initUi`. */
let follow = null;

/**
 * Wire up the whole UI.
 *
 * @param {object} options
 * @param {maplibregl.Map} options.map
 * @param {{visibleCount: number}} options.layer  the aircraft custom layer
 * @returns {{setStatus: (text: string) => void}}
 */
export function initUi({ map, layer }) {
  follow = createFollowController(map);

  // A tracked flight opens with both cards closed (the map is the point).
  if (state.tracked) {
    ui.settingsOpen = false;
    ui.infoOpen = false;
  }

  initControls(map);
  initPanel(map);
  initLocation(map);
  initSelection(map, layer);
  initFollowControls();

  return {
    setStatus: (text) => ($("status-text").textContent = text),
    /** Tracked mode: the plane is on the map, lock the camera on it for good. */
    beginTrackedFollow,
    /** Tracked mode: the tracker's view of the flight changed. */
    onTrackedUpdate: () => renderFlightBar()
  };
}

// ----------------------------------------------------------------------
// Top-right buttons + minimising the cards
// ----------------------------------------------------------------------

/** Add the settings (gear) and info buttons below MapLibre's zoom buttons. */
function initControls(map) {
  const control = new ButtonGroupControl([
    {
      id: "settings-button",
      title: "Settings",
      icon: ICONS.settings,
      onClick: () => setSettingsOpen(!ui.settingsOpen)
    },
    {
      id: "info-button",
      title: "Aircraft info (select a plane first)",
      icon: ICONS.info,
      disabled: true, // enabled while a plane is selected, see renderCard()
      onClick: () => setInfoOpen(!ui.infoOpen)
    }
  ]);
  map.addControl(control, "top-right");

  controlButtons = {
    settings: control.button("settings-button"),
    info: control.button("info-button")
  };

  $("panel-minimize").addEventListener("click", () => setSettingsOpen(false));
  $("info-minimize").addEventListener("click", () => setInfoOpen(false));

  setSettingsOpen(ui.settingsOpen);
}

function setSettingsOpen(open) {
  ui.settingsOpen = open;
  $("ui-panel").hidden = !open;
  controlButtons.settings.setAttribute("aria-pressed", String(open));
}

function setInfoOpen(open) {
  ui.infoOpen = open;
  renderCard();
}

// ----------------------------------------------------------------------
// Control panel
// ----------------------------------------------------------------------

function initPanel(map) {
  // Callsign / airline / type / airport filter
  $("filter-input").addEventListener("input", (event) => {
    state.filter = event.target.value.trim().toUpperCase();
  });

  // Plane size multiplier
  const slider = $("size-slider");
  const sizeLabel = $("size-value");
  slider.value = String(CONFIG.sizeScale);
  sizeLabel.textContent = `×${CONFIG.sizeScale}`;

  slider.addEventListener("input", () => {
    CONFIG.sizeScale = Number(slider.value);
    sizeLabel.textContent = `×${CONFIG.sizeScale}`;
  });

  // Place-name overlay on the satellite imagery
  const labelsToggle = $("labels-toggle");
  labelsToggle.addEventListener("change", () => applyMapType(map));

  // Base map switcher: Street | Satellite
  const buttons = document.querySelectorAll(".segmented button[data-map]");
  for (const button of buttons) {
    button.addEventListener("click", () => {
      CONFIG.mapType = button.dataset.map;
      try {
        localStorage.setItem("mapType", CONFIG.mapType);
      } catch {
        // storage unavailable: the choice just won't be remembered
      }
      applyMapType(map);
    });
  }
  applyMapType(map);
}

/**
 * Make the map and the panel match `CONFIG.mapType`: show the chosen base map
 * layer, hide the other, mark the active button, and show the "place names"
 * checkbox only for satellite (the street map already has names).
 */
function applyMapType(map) {
  const satellite = CONFIG.mapType === "satellite";
  const show = (id, visible) =>
    map.setLayoutProperty(id, "visibility", visible ? "visible" : "none");

  show("street", !satellite);
  show("satellite", satellite);
  show("labels", satellite && $("labels-toggle").checked);

  for (const button of document.querySelectorAll(".segmented button[data-map]")) {
    button.setAttribute("aria-pressed", String(button.dataset.map === CONFIG.mapType));
  }
  $("labels-control").hidden = !satellite;
}

// ----------------------------------------------------------------------
// Location: coordinates, airport code, search range
// ----------------------------------------------------------------------

/** IATA (3) or ICAO (4) airport code. */
const AIRPORT_CODE = /^[A-Z0-9]{3,4}$/;

function showLocationNote(text, isError = false) {
  const note = $("location-note");
  note.textContent = text;
  note.classList.toggle("error", isError);
}

/** Show `CONFIG.center` in the latitude / longitude boxes. */
function fillCoordInputs() {
  const [lng, lat] = CONFIG.center;
  $("lat-input").value = lat.toFixed(4);
  $("lon-input").value = lng.toFixed(4);
}

/**
 * Point the aircraft search AND the map at a new place.
 *
 * `CONFIG.center` is what every following API call is made from, so setting
 * it here is the whole "change location" feature on the data side. Aircraft
 * of the old place are dropped at once and a refresh is requested instead of
 * waiting for the next poll.
 *
 * @returns {boolean} false if refused (a plane is being followed)
 */
function moveTo(map, lat, lng) {
  if (state.followId) return false;

  CONFIG.center = [lng, lat];
  fillCoordInputs();

  // lastSeen = 0 makes the layer discard these on its next frame.
  for (const record of aircraftStore.values()) record.lastSeen = 0;

  map.flyTo({ center: [lng, lat], essential: true });
  refreshFeed();
  return true;
}

function initLocation(map) {
  fillCoordInputs();

  // ---- search range --------------------------------------------------------
  const slider = $("radius-slider");
  const label = $("radius-value");
  slider.value = String(CONFIG.radiusNm);
  label.textContent = `${CONFIG.radiusNm} nm`;

  slider.addEventListener("input", () => {
    label.textContent = `${slider.value} nm`;
  });
  // "change" fires once when the slider is released (not on every step).
  slider.addEventListener("change", () => {
    CONFIG.radiusNm = Number(slider.value);
    label.textContent = `${CONFIG.radiusNm} nm`;
    refreshFeed();
  });

  // ---- coordinates -----------------------------------------------------------
  $("coords-form").addEventListener("submit", (event) => {
    event.preventDefault();

    const lat = parseFloat($("lat-input").value);
    const lng = parseFloat($("lon-input").value);

    if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
      return showLocationNote("Latitude must be a number between -90 and 90.", true);
    }
    if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
      return showLocationNote("Longitude must be a number between -180 and 180.", true);
    }

    if (moveTo(map, lat, lng)) {
      showLocationNote(`Moved to ${lat.toFixed(4)}, ${lng.toFixed(4)}`);
    }
  });

  // ---- airport code ----------------------------------------------------------
  $("airport-form").addEventListener("submit", async (event) => {
    event.preventDefault();

    const input = $("airport-input");
    const code = input.value.trim().toUpperCase();
    if (!AIRPORT_CODE.test(code)) {
      return showLocationNote("Enter a 3-letter IATA (JED) or 4-letter ICAO (OEJN) code.", true);
    }

    const button = $("airport-go");
    button.disabled = true;
    showLocationNote(`Looking up ${code}…`);

    try {
      const airport = await lookupAirport(code);
      // A plane may have been followed while we were waiting.
      if (!moveTo(map, airport.lat, airport.lon)) return;

      const name = [airport.name, airport.iata || airport.icao].filter(Boolean).join(" · ");
      showLocationNote(name || `Moved to ${code}`);
      input.value = "";
    } catch (error) {
      showLocationNote(error.message, true);
    } finally {
      button.disabled = false;
    }
  });
}

// ----------------------------------------------------------------------
// Following + camera angles
// ----------------------------------------------------------------------

/** Build the camera-angle buttons (once, inside the Settings panel) and wire the bar. */
function initFollowControls() {
  const modes = $("camera-modes");

  for (const mode of CAMERA_MODES) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.camera = mode.key;
    button.textContent = mode.label;
    button.title = mode.title;
    button.addEventListener("click", () => {
      follow.setMode(mode.key);
      syncFollowUi();
    });
    modes.append(button);
  }

  $("camera-stop").addEventListener("click", stopFollowing);
  $("info-follow").addEventListener("click", () => {
    if (state.followId) stopFollowing();
    else if (state.selectedId) startFollowing(state.selectedId);
  });

  syncFollowUi();
}

function startFollowing(id) {
  follow.start(id);
  loadDetails(id, true);
  syncFollowUi();
}

function stopFollowing() {
  if (state.tracked) return; // a tracked flight is followed until the map is closed
  if (!state.followId) return;
  follow.stop();
  syncFollowUi();
  fillCoordInputs(); // shows where the plane left the search centre
}

/**
 * Tracked mode: select the scheduled flight's aircraft and follow it, in the
 * Chase camera, without opening any card.
 */
function beginTrackedFollow(id) {
  if (state.followId === id) {
    // Already following, but the selection can be lost: the plane's record is
    // dropped if it was not reported for a while (e.g. the tab was in the
    // background), which also deselects it. Select it again.
    if (state.selectedId !== id) {
      state.selectedId = id;
      renderCard();
    }
    return;
  }
  state.selectedId = id;
  details = null;
  loadDetails(id, true);
  follow.start(id, "chase");
  syncFollowUi();
  renderCard();
}

/** Make the buttons / inputs match `state.followId` and `state.cameraMode`. */
function syncFollowUi() {
  const following = Boolean(state.followId);

  const button = $("info-follow");
  button.textContent = following ? "Stop following" : "Follow";
  button.setAttribute("aria-pressed", String(following));

  // Camera angles live in the Settings panel and only make sense while following.
  $("camera-section").hidden = !following;
  for (const modeButton of $("camera-modes").children) {
    modeButton.setAttribute("aria-pressed", String(modeButton.dataset.camera === state.cameraMode));
  }

  // The search is made from the plane's position: the user cannot edit it.
  $("location-fieldset").disabled = following;
  $("location-lock").hidden = !following;

  renderFlightBar();
}

/**
 * The bar at the bottom while following: speed, departure, arrival and
 * estimated arrival (plus the person and phase for a tracked flight).
 */
function renderFlightBar() {
  const bar = $("flight-bar");
  const following = Boolean(state.followId);
  bar.hidden = !following && !state.tracked;
  if (bar.hidden) return;

  const view = state.tracked && state.tracked.view;
  const record = aircraftStore.get(state.followId);

  // Times: the tracker's own numbers in tracked mode (refreshed every few
  // seconds), the flight details of the followed plane otherwise.
  const times = view
    ? view.times || {}
    : details && details.id === state.followId && details.data ? details.data.times || {} : {};

  const departure = times.realDeparture || times.scheduledDeparture;
  const arrival = times.realArrival || times.scheduledArrival;
  const estimate = times.estimatedArrival || times.eta;

  $("fb-speed").textContent = record ? `${Math.round(record.ac.groundSpeedKt || 0)} kt` : "—";
  $("fb-departure").textContent = clockOrDash(departure);
  $("fb-arrival").textContent = clockOrDash(arrival);
  $("fb-eta").textContent = times.realArrival ? "Landed" : clockOrDash(estimate);

  $("fb-who").hidden = !view;
  if (view) {
    const flightNumber = (view.flight && view.flight.number) || view.flightCode;
    $("fb-name").textContent = `${view.name} · ${flightNumber}`;
    $("fb-phase").textContent = following
      ? view.phaseLabel || "Tracking"
      : "Waiting for the aircraft to go live…";
  }
  $("camera-stop").hidden = Boolean(state.tracked) || !following;
}

// ----------------------------------------------------------------------
// Selection + info card
// ----------------------------------------------------------------------

/** Details of the selected flight once loaded: {id, data} | {id, error} */
let details = null;

function initSelection(map, layer) {
  const canvas = map.getCanvas();

  // Click a plane to select it, click empty map to deselect. (While
  // following, an accidental click on empty map must not end the follow:
  // use "Stop following", the x button or Escape.)
  map.on("click", (event) => {
    const hit = pickAircraft(event.point.x, event.point.y);

    // Tracked flight: only the tracked plane can be clicked (it re-opens its card).
    if (state.tracked) {
      if (hit && hit.id === state.followId) setInfoOpen(true);
      return;
    }

    if (!hit && state.followId) return;
    select(hit ? hit.id : null);
  });

  // Pointer cursor over planes.
  map.on("mousemove", (event) => {
    const hit = pickAircraft(event.point.x, event.point.y);
    state.hoveredId = hit ? hit.id : null;
    canvas.style.cursor = hit ? "pointer" : "";
  });

  $("info-close").addEventListener("click", () => select(null));

  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !state.tracked) select(null);
  });

  // The camera and the ring follow the plane every frame; text refreshes
  // ~2x per second.
  let lastTextUpdate = 0;

  function frame(now) {
    if (state.followId && !follow.update(now)) {
      stopFollowing(); // the plane left the feed (never ends a tracked flight)
    }

    updateRing();

    if (now - lastTextUpdate > 500) {
      lastTextUpdate = now;
      renderCard();
      renderFlightBar();
      refreshDetailsWhileFollowing(now);
      $("plane-count").textContent = `Tracking: ${layer.visibleCount || 0} aircraft`;
      if (state.followId) fillCoordInputs(); // the search centre moves with the plane
    }

    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

/** Select an aircraft (or clear the selection with null). */
function select(id) {
  if (id === state.selectedId) return;

  // Following belongs to one plane: selecting another (or none) ends it.
  if (state.followId && id !== state.followId) stopFollowing();

  state.selectedId = id;
  details = null;

  if (id) {
    ui.infoOpen = true; // a new selection always shows its card
    loadDetails(id, false);
  }

  renderCard();
}

/** When the details of the followed plane were last (re)loaded, ms. */
let detailsLoadedAt = 0;

/** Load /api/flight/:id for the selected plane into `details`. */
function loadDetails(id, force) {
  detailsLoadedAt = Date.now();
  fetchDetails(id, { force })
    .then((data) => {
      if (state.selectedId === id) details = { id, data };
      renderCard();
      renderFlightBar();
    })
    .catch((error) => {
      if (state.selectedId === id && !(details && details.id === id && details.data)) {
        details = { id, error: error.message };
      }
      renderCard();
    });
}

/** Arrival estimates move: while following, reload the details every 30 s. */
function refreshDetailsWhileFollowing(now) {
  if (!state.followId || state.followId !== state.selectedId) return;
  if (Date.now() - detailsLoadedAt > 30000) loadDetails(state.followId, true);
}

/** Keep the ring on the selected plane. */
function updateRing() {
  const ring = $("selection-ring");
  const record = aircraftStore.get(state.selectedId);
  const s = record && record.screen;

  if (!s || !record.instance || !record.instance.visible) {
    ring.hidden = true;
    return;
  }

  const size = Math.max(36, s.r * 2 + 12);
  ring.hidden = false;
  ring.style.width = ring.style.height = `${size}px`;
  ring.style.transform = `translate(${s.x - size / 2}px, ${s.y - size / 2}px)`;
}

/** Fill the info card from the latest data (or hide it). */
function renderCard() {
  const card = $("info-card");
  const record = aircraftStore.get(state.selectedId);

  // The info button is only usable while a plane is selected.
  controlButtons.info.disabled = !record;
  controlButtons.info.setAttribute("aria-pressed", String(Boolean(record) && ui.infoOpen));
  controlButtons.info.title = record ? "Aircraft info" : "Aircraft info (select a plane first)";

  if (!record || !ui.infoOpen) {
    card.hidden = true;
    return;
  }

  const ac = record.ac;
  const extra = details && details.id === record.id ? details.data : null;
  const extraError = details && details.id === record.id ? details.error : null;

  card.hidden = false;

  // ---- header -------------------------------------------------------
  $("info-callsign").textContent = record.callsign;

  const airline = (extra && extra.airline && extra.airline.name) || ac.airline;
  $("info-subtitle").textContent = [ac.flightNumber, airline].filter(Boolean).join("  ·  ");

  // ---- route --------------------------------------------------------
  const origin = extra && extra.origin;
  const destination = extra && extra.destination;

  $("route-from").textContent = ac.origin || (origin && origin.iata) || "—";
  $("route-from-name").textContent = describeAirport(origin);
  $("route-to").textContent = ac.destination || (destination && destination.iata) || "—";
  $("route-to-name").textContent = describeAirport(destination);

  $("info-status").textContent = (extra && extra.status) || "";

  // ---- facts grid ---------------------------------------------------
  const typeText = extra && extra.aircraft && extra.aircraft.model
    ? `${extra.aircraft.model}${ac.type ? ` (${ac.type})` : ""}`
    : ac.type || "Unknown";

  const times = (extra && extra.times) || {};
  const departed = formatClock(times.realDeparture || times.scheduledDeparture);
  const arrival = formatClock(times.realArrival || times.estimatedArrival || times.scheduledArrival);

  const lastReport = record.history[record.history.length - 1];
  const ageSeconds = lastReport ? Math.max(0, Math.round((Date.now() - lastReport.ts) / 1000)) : null;

  const rows = [
    ["Altitude", formatAltitude(ac)],
    ["Ground speed", formatSpeed(ac)],
    ["Vertical speed", formatVertical(ac)],
    ["Heading", `${Math.round(ac.track || 0)}°  ${compass(ac.track || 0)}`],
    ["Aircraft type", typeText],
    ["Registration", ac.registration || "—"],
    ["Departed", departed || "—"],
    ["Arrives", arrival || "—"],
    ["Squawk", ac.squawk || "—"],
    ["ICAO hex", ac.hex || "—"],
    ["Position", `${ac.lat.toFixed(4)}, ${ac.lon.toFixed(4)}`],
    ["Last report", ageSeconds === null ? "—" : `${ageSeconds} s ago`],
    [
      "3D model",
      record.modelKey
        ? `${record.modelKey}${record.modelIsFallback ? " (default stand-in)" : ""}`
        : "loading…"
    ]
  ];

  renderRows($("info-grid"), rows);

  $("info-note").textContent = extraError
    ? `Extra details unavailable: ${extraError}`
    : extra || !state.selectedId
      ? ""
      : "Loading airline / airport details…";

  // ---- photo ----------------------------------------------------------
  renderPhoto(extra && extra.photo);
}

/** Re-use the <div class="cell"> elements, only touching text that changed. */
function renderRows(container, rows) {
  while (container.children.length < rows.length) {
    const cell = document.createElement("div");
    cell.className = "cell";
    cell.append(document.createElement("dt"), document.createElement("dd"));
    container.append(cell);
  }

  rows.forEach(([label, value], i) => {
    const [dt, dd] = container.children[i].children;
    if (dt.textContent !== label) dt.textContent = label;
    if (dd.textContent !== value) dd.textContent = value;
  });
}

/** Show the (optional) aircraft photo with its credit; hide on any problem. */
function renderPhoto(photo) {
  const link = $("photo-link");
  const img = $("photo");
  const credit = $("photo-credit");

  const safe = (url) => typeof url === "string" && url.startsWith("https://");

  if (!photo || !safe(photo.src) || img.dataset.failed === photo.src) {
    link.hidden = true;
    credit.hidden = true;
    return;
  }

  if (img.getAttribute("src") !== photo.src) {
    img.onerror = () => {
      img.dataset.failed = photo.src;
      link.hidden = true;
      credit.hidden = true;
    };
    img.src = photo.src;
  }

  link.href = safe(photo.link) ? photo.link : photo.src;
  link.hidden = false;

  credit.textContent = `Photo: ${photo.credit || "unknown"}${photo.source ? ` / ${photo.source}` : ""}`;
  credit.hidden = false;
}
