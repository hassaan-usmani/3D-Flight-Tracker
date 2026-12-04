/**
 * flight-logic.js - the pure decision logic of the flight tracker.
 *
 * Nothing in here talks to the network, the disk or the clock (the current
 * time is always passed in), so every function can be unit-tested on its own
 * (test/flight-logic.test.js). lib/tracker.js is the part that wires these
 * functions to FlightRadar24, the schedule file and a timer.
 *
 *   normalizeFlightCode   "dl 2981" -> "DL2981"
 *   normalizeAirportCode  "atl"    -> "ATL"
 *   validateScheduleInput check what the "add a flight" form sent
 *   matchDeparture        find the booked flight on an airport's departure board
 *   derivePhase           what is the aircraft doing right now?
 *   acceptPhase           stop the phase from flickering / going backwards
 *   computeMetrics        distance, progress and arrival estimate
 *   clockText / zonedToEpochMs   time helpers in an airport's local time
 */

"use strict";

// ----------------------------------------------------------------------
// Constants
// ----------------------------------------------------------------------

/** Phases in the order a flight normally goes through them. */
const PHASES = [
  "scheduled",  // listed, aircraft not live yet
  "at_gate",    // aircraft is live and parked, has not moved
  "taxi_out",   // moving on the ground before take-off
  "takeoff",    // fast on the ground, before lift-off
  "climbing",   // airborne, gaining height
  "en_route",   // airborne, level ("On route")
  "descending", // airborne, losing height
  "landed",     // touched down, still rolling
  "taxi_in",    // slow on the ground after landing
  "arrived",    // parked after landing: the flight is over
  "canceled"    // flight was canceled (terminal)
];

/** Human readable name of each phase. */
const PHASE_LABELS = {
  scheduled: "Scheduled",
  at_gate: "At the gate",
  taxi_out: "Taxiing to the runway",
  takeoff: "Taking off",
  climbing: "Climbing",
  en_route: "On route",
  descending: "Descending",
  landed: "Landed",
  taxi_in: "Taxiing to the gate",
  arrived: "Arrived",
  canceled: "Canceled"
};

/** Phases where the flight is over and nothing more will happen. */
const FINAL_PHASES = new Set(["arrived", "canceled"]);

/** Ordering used so that the phase never goes backwards (see acceptPhase). */
const RANK = {
  scheduled: 0, at_gate: 1, taxi_out: 2, takeoff: 3,
  climbing: 4, en_route: 4, descending: 4,
  landed: 5, taxi_in: 6, arrived: 7, canceled: 99
};

/** Above this altitude AND speed the aircraft counts as airborne. */
const AIRBORNE_MIN_ALT_FT = 100;
const AIRBORNE_MIN_SPEED_KT = 60;
/** On the ground and at least this fast = take-off / landing roll. */
const ROLLING_MIN_SPEED_KT = 40;
/** Slower than this = standing still. */
const MOVING_MIN_SPEED_KT = 3;
/** Standing still this long after landing = parked. A shorter stop is only a
 *  hold on the taxiway. */
const PARKED_AFTER_SEC = 90;
/** On the ground this far below the trail's highest point = it has flown (ft). */
const CAME_DOWN_FT = 1500;
/** Polls in a row that must agree before climbing / on route / descending changes. */
const CHANGE_READINGS = 2;
/** ... and before "descending" turns back into "on route" (about 3 minutes). */
const LEAVE_DESCENT_READINGS = 9;
/** Climb / descent rate that counts as climbing / descending (ft per minute). */
const VERTICAL_THRESHOLD_FPM = 500;

const NM_PER_KM = 0.539957;

// ----------------------------------------------------------------------
// Input handling
// ----------------------------------------------------------------------

/**
 * An IATA flight number ("SV705", "6E68", "BA117A"): a two character airline
 * designator with at least one letter, 1-4 digits, optional trailing letter;
 * or an ICAO style callsign ("SVA705"): three letters, 1-4 digits.
 */
