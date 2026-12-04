/**
 * feed.js - talks to the server: live aircraft and per-flight details.
 *
 *   startFeed()      polls /api/aircraft every `CONFIG.pollIntervalMs`
 *   refreshFeed()    polls again soon (location / range changed)
 *   fetchDetails()   loads /api/flight/:id when you click a plane
 *   lookupAirport()  airport code -> coordinates (/api/airport/:code)
 *
 * The server (not the browser) talks to FlightRadar24, caches the answers
 * and enforces the rate limit; this file only has to be polite: one request
 * at a time, and a longer pause after errors or HTTP 429.
 */

import { CONFIG } from "./config.js";
import { aircraftStore, state } from "./state.js";

/** Keep this many past reports per aircraft (older ones are never needed). */
const MAX_HISTORY = 12;

/** Pause after a failed poll (or 429), in addition to the normal interval. */
const ERROR_BACKOFF_MS = 10000;

/**
 * Read settings the server owns (currently only the poll interval).
 * Failure is harmless: the defaults from config.js stay in place.
 */
export async function loadServerConfig() {
  try {
    const response = await fetch("/api/config");
    if (!response.ok) return;
    const server = await response.json();
    if (Number.isFinite(server.pollIntervalMs) && server.pollIntervalMs > 0) {
      CONFIG.pollIntervalMs = server.pollIntervalMs;
    }
  } catch (error) {
    console.warn("Could not read /api/config, using defaults:", error);
  }
}

/**
 * Merge one /api/aircraft response into `aircraftStore`.
 *
 * Each aircraft keeps a short history of position reports. Reports are
 * timestamped with the moment they were *valid* (FlightRadar24's own report
 * time), not the moment they arrived, so movement is smooth even though the
 * data comes in batches. Only the report's age is used (server fetch time
 * minus report time), so differences between the server's and the browser's
 * clock do not matter.
 *
 * @param {object} payload  parsed JSON from /api/aircraft
 */
export function applyAircraftUpdate(payload) {
  const received = Date.now();
  const fetchedAtMs = payload.fetchedAt * 1000;

  for (const ac of payload.aircraft) {
    if (!ac.id) continue;

    const reportAgeMs = Math.max(0, fetchedAtMs - ac.time * 1000);

    /** @type {import("./state.js").Snapshot} */
    const snapshot = {
      ts: received - reportAgeMs,
      lat: ac.lat,
      lng: ac.lon,
      alt: ac.altFt || 0,
      track: ac.track || 0,
      gs: ac.groundSpeedKt || 0,
      vs: ac.verticalSpeedFpm || 0
    };

    const callsign = (ac.callsign || ac.registration || ac.id).toUpperCase();

    const searchText = [
      callsign,
      ac.flightNumber,
      ac.registration,
      ac.airline,
      ac.type,
      ac.origin,
      ac.destination
    ].filter(Boolean).join(" ").toUpperCase();

    let record = aircraftStore.get(ac.id);

    if (!record) {
      record = {
        id: ac.id,
        ac,
        callsign,
        searchText,
        history: [],
        lastSeen: received,
        modelKey: null,
        modelIsFallback: false,
        instance: null,
        lengthM: 0,
        screen: null,
        lngLat: null
      };
      aircraftStore.set(ac.id, record);
    }

    record.ac = ac;
    record.callsign = callsign;
    record.searchText = searchText;
    record.lastSeen = received;

    // Only store genuinely new reports (the server often repeats the last one).
    const last = record.history[record.history.length - 1];
    const isNew = !last || snapshot.ts > last.ts + 100;
    const changed =
      !last ||
      last.lat !== snapshot.lat ||
      last.lng !== snapshot.lng ||
      last.alt !== snapshot.alt ||
      last.track !== snapshot.track;

    if (isNew && changed) {
      record.history.push(snapshot);
      if (record.history.length > MAX_HISTORY) record.history.shift();
    }
  }
}

/** While following a plane the search circle never gets smaller than this,
 *  so a fast plane cannot fly out of it between two polls. */
export const MIN_FOLLOW_RADIUS_NM = 15;

/**
 * Where (and how far) to look for aircraft right now.
 *
 *  - normally: around `CONFIG.center` with `CONFIG.radiusNm`;
 *  - while a plane is being followed: around that plane's LAST KNOWN
 *    position, so the search area travels with it. `CONFIG.center` is moved
 *    along as well, which means the settings panel always shows where the
 *    API call is really made from, and that unfollowing leaves the search
 *    where the plane was (where the map is looking).
 *
 * @returns {{lat: number, lng: number, radiusNm: number, following: boolean}}
 */
