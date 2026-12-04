/**
 * Unit tests for lib/flight-logic.js (pure functions): `npm test`
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");

const logic = require("../lib/flight-logic");

// ---------------------------------------------------------------- input

test("normalizeFlightCode accepts flight numbers and cleans them up", () => {
  assert.equal(logic.normalizeFlightCode("sv705"), "SV705");
  assert.equal(logic.normalizeFlightCode(" SV 705 "), "SV705");
  assert.equal(logic.normalizeFlightCode("sv-705"), "SV705");
  assert.equal(logic.normalizeFlightCode("6E68"), "6E68");          // digit in the airline code
  assert.equal(logic.normalizeFlightCode("SVA705"), "SVA705");      // ICAO style
  assert.equal(logic.normalizeFlightCode("BA117A"), "BA117A");      // suffix letter
});

test("normalizeFlightCode rejects things that are not flight numbers (e.g. PNRs)", () => {
  for (const bad of ["", "SV", "705", "12345", "ABCDEF", "X", "SV70512", null, undefined, 705, "SV705; rm -rf"]) {
    assert.equal(logic.normalizeFlightCode(bad), "", String(bad));
  }
});

test("normalizeAirportCode takes 3 or 4 letters/digits only", () => {
  assert.equal(logic.normalizeAirportCode("jed"), "JED");
  assert.equal(logic.normalizeAirportCode(" oejn "), "OEJN");
  for (const bad of ["", "JE", "JEDDA", "J-D", null, 12]) assert.equal(logic.normalizeAirportCode(bad), "", String(bad));
});

test("validateScheduleInput checks every field", () => {
  const now = Date.UTC(2026, 11, 4, 12, 0);
  const good = { name: "  Ahmed   Ali ", flightCode: "sv 705", airport: "jed", departureAt: now + 3600e3 };

  const ok = logic.validateScheduleInput(good, now);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value, { name: "Ahmed Ali", flightCode: "SV705", airport: "JED", departureAt: now + 3600e3 });

  const cases = [
    [null, /JSON object/],
    [{ ...good, name: "  " }, /name/],
    [{ ...good, name: "x".repeat(61) }, /too long/],
    [{ ...good, flightCode: "ABC123XYZ" }, /flight code/],
    [{ ...good, airport: "J" }, /airport/],
    [{ ...good, departureAt: "soon" }, /date and time/],
    [{ ...good, departureAt: now - 13 * 3600e3 }, /past/],
    [{ ...good, departureAt: now + 400 * 24 * 3600e3 }, /year/]
  ];
  for (const [body, message] of cases) {
    const result = logic.validateScheduleInput(body, now);
    assert.equal(result.ok, false, JSON.stringify(body));
    assert.match(result.error, message);
  }

  // A flight that left an hour ago may still be added (it is under way).
  assert.equal(logic.validateScheduleInput({ ...good, departureAt: now - 3600e3 }, now).ok, true);
});

// ---------------------------------------------------------------- time zones

test("zonedToEpochMs reads a time in the given zone", () => {
  // 14:30 in UTC+3 is 11:30 UTC
  assert.equal(logic.zonedToEpochMs("2026-12-05", "14:30", 10800), Date.UTC(2026, 11, 5, 11, 30));
  // UTC-5 (Atlanta)
  assert.equal(logic.zonedToEpochMs("2026-12-05", "23:00", -18000), Date.UTC(2026, 11, 6, 4, 0));
  // zone unknown = UTC
  assert.equal(logic.zonedToEpochMs("2026-01-01", "00:00", 0), Date.UTC(2026, 0, 1));
});

test("zonedToEpochMs rejects impossible dates and times", () => {
  for (const [d, t] of [["2026-02-31", "10:00"], ["2026-13-01", "10:00"], ["2026-12-05", "24:00"], ["2026-12-05", "10:60"], ["", "10:00"], ["2026-12-05", ""]]) {
    assert.equal(logic.zonedToEpochMs(d, t, 0), null, `${d} ${t}`);
  }
});

test("clockText writes a moment in a fixed zone", () => {
  const ms = Date.UTC(2026, 11, 5, 11, 30);
  assert.equal(logic.clockText(ms, 10800), "14:30");
  assert.equal(logic.clockText(ms, -18000), "06:30");
  assert.equal(logic.clockText(ms, null), "11:30");
});

// ---------------------------------------------------------------- matching

const row = (number, scheduled, extra = {}) => ({
  flightNumber: number, codeshare: [], id: null, callsign: null,
  scheduledDeparture: scheduled, estimatedDeparture: scheduled, ...extra
});

test("matchDeparture picks the departure closest to the booked time", () => {
  const target = 1_800_000_000;
  const rows = [
    row("SV705", target - 24 * 3600, { id: "yesterday" }), // same number, previous day
    row("SV705", target + 600, { id: "today" }),
    row("SV706", target),
    row("SV705", target + 24 * 3600, { id: "tomorrow" })
  ];
  assert.equal(logic.matchDeparture(rows, "SV705", target).id, "today");
});

test("matchDeparture matches codeshare numbers and callsigns", () => {
  const target = 1_800_000_000;
  const rows = [row("XY581", target, { codeshare: ["GF5940", "TK7360"], callsign: "KNE581" })];
  assert.ok(logic.matchDeparture(rows, "TK7360", target));
  assert.ok(logic.matchDeparture(rows, "KNE581", target));
  assert.ok(logic.matchDeparture(rows, "XY581", target));
  assert.equal(logic.matchDeparture(rows, "SV705", target), null);
});

test("matchDeparture ignores another day's flight and handles junk", () => {
  const target = 1_800_000_000;
  assert.equal(logic.matchDeparture([row("SV705", target + 20 * 3600)], "SV705", target), null);
  assert.equal(logic.matchDeparture([], "SV705", target), null);
  assert.equal(logic.matchDeparture(undefined, "SV705", target), null);
  // no time on the row: still accepted (falls back to the tolerance)
  assert.ok(logic.matchDeparture([{ flightNumber: "SV705", codeshare: [] }], "SV705", target));
});

test("liveHitDepartsFrom compares with the airport's IATA and ICAO codes", () => {
  const airport = { iata: "JED", icao: "OEJN", code: "JED" };
  assert.equal(logic.liveHitDepartsFrom({ from: "JED" }, airport), true);
  assert.equal(logic.liveHitDepartsFrom({ from: "oejn" }, airport), true);
  assert.equal(logic.liveHitDepartsFrom({ from: "RUH" }, airport), false);
  assert.equal(logic.liveHitDepartsFrom({ from: null }, airport), true);
});

// ---------------------------------------------------------------- phases

const NOW = 1_800_000_000;
const snap = ({ alt = 0, spd = 0, ts = NOW, vs = null, stopped = 0, maxSpeed = 0, maxAlt = 0,
  live = true, status = "Estimated", statusType = "estimated", times = {}, groundFt } = {}) => ({
  position: { lat: 1, lon: 1, altFt: alt, speedKt: spd, heading: 0, ts },
  trail: { points: 10, maxAltFt: maxAlt, maxSpeedKt: maxSpeed, verticalSpeedFpm: vs, stoppedForSec: stopped },
  live, status, statusType, times, groundFt
});

test("derivePhase: before departure", () => {
  assert.equal(logic.derivePhase({ position: null, live: false, status: "Scheduled", times: {} }, NOW), "scheduled");
  assert.equal(logic.derivePhase({ position: null, live: true, status: "Scheduled", times: {} }, NOW), "at_gate");
  assert.equal(logic.derivePhase(snap({ spd: 0 }), NOW), "at_gate");
  assert.equal(logic.derivePhase(snap({ spd: 0, live: false }), NOW), "scheduled");
});

test("derivePhase: taxiing, holding, take-off roll", () => {
  assert.equal(logic.derivePhase(snap({ spd: 12, maxSpeed: 12 }), NOW), "taxi_out");
  // standing still at the runway threshold, but it has moved before: still taxiing
  assert.equal(logic.derivePhase(snap({ spd: 0, maxSpeed: 15 }), NOW), "taxi_out");
  assert.equal(logic.derivePhase(snap({ spd: 110, alt: 0, maxSpeed: 110 }), NOW), "takeoff");
});

test("derivePhase: airborne phases use the vertical speed", () => {
  assert.equal(logic.derivePhase(snap({ alt: 8000, spd: 300, vs: 2200 }), NOW), "climbing");
  assert.equal(logic.derivePhase(snap({ alt: 35000, spd: 450, vs: 0 }), NOW), "en_route");
  assert.equal(logic.derivePhase(snap({ alt: 35000, spd: 450, vs: 300 }), NOW), "en_route"); // below the threshold
  assert.equal(logic.derivePhase(snap({ alt: 12000, spd: 280, vs: -1800 }), NOW), "descending");
});

test("derivePhase: without a measured vertical speed", () => {
  // just lifted off: low and at its highest point so far
  assert.equal(logic.derivePhase(snap({ alt: 1500, spd: 170, vs: null, maxAlt: 1500 }), NOW), "climbing");
  // joined mid-flight: has been higher before
  assert.equal(logic.derivePhase(snap({ alt: 9000, spd: 300, vs: null, maxAlt: 35000 }), NOW), "en_route");
  assert.equal(logic.derivePhase(snap({ alt: 35000, spd: 450, vs: null, maxAlt: 35000 }), NOW), "en_route");
});

test("derivePhase: a slow aircraft with a high altitude reading is not airborne (high-elevation airports)", () => {
  assert.equal(logic.derivePhase(snap({ alt: 5400, spd: 15, maxSpeed: 15 }), NOW), "taxi_out");
});

const landed = { realArrival: NOW - 100 };

test("derivePhase: landing, taxi in, parked", () => {
  assert.equal(logic.derivePhase(snap({ alt: 0, spd: 90, times: landed, status: "Landed", statusType: "landed" }), NOW), "landed");
  assert.equal(logic.derivePhase(snap({ alt: 0, spd: 15, times: landed, status: "Landed", statusType: "landed" }), NOW), "taxi_in");

  // stopped, but only for 30 s: probably holding on the taxiway
  assert.equal(logic.derivePhase(snap({ spd: 0, stopped: 30, times: landed, status: "Landed" }), NOW), "taxi_in");
  // stopped for 2 minutes: parked
  assert.equal(logic.derivePhase(snap({ spd: 0, stopped: 120, times: landed, status: "Landed" }), NOW), "arrived");
});

test("derivePhase: a stale last report after landing counts as time stopped", () => {
  // newest report 10 minutes old, stationary in it: the aircraft switched off at the gate
  const d = snap({ spd: 0, stopped: 0, ts: NOW - 600, times: landed, status: "Landed" });
  assert.equal(logic.derivePhase(d, NOW), "arrived");
});

test("derivePhase: on the ground far below the trail's peak is a landing even before FR24 says so", () => {
  // Real case: at touchdown the details froze at 0 ft / 135 kt, status still "Estimated".
  const flown = { maxAlt: 36000, maxSpeed: 480 };
  assert.equal(logic.derivePhase(snap({ alt: 0, spd: 135, ...flown }), NOW), "landed");
  assert.equal(logic.derivePhase(snap({ alt: 0, spd: 18, ...flown }), NOW), "taxi_in");
  assert.equal(logic.derivePhase(snap({ alt: 0, spd: 0, stopped: 200, ...flown }), NOW), "arrived");
  // a high airport: Abha at 6,858 ft after a 35,000 ft flight
  assert.equal(logic.derivePhase(snap({ alt: 6900, spd: 120, maxAlt: 35000, maxSpeed: 480, groundFt: 6858 }), NOW), "landed");
});

test("derivePhase: a take-off roll is not mistaken for a landing", () => {
  assert.equal(logic.derivePhase(snap({ alt: 0, spd: 120, maxAlt: 0, maxSpeed: 120 }), NOW), "takeoff");
  // high airport, trail has barely changed
  assert.equal(logic.derivePhase(snap({ alt: 6900, spd: 120, maxAlt: 6950, maxSpeed: 120, groundFt: 6858 }), NOW), "takeoff");
  assert.equal(logic.derivePhase(snap({ alt: 6900, spd: 15, maxAlt: 6950, maxSpeed: 15, groundFt: 6858 }), NOW), "taxi_out");
});

test("derivePhase: a high airport's runway is not 'in the air'", () => {
  // Riyadh, 2,049 ft: taxiing, standing at the gate, taking off
  assert.equal(logic.derivePhase(snap({ alt: 2049, spd: 0, groundFt: 2049 }), NOW), "at_gate");
  assert.equal(logic.derivePhase(snap({ alt: 2049, spd: 20, maxSpeed: 20, groundFt: 2049 }), NOW), "taxi_out");
  assert.equal(logic.derivePhase(snap({ alt: 2060, spd: 140, maxSpeed: 140, groundFt: 2049 }), NOW), "takeoff");
  // 400 ft above that airport and fast: airborne
  assert.equal(logic.derivePhase(snap({ alt: 2450, spd: 160, maxAlt: 2450, vs: 2000, groundFt: 2049 }), NOW), "climbing");
});

test("groundLevelFt: the elevation of an airport the aircraft is at, else 0", () => {
  const abha = { lat: 18.24, lon: 42.66, elevationFt: 6858 };
  const jed2 = { lat: 21.68, lon: 39.16, elevationFt: 48 };
  assert.equal(logic.groundLevelFt({ lat: 18.25, lon: 42.65 }, [jed2, abha]), 6858);
  assert.equal(logic.groundLevelFt({ lat: 21.67, lon: 39.17 }, [abha, jed2]), 48);
  assert.equal(logic.groundLevelFt({ lat: 25, lon: 40 }, [abha, jed2]), 0);            // far from both
  assert.equal(logic.groundLevelFt(null, [abha]), 0);
  assert.equal(logic.groundLevelFt({ lat: 18.25, lon: 42.65 }, [null, { lat: 18.24, lon: 42.66 }]), 0); // no elevation known
});

test("derivePhase: landed is recognised from the status text alone", () => {
  assert.equal(logic.derivePhase({ position: null, status: "Landed 20:03", times: {} }, NOW), "landed");
  assert.equal(logic.derivePhase(snap({ spd: 0, stopped: 500, status: "Landed 20:03", statusType: "" }), NOW), "arrived");
});

test("derivePhase: canceled", () => {
  assert.equal(logic.derivePhase({ position: null, status: "Canceled", statusType: "canceled", times: {} }, NOW), "canceled");
  assert.equal(logic.derivePhase({ position: null, status: "Flight cancelled by airline", times: {} }, NOW), "canceled");
});

test("derivePhase: departed flight without a position is on route", () => {
  assert.equal(logic.derivePhase({ position: null, live: true, status: "Estimated", times: { realDeparture: NOW - 1000 } }, NOW), "en_route");
});

// ---------------------------------------------------------------- acceptPhase

test("acceptPhase takes the first phase immediately", () => {
  assert.deepEqual(logic.acceptPhase(null, "climbing", null), { phase: "climbing", pending: null });
});

test("acceptPhase never goes backwards", () => {
  assert.equal(logic.acceptPhase("landed", "en_route", null).phase, "landed");
  assert.equal(logic.acceptPhase("taxi_in", "landed", null).phase, "taxi_in");
  assert.equal(logic.acceptPhase("takeoff", "taxi_out", null).phase, "takeoff");
  assert.equal(logic.acceptPhase("en_route", "at_gate", null).phase, "en_route");
});

test("acceptPhase: the end of a flight is final", () => {
  assert.equal(logic.acceptPhase("arrived", "taxi_in", null).phase, "arrived");
  assert.equal(logic.acceptPhase("canceled", "en_route", null).phase, "canceled");
});

test("acceptPhase needs two readings to switch between climbing / en route / descending", () => {
  let r = logic.acceptPhase("climbing", "en_route", null);
  assert.equal(r.phase, "climbing");
  assert.deepEqual(r.pending, { phase: "en_route", count: 1 });

  r = logic.acceptPhase("climbing", "en_route", r.pending);
  assert.equal(r.phase, "en_route");
  assert.equal(r.pending, null);

  // a single odd reading is forgotten
  r = logic.acceptPhase("en_route", "descending", null);
  assert.equal(r.phase, "en_route");
  r = logic.acceptPhase("en_route", "en_route", r.pending);
  assert.equal(r.phase, "en_route");
  assert.equal(r.pending, null);

  // a different candidate restarts the count
  r = logic.acceptPhase("en_route", "descending", { phase: "climbing", count: 1 });
  assert.equal(r.phase, "en_route");
});

test("acceptPhase: a ragged descent (level-offs between step-downs) stays 'descending'", () => {
  // Real data: -600 fpm, level for a minute, -700 fpm, level... must not flip-flop.
  const readings = [
    "descending", "en_route", "en_route", "en_route", "descending", "descending",
    "en_route", "en_route", "en_route", "en_route", "descending"
  ];
  let phase = "descending";
  let pending = null;
  const seen = new Set();
  for (const candidate of readings) {
    ({ phase, pending } = logic.acceptPhase(phase, candidate, pending));
    seen.add(phase);
  }
  assert.deepEqual([...seen], ["descending"]);
});

test("acceptPhase: a long level stretch ends the descent (about 3 minutes of readings)", () => {
  let phase = "descending";
  let pending = null;
  for (let i = 0; i < 8; i++) ({ phase, pending } = logic.acceptPhase(phase, "en_route", pending));
  assert.equal(phase, "descending");
  ({ phase, pending } = logic.acceptPhase(phase, "en_route", pending));
  assert.equal(phase, "en_route");
});

test("acceptPhase: going into a descent still needs only two readings", () => {
  let r = logic.acceptPhase("en_route", "descending", null);
  assert.equal(r.phase, "en_route");
  r = logic.acceptPhase("en_route", "descending", r.pending);
  assert.equal(r.phase, "descending");
});

test("acceptPhase: ground and landing transitions are immediate", () => {
  assert.equal(logic.acceptPhase("at_gate", "taxi_out", null).phase, "taxi_out");
  assert.equal(logic.acceptPhase("taxi_out", "takeoff", null).phase, "takeoff");
  assert.equal(logic.acceptPhase("descending", "landed", null).phase, "landed");
  assert.equal(logic.acceptPhase("en_route", "canceled", null).phase, "canceled");
});

// ---------------------------------------------------------------- metrics

test("haversineNm matches known distances", () => {
  // JED -> RUH is about 460 nm
  const d = logic.haversineNm(21.67956, 39.156528, 24.957629, 46.698776);
  assert.ok(d > 440 && d < 480, `JED-RUH ${d}`);
  assert.equal(logic.haversineNm(10, 10, 10, 10), 0);
  // one degree of latitude = 60 nm
  assert.ok(Math.abs(logic.haversineNm(0, 0, 1, 0) - 60) < 0.2);
});

const jed = { iata: "JED", lat: 21.67956, lon: 39.156528 };
const ruh = { iata: "RUH", lat: 24.957629, lon: 46.698776 };

test("computeMetrics: distance, progress, FR24 estimate and delay", () => {
  const flight = { origin: jed, destination: ruh };
  const d = {
    position: { lat: 23.3, lon: 42.9, altFt: 35000, speedKt: 450, ts: NOW },
    trail: { distanceFlownNm: 250 },
    times: { scheduledArrival: NOW + 2400, estimatedArrival: NOW + 3000 }
  };
  const m = logic.computeMetrics(flight, d, "en_route", NOW * 1000);

  assert.ok(m.distanceTotalNm > 440 && m.distanceTotalNm < 480);
  assert.ok(m.distanceRemainingNm > 0 && m.distanceRemainingNm < m.distanceTotalNm);
  assert.equal(m.distanceFlownNm, 250);
  assert.ok(m.progress > 0.4 && m.progress < 0.9, `progress ${m.progress}`);
  assert.equal(m.etaMs, (NOW + 3000) * 1000);
  assert.equal(m.etaSource, "flightradar24");
  assert.equal(m.delayMinutes, 10);
});

test("computeMetrics: the estimate falls back to a computed one, then to the schedule", () => {
  const flight = { origin: jed, destination: ruh };
  const base = { position: { lat: 23.3, lon: 42.9, altFt: 35000, speedKt: 450, ts: NOW }, trail: {}, times: {} };

  const computed = logic.computeMetrics(flight, base, "en_route", NOW * 1000);
  assert.equal(computed.etaSource, "computed");
  assert.ok(computed.etaMs > NOW * 1000);

  const scheduled = logic.computeMetrics(flight, { ...base, position: { ...base.position, speedKt: 0 }, times: { scheduledArrival: NOW + 900 } }, "taxi_out", NOW * 1000);
  assert.equal(scheduled.etaSource, "scheduled");
  assert.equal(scheduled.etaMs, (NOW + 900) * 1000);
});

test("computeMetrics: arrival gives the actual time, 100 % and nothing left", () => {
  const flight = { origin: jed, destination: ruh };
  const d = {
    position: { lat: 24.9576, lon: 46.6988, altFt: 0, speedKt: 0, ts: NOW },
    trail: { distanceFlownNm: 540 },
    times: { realArrival: NOW - 300, scheduledArrival: NOW - 600 }
  };
  const m = logic.computeMetrics(flight, d, "arrived", NOW * 1000);
  assert.equal(m.progress, 1);
  assert.equal(m.distanceRemainingNm, 0);
  assert.equal(m.etaSource, "actual");
  assert.equal(m.etaMs, (NOW - 300) * 1000);
  assert.equal(m.delayMinutes, 5);
});

test("computeMetrics copes with missing data", () => {
  const m = logic.computeMetrics(null, { position: null, trail: null, times: {} }, "scheduled", NOW * 1000);
  assert.equal(m.distanceTotalNm, null);
  assert.equal(m.distanceRemainingNm, null);
  assert.equal(m.progress, null);
  assert.equal(m.etaMs, null);
  assert.equal(m.delayMinutes, null);
});