const FLIGHT_CODE = /^(?:(?:[A-Z]{2}|[A-Z]\d|\d[A-Z])|[A-Z]{3})\d{1,4}[A-Z]?$/;

/**
 * "sv 705" / "SV-705" -> "SV705". Returns "" if it does not look like a
 * flight number (see FLIGHT_CODE). Booking references (PNR) do not match.
 */
function normalizeFlightCode(raw) {
  const code = String(raw ?? "").toUpperCase().replace(/[\s-]/g, "");
  return FLIGHT_CODE.test(code) ? code : "";
}

/** "atl" -> "ATL". Returns "" unless it is a 3- or 4-character code. */
function normalizeAirportCode(raw) {
  const code = String(raw ?? "").trim().toUpperCase();
  return /^[A-Z0-9]{3,4}$/.test(code) ? code : "";
}

/** How far in the past / future a departure may be when it is added. */
const MAX_PAST_MS = 12 * 60 * 60 * 1000;      // a flight that is already under way
const MAX_FUTURE_MS = 366 * 24 * 60 * 60 * 1000;

/**
 * Check the body of POST /api/schedule.
 *
 * @param {any} body
 * @param {number} nowMs
 * @returns {{ok: true, value: {name: string, flightCode: string, airport: string, departureAt: number}}
 *          | {ok: false, error: string}}
 */
function validateScheduleInput(body, nowMs) {
  if (!body || typeof body !== "object") return { ok: false, error: "Send a JSON object." };

  const name = typeof body.name === "string" ? body.name.trim().replace(/\s+/g, " ") : "";
  if (!name) return { ok: false, error: "Enter the passenger's name." };
  if (name.length > 60) return { ok: false, error: "The name is too long (60 characters at most)." };

  const flightCode = normalizeFlightCode(body.flightCode);
  if (!flightCode) {
    return { ok: false, error: "Enter a flight code such as SV705. (Booking references / PNRs cannot be used.)" };
  }

  const airport = normalizeAirportCode(body.airport);
  if (!airport) return { ok: false, error: "Enter the departure airport code, e.g. ATL or OEJN." };

  const departureAt = Number(body.departureAt);
  if (!Number.isFinite(departureAt)) return { ok: false, error: "Enter the departure date and time." };
  if (departureAt < nowMs - MAX_PAST_MS) {
    return { ok: false, error: "That departure time is more than 12 hours in the past." };
  }
  if (departureAt > nowMs + MAX_FUTURE_MS) {
    return { ok: false, error: "That departure time is more than a year away." };
  }

  return { ok: true, value: { name, flightCode, airport, departureAt: Math.round(departureAt) } };
}

// ----------------------------------------------------------------------
// Finding the flight on the departure board
// ----------------------------------------------------------------------

/** Rows further than this from the booked time are a different day's flight. */
const MATCH_TOLERANCE_SEC = 8 * 60 * 60;

const rowTime = (row) => row.scheduledDeparture ?? row.estimatedDeparture ?? null;

/**
 * Pick the row of a departure board that is the booked flight.
 *
 * A flight number is flown every day, so among the rows with the right
 * number (as its own number, as a codeshare number, or as the callsign) the
 * one scheduled closest to the booked time wins, as long as it is within
 * MATCH_TOLERANCE_SEC of it.
 *
 * @param {object[]} rows           `flights` of a /--departures answer
 * @param {string} flightCode       normalised, e.g. "SV705"
 * @param {number} targetSec        booked departure, unix seconds
 * @returns {object|null}
 */
function matchDeparture(rows, flightCode, targetSec) {
  let best = null;
  let bestGap = Infinity;

  for (const row of rows || []) {
    const names = [row.flightNumber, row.callsign, ...(row.codeshare || [])]
      .filter(Boolean)
      .map((n) => String(n).toUpperCase().replace(/[\s-]/g, ""));
    if (!names.includes(flightCode)) continue;

    const time = rowTime(row);
    const gap = time === null ? MATCH_TOLERANCE_SEC : Math.abs(time - targetSec);
    if (gap > MATCH_TOLERANCE_SEC) continue;

    if (gap < bestGap || (gap === bestGap && row.id && !(best && best.id))) {
      best = row;
      bestGap = gap;
    }
  }
  return best;
}

