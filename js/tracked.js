/**
 * tracked.js - the map opened from a scheduled flight (map.html?track=ID).
 *
 * In this mode the map is a viewer for ONE flight:
 *
 *   - it starts centred on the aircraft (or on the departure airport while
 *     the aircraft is not live yet) and follows it as soon as it is on the
 *     map, in the Chase camera. There is no "stop following".
 *   - the location / range / filter settings are hidden: the aircraft search
 *     is made from the plane's last known position (feed.js) with a small
 *     radius, exactly like normal following.
 *   - the Settings and info cards start closed.
 *
 * Where the plane's position comes from
 * -------------------------------------
 * Normally from the regular aircraft feed around it. But a plane that has
 * landed and parked often disappears from that feed (its transponder is
 * switched off), and the server-side tracker also knows its last position.
 * So every few seconds the tracker's view of the flight is fetched, and if
 * the feed has not mentioned the plane for a while, the tracker's position is
 * "pinned" into the aircraft store as a stand-in report. Result: the plane
 * stays drawn, and the camera stays on it, at the gate after landing.
 */

import { CONFIG } from "./config.js";
import { aircraftStore, state } from "./state.js";
import { applyAircraftUpdate, refreshFeed } from "./feed.js";

/** How often the tracker's view of the flight is fetched. */
export const TRACK_POLL_MS = 6000;

/** The tracker's position is used when the feed was silent for this long.
 *  (Records are dropped after `CONFIG.staleTimeoutMs` = 30 s of silence, and
 *  this check runs every 6 s, so the plane is never removed.) */
export const PIN_AFTER_MS = 15000;

/** Search radius while tracking (the server makes the call around the plane). */
export const TRACKED_RADIUS_NM = 25;

/** Phases in which the aircraft is on the ground (its altitude is shown as 0). */
const GROUND_PHASES = new Set(["scheduled", "at_gate", "taxi_out", "taxi_in", "arrived"]);

/**
 * Load the tracker's view of a scheduled flight.
 * @param {string} scheduleId
 * @returns {Promise<object>} the item of GET /api/schedule/:id
 */
export async function fetchTrackedView(scheduleId) {
  const response = await fetch(`/api/schedule/${encodeURIComponent(scheduleId)}`, { cache: "no-store" });
  if (response.status === 404) throw new Error("This tracked flight no longer exists. It may have been removed.");
  if (!response.ok) throw new Error(`The server answered HTTP ${response.status}.`);
  return response.json();
}

/**
 * Where the map should look first: the aircraft if the tracker knows where
 * it is, else the departure airport.
 * @returns {[number, number]|null} [lng, lat]
 */
export function trackedCenter(view) {
  if (view.live && Number.isFinite(view.live.lat) && Number.isFinite(view.live.lon)) {
    return [view.live.lon, view.live.lat];
  }
  const origin = (view.flight && view.flight.origin) || view.airportInfo;
  if (origin && Number.isFinite(origin.lat) && Number.isFinite(origin.lon)) return [origin.lon, origin.lat];
  return null;
}

/**
 * The tracker's knowledge of the aircraft written like one entry of
 * /api/aircraft, so it can go through applyAircraftUpdate.
 * @returns {object|null} null when there is no id or no position yet
 */
export function pinnedAircraft(view) {
  const id = view.flight && view.flight.id;
  const live = view.live;
  if (!id || !live || !Number.isFinite(live.lat) || !Number.isFinite(live.lon)) return null;

  const aircraft = view.flight.aircraft || {};
  const onGround = GROUND_PHASES.has(view.phase);

  return {
    id,
    hex: null,
    callsign: view.flight.callsign || view.flight.number || view.flightCode,
    flightNumber: view.flight.number || view.flightCode,
    registration: aircraft.registration || null,
    type: aircraft.code || null,
    airline: null,
    origin: (view.flight.origin && view.flight.origin.iata) || null,
    destination: (view.flight.destination && view.flight.destination.iata) || null,
    lat: live.lat,
    lon: live.lon,
    track: live.heading || 0,
    altFt: onGround ? 0 : live.altFt || 0,
    groundSpeedKt: live.speedKt || 0,
    verticalSpeedFpm: live.verticalSpeedFpm || 0,
    onGround,
    squawk: null,
    time: Math.round((live.reportedAt || Date.now()) / 1000)
  };
}

/**
 * Should the tracker's position be pinned into the store right now?
 * @param {object|undefined} record  the aircraft's store record, if any
 * @param {number} nowMs
 */
export function needsPin(record, nowMs) {
  return !record || nowMs - record.lastSeen > PIN_AFTER_MS;
}

/**
 * Does the tracked plane need to be (re)followed / (re)selected?
 * True once it is on the map and it is not both followed and selected: the
 * selection is lost whenever the plane's record is dropped as stale.
 *
 * @param {{followId: string|null, selectedId: string|null}} s
 * @param {string|null|undefined} id   the tracked aircraft's id
 * @param {boolean} onMap              is it in the aircraft store
 */
export function needsFollow(s, id, onMap) {
  if (!id || !onMap) return false;
  return s.followId !== id || s.selectedId !== id;
}

/**
 * Switch the page into tracked mode before the map is built: remember the
 * flight, hide the settings that do not apply, and aim the first search.
 *
 * @param {object} view  from fetchTrackedView
 */
export function enterTrackedMode(view) {
  state.tracked = { scheduleId: view.id, view };
  document.body.classList.add("tracked");

  CONFIG.radiusNm = TRACKED_RADIUS_NM;
  const center = trackedCenter(view);
  if (center) CONFIG.center = center;
}

/**
 * Keep the tracked flight up to date and start following when it appears.
 *
 * @param {object} options
 * @param {{beginTrackedFollow: (id: string) => void, onTrackedUpdate: (view: object) => void}} options.ui
 * @returns {{stop: () => void}}
 */
export function runTrackedMode({ ui }) {
  const scheduleId = state.tracked.scheduleId;
  let lastCenterKey = "";

  const flightId = () => state.tracked.view.flight && state.tracked.view.flight.id;

  /** Follow (and select) the plane as soon as it is on the map (checked every second). */
  function maybeFollow() {
    const id = flightId();
    if (needsFollow(state, id, id ? aircraftStore.has(id) : false)) ui.beginTrackedFollow(id);
  }

  async function poll() {
    try {
      const view = await fetchTrackedView(scheduleId);
      state.tracked.view = view;

      // Until the plane is followed, aim the aircraft search at its last known position.
      if (!state.followId) {
        const center = trackedCenter(view);
        const key = center ? center.map((n) => n.toFixed(2)).join(",") : "";
        if (center && key !== lastCenterKey) {
          lastCenterKey = key;
          CONFIG.center = center;
          refreshFeed();
        }
      }

      const pinned = pinnedAircraft(view);
      if (pinned && needsPin(aircraftStore.get(pinned.id), Date.now())) {
        applyAircraftUpdate({ fetchedAt: Date.now() / 1000, aircraft: [pinned] });
      }

      ui.onTrackedUpdate(view);
      maybeFollow();
    } catch (error) {
      console.warn("Could not refresh the tracked flight:", error);
      ui.onTrackedUpdate(state.tracked.view, error);
    }
  }

  poll();
  const pollTimer = setInterval(poll, TRACK_POLL_MS);
  const followTimer = setInterval(maybeFollow, 1000);
  return { stop: () => { clearInterval(pollTimer); clearInterval(followTimer); } };
}
