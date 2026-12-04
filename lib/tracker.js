/**
 * tracker.js - watches the scheduled flights and keeps their status current.
 *
 * Life of one scheduled flight (`entry.state`):
 *
 *   scheduled  waiting; nothing is requested yet
 *      |  `leadMs` (30 min) before the booked departure
 *   watching   every `watchEveryMs` the airport's departure board is fetched
 *      |       and searched for the flight number (matchDeparture). Once the
 *      |       flight is on the board it is shown with its schedule; once it
 *      |       has a FlightRadar24 id (the aircraft is live) tracking begins.
 *   tracking   every `liveEveryMs` the flight's live details are fetched; the
 *      |       phase (taxiing, on route, landed...) and the numbers (distance,
 *      |       ETA...) are updated and every change of phase is written to the
 *      |       flight's log.
 *   completed  the aircraft is parked at the arrival airport
 *   canceled   FlightRadar24 reports the flight as canceled
 *   missed     the flight never showed up (given up `giveUpAfterMs` after the
 *              booked departure)
 *
 * The tracker has no idea how FlightRadar24 is reached: it gets a `bridge`
 * object with four async functions, which makes it easy to test with a fake
 * bridge and a fake clock (test/tracker.test.js):
 *
 *   bridge.departures(code, page) -> { airport, page, totalPages, flights }
 *   bridge.findLive(flightCode)   -> { flights: [{id, from, to, ...}] }
 *   bridge.details(flightId)      -> { position, trail, times, status, ... }
 *   bridge.airport(code)          -> { iata, icao, name, lat, lon, tzOffsetSec }
 */

"use strict";

const crypto = require("node:crypto");
const {
  PHASE_LABELS,
  RANK,
  acceptPhase,
  clockText,
  computeMetrics,
  derivePhase,
  groundLevelFt,
  liveHitDepartsFrom,
  matchDeparture
} = require("./flight-logic");

const MINUTE = 60 * 1000;

/** Defaults; every value can be overridden through the constructor options. */
const DEFAULTS = {
  /** Start looking this long before the booked departure. */
  leadMs: 30 * MINUTE,
  /** How often the departure board is checked while searching. */
  watchEveryMs: 60 * 1000,
  /** How often a live flight is refreshed. */
  liveEveryMs: 20 * 1000,
  /** How long after the booked departure we keep searching before giving up. */
  giveUpAfterMs: 4 * 60 * MINUTE,
  /** Pause after FlightRadar24 answered "too many requests". */
  rateLimitPauseMs: 60 * 1000,
  /** After landing, the flight is marked complete at the latest this long
   *  after, even if it never stood still for long enough to count as parked. */
  completeGraceMs: 45 * MINUTE,
  /** How often the tracker looks at the schedule for work to do. */
  tickMs: 5 * 1000,
  /** Largest number of departure-board pages fetched per check. */
  maxBoardPages: 4,
  /** Only this many log lines are kept per flight. */
  maxEvents: 200,
  /** The log mentions a changed arrival estimate when it moves by this much. */
  etaChangeLogMs: 10 * MINUTE
};

const TERMINAL_STATES = new Set(["completed", "canceled", "missed"]);