/** Does a /--find-live hit leave the airport we were told about? */
function liveHitDepartsFrom(hit, airport) {
  const from = String(hit.from || "").toUpperCase();
  if (!from) return true; // FR24 does not always know; do not reject
  return [airport.iata, airport.icao, airport.code]
    .filter(Boolean)
    .some((c) => String(c).toUpperCase() === from);
}

// ----------------------------------------------------------------------
// What is the aircraft doing?
// ----------------------------------------------------------------------

/** An aircraft this close to an airport is "at" it: its elevation is the ground (nm). */
const AT_AIRPORT_NM = 6;

/**
 * Ground level (feet above sea level) at an aircraft's position: the
 * elevation of the departure or arrival airport if the aircraft is within a few
 * miles of it, otherwise 0 (far from an airport "on the ground" never matters).
 *
 * @param {{lat:number, lon:number}|null} pos
 * @param {Array<{lat?:number, lon?:number, elevationFt?:number}|null>} airports
 */
function groundLevelFt(pos, airports) {
  if (!pos || !Number.isFinite(pos.lat) || !Number.isFinite(pos.lon)) return 0;
  let best = null;
  for (const airport of airports || []) {
    if (!airport || !Number.isFinite(airport.lat) || !Number.isFinite(airport.lon)) continue;
    if (!Number.isFinite(airport.elevationFt)) continue;
    const dist = haversineNm(pos.lat, pos.lon, airport.lat, airport.lon);
    if (dist <= AT_AIRPORT_NM && (!best || dist < best.dist)) best = { dist, ft: airport.elevationFt };
  }
  return best ? best.ft : 0;
}

/**
 * Work out the phase of a flight from one /--details answer.
 *
 * @param {object} d        { position, trail, status, statusType, live, times }
 *                          (the shape flight_bridge.py --details prints)
 * @param {number} nowSec   current time, unix seconds
 * @returns {string} one of PHASES
 */
function derivePhase(d, nowSec) {
  const text = String(d.status || "");
  const statusType = String(d.statusType || "").toLowerCase();
  const times = d.times || {};

  if (statusType === "canceled" || /cancel/i.test(text)) return "canceled";

  const pos = d.position || null;
  const trail = d.trail || {};
  const speed = pos ? pos.speedKt || 0 : 0;
  const alt = pos ? pos.altFt || 0 : 0;
  // Altitudes are above sea level: next to a high airport "on the ground" is
  // not 0 ft. groundLevelFt() is that airport's elevation (0 elsewhere).
  const groundFt = Number.isFinite(d.groundFt) ? d.groundFt : 0;

  const airborne = Boolean(pos) && alt - groundFt > AIRBORNE_MIN_ALT_FT && speed >= AIRBORNE_MIN_SPEED_KT;

  // FlightRadar24 can take minutes to say "Landed" (its details sometimes
  // freeze at touchdown), so a plane that is on the ground far below the
  // highest point of its trail has landed whatever the status says. A take-off
  // roll never qualifies: there the trail has not climbed yet.
  const cameDown = Boolean(pos) && !airborne && (trail.maxAltFt || 0) - alt > CAME_DOWN_FT;
  // (alt - groundFt is not used here: the trail's peak and alt are both MSL.)
  const landed =
    Boolean(times.realArrival) || statusType === "landed" || /^landed/i.test(text) || cameDown;
  const rolling = Boolean(pos) && !airborne && speed >= ROLLING_MIN_SPEED_KT;

  // How long it has stood still: what the trail says + how stale the report is.
  const stoppedFor = pos && speed < MOVING_MIN_SPEED_KT
    ? (trail.stoppedForSec || 0) + Math.max(0, nowSec - (pos.ts || nowSec))
    : 0;

  if (landed) {
    if (!pos || rolling) return "landed";
    if (speed >= MOVING_MIN_SPEED_KT) return "taxi_in";
    return stoppedFor >= PARKED_AFTER_SEC ? "arrived" : "taxi_in";
  }

  if (airborne) {
    const vs = trail.verticalSpeedFpm;
    if (typeof vs === "number") {
      if (vs >= VERTICAL_THRESHOLD_FPM) return "climbing";
      if (vs <= -VERTICAL_THRESHOLD_FPM) return "descending";
      return "en_route";
    }
    // Not enough trail to measure: low and still at its highest = climbing.
    return alt < 10000 && (trail.maxAltFt || 0) <= alt + 100 ? "climbing" : "en_route";
  }

  if (!pos) return times.realDeparture ? "en_route" : d.live ? "at_gate" : "scheduled";
  if (rolling) return "takeoff";

  const hasMoved = speed >= MOVING_MIN_SPEED_KT || (trail.maxSpeedKt || 0) >= MOVING_MIN_SPEED_KT;
  if (hasMoved) return "taxi_out";
  return d.live ? "at_gate" : "scheduled";
}