export function currentSearchArea() {
  const record = state.followId ? aircraftStore.get(state.followId) : null;
  const last = record && record.history[record.history.length - 1];

  if (last) {
    CONFIG.center = [last.lng, last.lat];
    return {
      lat: last.lat,
      lng: last.lng,
      radiusNm: Math.max(CONFIG.radiusNm, MIN_FOLLOW_RADIUS_NM),
      following: true
    };
  }

  const [lng, lat] = CONFIG.center;
  return { lat, lng, radiusNm: CONFIG.radiusNm, following: false };
}

/** Shortest wait before an on-demand refresh (see `refreshFeed`). */
const REFRESH_DEBOUNCE_MS = 400;

// Polling state. Module level so `refreshFeed` can reach the running loop.
let pollTimer = null;
let polling = false;
/** Bumped by refreshFeed(); an answer from an older generation is dropped. */
let generation = 0;
let pollFn = null;

/**
 * Ask for fresh data soon (after the user changed location / range) instead
 * of waiting out the rest of the poll interval. Answers to requests that were
 * already on their way (they used the old location) are thrown away.
 */
export function refreshFeed() {
  generation++;
  if (!pollFn || polling) return; // the running poll schedules the next one itself
  clearTimeout(pollTimer);
  pollTimer = setTimeout(pollFn, REFRESH_DEBOUNCE_MS);
}

/**
 * Start polling; it keeps going forever (one request at a time).
 *
 * @param {(info: {ok: boolean, stale?: boolean, message?: string}) => void} onStatus
 *        called after every attempt so the UI can show the connection state
 */
export function startFeed(onStatus) {
  async function poll() {
    polling = true;
    pollTimer = null;
    let delay = CONFIG.pollIntervalMs;

    const myGeneration = generation;
    const { lat, lng, radiusNm } = currentSearchArea();

    try {
      const response = await fetch(`/api/aircraft?lat=${lat}&lon=${lng}&dist=${radiusNm}`);

      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        const error = new Error(body.details || body.error || `HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }

      const payload = await response.json();
      if (myGeneration === generation) {
        applyAircraftUpdate(payload);
        onStatus({ ok: true, stale: payload.stale });
      }
    } catch (error) {
      console.error("Flight feed error:", error);
      if (myGeneration === generation) {
        delay += ERROR_BACKOFF_MS;
        onStatus({
          ok: false,
          message: error.status === 429 ? "Rate limited, backing off" : "Retrying feed..."
        });
      }
    } finally {
      polling = false;
      // The location changed while we were waiting: ask again right away.
      if (myGeneration !== generation) delay = REFRESH_DEBOUNCE_MS;
      pollTimer = setTimeout(poll, delay);
    }
  }

  pollFn = poll;
  poll();
}

/** flight id -> { promise, at } so repeated clicks do not refetch */
const detailsCache = new Map();
const DETAILS_CACHE_MS = 5 * 60 * 1000;

/**
 * Details for one flight (airline name, airports, aircraft model name,
 * schedule, photo...). Cached for a few minutes in the browser.
 *
 * @param {string} flightId
 * @param {{force?: boolean}} [options]  force = skip the browser cache (used
 *        while following, so arrival estimates stay current)
 * @returns {Promise<object>} rejects if the server/FlightRadar24 fails
 */
export function fetchDetails(flightId, { force = false } = {}) {
  const cached = detailsCache.get(flightId);
  if (!force && cached && Date.now() - cached.at < DETAILS_CACHE_MS) return cached.promise;

  const promise = fetch(`/api/flight/${encodeURIComponent(flightId)}`).then(
    async (response) => {
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.details || body.error || `HTTP ${response.status}`);
      }
      return response.json();
    }
  );

  detailsCache.set(flightId, { promise, at: Date.now() });

  // Do not cache failures.
  promise.catch(() => detailsCache.delete(flightId));

  return promise;
}

/**
 * Coordinates of an airport from its IATA / ICAO code ("JED", "OEJN").
 *
 * @param {string} code
 * @returns {Promise<{iata: string|null, icao: string|null, name: string|null,
 *                    city: string|null, country: string|null,
 *                    lat: number, lon: number}>}
 */
export async function lookupAirport(code) {
  const response = await fetch(`/api/airport/${encodeURIComponent(code)}`);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.details || body.error || `HTTP ${response.status}`);
  }
  return response.json();
}