function formatAltitude(feet) {
  if (feet >= 18000) return `FL${String(Math.round(feet / 100)).padStart(3, "0")}`;
  return `${Math.round(feet / 100) * 100} ft`.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

class Tracker {
  /**
   * @param {object} options
   * @param {import("./schedule-store").ScheduleStore} options.store
   * @param {object} options.bridge  see the file comment
   * @param {() => number} [options.now]  clock, ms (replaceable in tests)
   * @param {object} [options.config]     overrides for DEFAULTS
   * @param {{warn: Function, log: Function}} [options.logger]
   */
  constructor({ store, bridge, now = Date.now, config = {}, logger = console }) {
    this.store = store;
    this.bridge = bridge;
    this.now = now;
    this.config = { ...DEFAULTS, ...config };
    this.logger = logger;
    this._timer = null;
    this._ticking = false;
  }

  // --------------------------------------------------------------------
  // Public API
  // --------------------------------------------------------------------

  /** Start the background timer (also runs one tick right away). */
  start() {
    if (this._timer) return;
    this._timer = setInterval(() => this.tick(), this.config.tickMs);
    this._timer.unref();
    this.tick();
  }

  stop() {
    clearInterval(this._timer);
    this._timer = null;
  }

  /**
   * Add a flight to the schedule.
   * @param {{name: string, flightCode: string, airport: string, departureAt: number}} input  validated
   * @param {object|null} airportInfo  result of bridge.airport (null if the lookup failed)
   */
  add(input, airportInfo) {
    const now = this.now();
    const entry = {
      id: `f_${crypto.randomBytes(6).toString("hex")}`,
      createdAt: now,
      name: input.name,
      flightCode: input.flightCode,
      airport: input.airport,
      airportInfo: airportInfo || null,
      departureAt: input.departureAt,
      state: "scheduled",
      phase: null,
      flight: null,
      times: {},
      live: null,
      metrics: null,
      events: [],
      lastCheckAt: null,
      lastError: null,
      nextCheckAt: 0,
      pending: null,
      loggedEtaMs: null,
      landedAt: null,
      completedAt: null,
      foundLogged: false,
      notListedLogged: false
    };

    this._event(entry, `Scheduled: ${input.flightCode} from ${input.airport}. ` +
      `Tracking starts ${Math.round(this.config.leadMs / MINUTE)} minutes before departure.`, { ts: now });
    this.store.add(entry);
    return entry;
  }

  remove(id) {
    return this.store.remove(id);
  }

  /** The public (JSON) form of one entry, or null. */
  view(id) {
    const entry = this.store.get(id);
    return entry ? this._view(entry) : null;
  }

  /** Public form of every entry, soonest departure first. */
  list() {
    return this.store.all().map((e) => this._view(e)).sort((a, b) => a.departureAt - b.departureAt);
  }

  /**
   * One pass over the schedule: do whatever is due. Safe to call at any time
   * (overlapping calls are ignored). Resolves when the pass is finished.
   */
  async tick() {
    if (this._ticking) return;
    this._ticking = true;
    try {
      let changed = false;
      for (const entry of this.store.all()) {
        try {
          if (await this._process(entry)) changed = true;
        } catch (error) {
          this.logger.warn(`Tracker: ${entry.flightCode} failed: ${error.message}`);
        }
      }
      if (changed) this.store.save();
    } finally {
      this._ticking = false;
    }
  }

  // --------------------------------------------------------------------
  // One entry
  // --------------------------------------------------------------------

  /** @returns {Promise<boolean>} true if the entry changed */
  async _process(entry) {
    const t = this.now();
    if (TERMINAL_STATES.has(entry.state)) return false;
    if (t < entry.departureAt - this.config.leadMs) return false;

    let changed = false;
    if (entry.state === "scheduled") {
      entry.state = "watching";
      entry.nextCheckAt = 0;
      this._event(entry, `Tracking started: looking for ${entry.flightCode} on the ${entry.airport} departure board.`);
      changed = true;
    }

    if (t < entry.nextCheckAt) return changed;

    try {
      if (entry.state === "watching") await this._watch(entry, t);
      // watching may have turned into tracking: look at the flight at once.
      if (entry.state === "tracking") await this._track(entry, t);
      entry.lastError = null;
    } catch (error) {
      const rateLimited = error.name === "RateLimitedError";
      entry.lastError = {
        message: rateLimited ? "FlightRadar24 is rate limiting us, retrying shortly" : error.message,
        at: t
      };
      entry.nextCheckAt = t + (rateLimited ? this.config.rateLimitPauseMs : this._interval(entry));
      this.logger.warn(`Tracker: ${entry.flightCode}: ${error.message}`);
    }
    entry.lastCheckAt = t;
    return true;
  }

  _interval(entry) {
    return entry.state === "tracking" ? this.config.liveEveryMs : this.config.watchEveryMs;
  }

  // ---- watching: find the flight on the departure board -----------------

  async _watch(entry, t) {
    const target = Math.round(entry.departureAt / 1000);
    let match = null;

    for (let page = 1; page <= this.config.maxBoardPages; page++) {
      const board = await this.bridge.departures(entry.airport, page);
      if (board.airport && !entry.airportInfo) entry.airportInfo = board.airport;

      match = matchDeparture(board.flights, entry.flightCode, target);
      if (match || page >= (board.totalPages || 1)) break;

      // The board is sorted by time: stop once it is past the booked time.
      const last = board.flights[board.flights.length - 1];
      const lastTime = last && (last.scheduledDeparture ?? last.estimatedDeparture);
      if (lastTime && lastTime > target + 2 * 3600) break;
    }

    if (match) {
      this._adoptRow(entry, match);

      if (match.statusType === "canceled" || /cancel/i.test(match.statusText || "")) {
        this._setPhase(entry, "canceled", `The flight was canceled (${match.statusText || "canceled"}).`, t);
        entry.state = "canceled";
        return;
      }

      if (match.id) {
        entry.flight.id = match.id;
        entry.state = "tracking";
        entry.nextCheckAt = 0;
        this._event(entry, "The aircraft is live: tracking it now.");
        return;
      }

      if (!entry.phase) this._setPhase(entry, "scheduled", `Scheduled: ${match.statusText || "waiting for the aircraft"}.`, t);
      entry.nextCheckAt = t + this.config.watchEveryMs;
      return;
    }

    // Not on the board. Once the booked time has passed the aircraft may have
    // left already and dropped off the board: look for it among live flights.
    if (t >= entry.departureAt) {
      const live = await this.bridge.findLive(entry.flightCode);
      const hit = (live.flights || []).find((f) => liveHitDepartsFrom(f, {
        ...(entry.airportInfo || {}),
        code: entry.airport
      }));
      if (hit) {
        entry.flight = {
          id: hit.id,
          number: hit.flightNumber || entry.flightCode,
          callsign: hit.callsign || null,
          airline: null,
          aircraft: { code: hit.type || null, model: null, registration: hit.registration || null },
          origin: entry.airportInfo || null,
          destination: hit.to ? { iata: hit.to } : null,
          statusText: null
        };
        entry.foundLogged = true;
        entry.state = "tracking";
        entry.nextCheckAt = 0;
        this._event(entry, `${entry.flightCode} is already in the air (found among live flights): tracking it now.`);
        return;
      }
    }

    if (t > entry.departureAt + this.config.giveUpAfterMs) {
      entry.state = "missed";
      this._event(entry, `Could not find ${entry.flightCode} departing ${entry.airport} around the booked time: stopped looking.`);
      return;
    }

    if (!entry.notListedLogged) {
      entry.notListedLogged = true;
      this._event(entry, `${entry.flightCode} is not on the ${entry.airport} departure board yet: still looking.`);
    }
    entry.nextCheckAt = t + this.config.watchEveryMs;
  }

  /** Copy what a departure-board row tells us about the flight. */
  _adoptRow(entry, row) {
    const first = !entry.flight;
    entry.flight = {
      id: row.id || (entry.flight && entry.flight.id) || null,
      number: row.flightNumber || entry.flightCode,
      callsign: row.callsign || null,
      airline: row.airline || null,
      aircraft: row.aircraft || {},
      origin: entry.airportInfo || null,
      destination: row.destination || null,
      statusText: row.statusText || null
    };
    entry.times = {
      ...entry.times,
      scheduledDeparture: row.scheduledDeparture ?? null,
      estimatedDeparture: row.estimatedDeparture ?? null,
      scheduledArrival: row.scheduledArrival ?? null
    };

    if (first || !entry.foundLogged) {
      entry.foundLogged = true;
      const to = row.destination
        ? ` to ${row.destination.iata || row.destination.name}${row.destination.city ? ` (${row.destination.city})` : ""}`
        : "";
      this._event(entry, `Found ${entry.flight.number}${to} on the ${entry.airport} departure board` +
        `${row.statusText ? `: ${row.statusText}` : ""}.`);
    }
  }

  // ---- tracking: follow the live flight -------------------------------------

  async _track(entry, t) {
    const d = await this.bridge.details(entry.flight.id);
    this._applyDetails(entry, d, t);
    if (!TERMINAL_STATES.has(entry.state)) entry.nextCheckAt = t + this.config.liveEveryMs;
  }

  /** Merge one live-details answer into the entry (also used by the tests). */
  _applyDetails(entry, d, t) {
    const previousFlight = entry.flight || {};
    const origin = d.origin || previousFlight.origin || entry.airportInfo || null;
    const destination = d.destination || previousFlight.destination || null;

    entry.flight = {
      id: previousFlight.id || d.id,
      number: d.flightNumber || previousFlight.number || entry.flightCode,
      callsign: d.callsign || previousFlight.callsign || null,
      airline: (d.airline && d.airline.name) || previousFlight.airline || null,
      aircraft: {
        code: (d.aircraft && d.aircraft.code) || (previousFlight.aircraft && previousFlight.aircraft.code) || null,
        model: (d.aircraft && d.aircraft.model) || (previousFlight.aircraft && previousFlight.aircraft.model) || null,
        registration: (d.aircraft && d.aircraft.registration) ||
          (previousFlight.aircraft && previousFlight.aircraft.registration) || null
      },
      origin,
      destination,
      statusText: d.status || null
    };

    entry.times = { ...entry.times, ...(d.times || {}) };

    const nowSec = Math.round(t / 1000);
    // Near a high airport (Riyadh 2,049 ft, Abha 6,858 ft) "on the ground" is
    // not 0 ft above sea level.
    d.groundFt = groundLevelFt(d.position, [origin, destination]);
    const candidate = derivePhase(d, nowSec);
    const accepted = acceptPhase(entry.phase, candidate, entry.pending);
    entry.pending = accepted.pending;

    const pos = d.position;
    entry.live = pos
      ? {
          lat: pos.lat,
          lon: pos.lon,
          altFt: pos.altFt || 0,
          speedKt: pos.speedKt || 0,
          heading: pos.heading || 0,
          verticalSpeedFpm: d.trail ? d.trail.verticalSpeedFpm : null,
          reportedAt: pos.ts ? pos.ts * 1000 : null,
          updatedAt: t
        }
      : entry.live;

    if (accepted.phase !== entry.phase) {
      this._setPhase(entry, accepted.phase, null, t, d);
    }

    entry.metrics = computeMetrics(entry.flight, d, entry.phase, t);
    this._logEtaChange(entry, t);

    if (entry.phase === "arrived") {
      entry.state = "completed";
      entry.completedAt = t;
    } else if (entry.phase === "canceled") {
      entry.state = "canceled";
    } else if (entry.landedAt && t - entry.landedAt > this.config.completeGraceMs) {
      entry.state = "completed";
      entry.completedAt = t;
      this._event(entry, "Flight complete.");
    }
  }

  // ---- phase + log ---------------------------------------------------------

  /**
   * Switch to a phase and log it. Landing is always logged, even when the
   * first reading we get is already "taxiing to the gate".
   */
  _setPhase(entry, phase, text, t, d) {
    if (RANK[phase] >= RANK.taxi_in && RANK[phase] < RANK.canceled && !entry.landedAt) {
      const touchdown = d && d.times && d.times.realArrival ? d.times.realArrival * 1000 : t;
      entry.landedAt = touchdown;
      this._event(entry, this._phaseText("landed", d, entry), { phase: "landed", ts: touchdown });
    }
    if (phase === "landed" && !entry.landedAt) entry.landedAt = t;

    entry.phase = phase;
    this._event(entry, text || this._phaseText(phase, d, entry), { phase, ts: t });
  }

  _phaseText(phase, d, entry) {
    const alt = d && d.position ? d.position.altFt || 0 : 0;
    const dest = entry.flight && entry.flight.destination;
    const destName = dest && (dest.iata || dest.name);

    switch (phase) {
      case "scheduled": return "Scheduled: the aircraft is not live yet.";
      case "at_gate": return "At the gate: the aircraft is live and has not moved yet.";
      case "taxi_out": return "Taxiing to the runway.";
      case "takeoff": return "Taking off.";
      case "climbing": return `Climbing through ${formatAltitude(alt)}.`;
      case "en_route": return `On route at ${formatAltitude(alt)}.`;
      case "descending": return `Descending through ${formatAltitude(alt)}.`;
      case "landed": return `Landed${destName ? ` at ${destName}` : ""}.`;
      case "taxi_in": return "Taxiing to the gate.";
      case "arrived": return "Arrived: parked at the gate. Flight complete.";
      case "canceled": return "The flight was canceled.";
      default: return PHASE_LABELS[phase] || phase;
    }
  }

  /** Mention a clearly changed arrival estimate in the log. */
  _logEtaChange(entry, t) {
    const m = entry.metrics;
    if (!m || m.etaMs === null || m.etaSource === "actual" || m.etaSource === "computed") return;

    if (entry.loggedEtaMs === null) {
      entry.loggedEtaMs = m.etaMs;
      return;
    }
    if (Math.abs(m.etaMs - entry.loggedEtaMs) < this.config.etaChangeLogMs) return;

    const tz = entry.flight && entry.flight.destination ? entry.flight.destination.tzOffsetSec : null;
    const late = m.delayMinutes;
    const against = late === null || late === 0
      ? ""
      : late > 0 ? ` (${late} min later than scheduled)` : ` (${-late} min earlier than scheduled)`;
    entry.loggedEtaMs = m.etaMs;
    this._event(entry, `Estimated arrival is now ${clockText(m.etaMs, tz)}${against}.`, { ts: t });
  }

  _event(entry, text, { phase = null, ts = this.now() } = {}) {
    entry.events.push({ ts, phase, text });
    if (entry.events.length > this.config.maxEvents) entry.events.splice(0, entry.events.length - this.config.maxEvents);
  }

  // ---- public form ------------------------------------------------------------

  _view(entry) {
    return {
      id: entry.id,
      name: entry.name,
      flightCode: entry.flightCode,
      airport: entry.airport,
      airportInfo: entry.airportInfo,
      departureAt: entry.departureAt,
      trackFromAt: entry.departureAt - this.config.leadMs,
      state: entry.state,
      phase: entry.phase,
      phaseLabel: entry.phase ? PHASE_LABELS[entry.phase] : null,
      flight: entry.flight,
      times: entry.times,
      live: entry.live,
      metrics: entry.metrics,
      events: entry.events,
      lastCheckAt: entry.lastCheckAt,
      lastError: entry.lastError,
      /** The map can follow it as soon as FlightRadar24 knows the aircraft. */
      mapAvailable: Boolean(entry.flight && entry.flight.id),
      serverTime: this.now()
    };
  }
}

module.exports = { Tracker, DEFAULTS, TERMINAL_STATES, formatAltitude };