/**
 * Smooth the raw phase: the phase never goes backwards, and changes inside
 * the airborne group (climbing / on route / descending) must be seen on two
 * polls in a row before they count (a single odd reading must not make the
 * log flip-flop).
 *
 * @param {string|null} current  accepted phase so far (null at the start)
 * @param {string} candidate     derivePhase() of the newest reading
 * @param {{phase: string, count: number}|null} pending  state from the last call
 * @returns {{phase: string, pending: {phase: string, count: number}|null}}
 */
function acceptPhase(current, candidate, pending) {
  if (!current) return { phase: candidate, pending: null };
  if (candidate === current) return { phase: current, pending: null };
  if (FINAL_PHASES.has(current)) return { phase: current, pending: null };

  // Never go back (e.g. a stale report after landing must not say "en route").
  if (RANK[candidate] < RANK[current]) return { phase: current, pending: null };

  const bothAirborne = RANK[current] === 4 && RANK[candidate] === 4;
  if (bothAirborne) {
    // A descent is ragged: step-downs and short level-offs on the way in read
    // as "level" for a minute or two. So it is easy to enter and hard to leave.
    const needed = current === "descending" ? LEAVE_DESCENT_READINGS : CHANGE_READINGS;
    const count = pending && pending.phase === candidate ? pending.count + 1 : 1;
    if (count < needed) return { phase: current, pending: { phase: candidate, count } };
  }
  return { phase: candidate, pending: null };
}

// ----------------------------------------------------------------------
// Distance, progress, arrival estimate
// ----------------------------------------------------------------------

const toRad = (deg) => (deg * Math.PI) / 180;

/** Great-circle distance in nautical miles. */
function haversineNm(lat1, lon1, lat2, lon2) {
  const R = 3440.065;
  const dPhi = toRad(lat2 - lat1);
  const dLambda = toRad(lon2 - lon1);
  const a =
    Math.sin(dPhi / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLambda / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

const isNum = (v) => typeof v === "number" && Number.isFinite(v);

/**
 * Numbers the dashboard shows for a flight.
 *
 * @param {object} flight  { origin, destination } with lat / lon
 * @param {object} d       /--details answer (position, trail, times)
 * @param {string} phase
 * @param {number} nowMs
 * @returns {{
 *   distanceTotalNm: number|null, distanceRemainingNm: number|null,
 *   distanceFlownNm: number|null, progress: number|null,
 *   etaMs: number|null, etaSource: "actual"|"flightradar24"|"computed"|"scheduled"|null,
 *   scheduledArrivalMs: number|null, delayMinutes: number|null
 * }}
 */
function computeMetrics(flight, d, phase, nowMs) {
  const origin = flight && flight.origin;
  const dest = flight && flight.destination;
  const pos = d.position;
  const times = d.times || {};

  const total = origin && dest && isNum(origin.lat) && isNum(dest.lat)
    ? haversineNm(origin.lat, origin.lon, dest.lat, dest.lon)
    : null;

  let remaining = pos && dest && isNum(dest.lat) && isNum(pos.lat)
    ? haversineNm(pos.lat, pos.lon, dest.lat, dest.lon)
    : null;
  if (phase === "arrived") remaining = 0;

  const flown = d.trail && isNum(d.trail.distanceFlownNm) ? d.trail.distanceFlownNm : null;

  let progress = null;
  if (phase === "arrived") progress = 1;
  else if (total && remaining !== null) progress = Math.min(1, Math.max(0, 1 - remaining / total));

  const sec = (s) => (isNum(s) && s > 0 ? s * 1000 : null);
  const scheduledArrivalMs = sec(times.scheduledArrival);

  let etaMs = null;
  let etaSource = null;
  if (sec(times.realArrival)) {
    etaMs = sec(times.realArrival);
    etaSource = "actual";
  } else if (sec(times.estimatedArrival) || sec(times.eta)) {
    etaMs = sec(times.estimatedArrival) || sec(times.eta);
    etaSource = "flightradar24";
  } else if (remaining !== null && pos && (pos.speedKt || 0) >= 100) {
    etaMs = nowMs + (remaining / pos.speedKt) * 3600 * 1000;
    etaSource = "computed";
  } else if (scheduledArrivalMs) {
    etaMs = scheduledArrivalMs;
    etaSource = "scheduled";
  }

  const delayMinutes = etaMs !== null && scheduledArrivalMs !== null
    ? Math.round((etaMs - scheduledArrivalMs) / 60000)
    : null;

  return {
    distanceTotalNm: total === null ? null : Math.round(total * 10) / 10,
    distanceRemainingNm: remaining === null ? null : Math.round(remaining * 10) / 10,
    distanceFlownNm: flown,
    progress,
    etaMs,
    etaSource,
    scheduledArrivalMs,
    delayMinutes
  };
}

// ----------------------------------------------------------------------
// Time zones
// ----------------------------------------------------------------------

/**
 * Wall-clock time as a string in a fixed UTC offset: "21:45".
 * @param {number} ms           unix milliseconds
 * @param {number|null} offsetSec  zone offset from UTC in seconds (null = UTC)
 */
function clockText(ms, offsetSec) {
  const d = new Date(ms + (offsetSec || 0) * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/**
 * Turn a date + time typed in some time zone into unix milliseconds.
 * @param {string} date "2026-12-05"
 * @param {string} time "14:30"
 * @param {number} offsetSec zone offset from UTC in seconds (+10800 for UTC+3)
 * @returns {number|null} null if date / time are not valid
 */
function zonedToEpochMs(date, time, offsetSec) {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || "");
  const t = /^(\d{2}):(\d{2})$/.exec(time || "");
  if (!d || !t) return null;

  const [y, mo, day] = [Number(d[1]), Number(d[2]), Number(d[3])];
  const [h, mi] = [Number(t[1]), Number(t[2])];
  if (mo < 1 || mo > 12 || day < 1 || day > 31 || h > 23 || mi > 59) return null;

  const utc = Date.UTC(y, mo - 1, day, h, mi);
  const check = new Date(utc);
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== day) return null; // 31 Feb etc.

  return utc - (offsetSec || 0) * 1000;
}

module.exports = {
  PHASES,
  PHASE_LABELS,
  FINAL_PHASES,
  RANK,
  PARKED_AFTER_SEC,
  MATCH_TOLERANCE_SEC,
  NM_PER_KM,
  FLIGHT_CODE,
  normalizeFlightCode,
  normalizeAirportCode,
  validateScheduleInput,
  matchDeparture,
  liveHitDepartsFrom,
  derivePhase,
  acceptPhase,
  haversineNm,
  groundLevelFt,
  computeMetrics,
  clockText,
  zonedToEpochMs
};
