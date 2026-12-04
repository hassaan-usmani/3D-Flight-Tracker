/**
 * Frontend logic tests (pure functions, no browser): `npm test`
 *
 * The files in js/ are ES modules; Node loads them through dynamic import().
 * Only modules without DOM / WebGL dependencies are covered here
 * (track.js, aircraft-types.js, feed.js's data merging). The 3D drawing and
 * the UI were verified in a real browser.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const load = (file) => import(path.join(ROOT, "js", file));

// ---------------------------------------------------------------- track.js

const snap = (ts, lat, lng, alt, track, gs = 0, vs = 0) =>
  ({ ts, lat, lng, alt, track, gs, vs });

// --------------------------------------------------------------- config.js

test("?map= selects the base map; invalid values are ignored", async () => {
  const { CONFIG, applyUrlOverrides, MAP_TYPES } = await load("config.js");
  assert.deepEqual(MAP_TYPES, ["satellite", "street"]);
  assert.match(CONFIG.streetTiles[0], /\{z\}\/\{x\}\/\{y\}/);

  applyUrlOverrides("?map=street");
  assert.equal(CONFIG.mapType, "street");
  applyUrlOverrides("?map=bogus");
  assert.equal(CONFIG.mapType, "street"); // unchanged
  applyUrlOverrides("?map=satellite");
  assert.equal(CONFIG.mapType, "satellite");
});

// ---------------------------------------------------------------- track.js

test("sampleTrack holds the first position before the first report", async () => {
  const { sampleTrack } = await load("track.js");
  const p = sampleTrack([snap(1000, 10, 20, 500, 90)], 0);
  assert.deepEqual(p, { lat: 10, lng: 20, altFt: 500, heading: 90 });
});

test("sampleTrack interpolates between two reports", async () => {
  const { sampleTrack } = await load("track.js");
  const history = [snap(0, 10, 20, 1000, 0), snap(10000, 12, 24, 2000, 90)];
  const p = sampleTrack(history, 2500);
  assert.equal(p.lat, 10.5);
  assert.equal(p.lng, 21);
  assert.equal(p.altFt, 1250);
  assert.equal(p.heading, 22.5);
});

test("sampleTrack turns the short way round through north", async () => {
  const { sampleTrack } = await load("track.js");
  const history = [snap(0, 0, 0, 0, 350), snap(1000, 0, 0, 0, 10)];
  assert.equal(Math.round(sampleTrack(history, 500).heading), 0);
});

test("sampleTrack dead-reckons after the newest report, then stops", async () => {
  const { sampleTrack } = await load("track.js");
  const { CONFIG } = await load("config.js");

  // 360 kt due east on the equator for 10 s = 1852 m ~ 0.01664 degrees
  const history = [snap(0, 0, 0, 1000, 90, 360, 600)];
  const p = sampleTrack(history, 10000);
  assert.ok(Math.abs(p.lat) < 1e-9);
  assert.ok(Math.abs(p.lng - 1852 / 111320) < 1e-6, `lng ${p.lng}`);
  assert.equal(Math.round(p.altFt), 1100);   // +600 ft/min for 10 s

  // never extrapolates past maxExtrapolateMs
  const far = sampleTrack(history, CONFIG.maxExtrapolateMs * 10);
  const cap = sampleTrack(history, CONFIG.maxExtrapolateMs);
  assert.deepEqual(far, cap);
});

test("sampleTrack never extrapolates below ground level", async () => {
  const { sampleTrack } = await load("track.js");
  const p = sampleTrack([snap(0, 0, 0, 100, 0, 100, -3000)], 5000);
  assert.equal(p.altFt, 0);
});

// -------------------------------------------------------- aircraft-types.js

test("chooseModel: exact file, known relative, default, first available", async () => {
  const { chooseModel } = await load("aircraft-types.js");
  const have = new Set(["a320", "b738", "heli", "e170"]);

  assert.deepEqual(chooseModel("A320", have), { key: "a320", exact: true });
  assert.deepEqual(chooseModel("b38m", have), { key: "b738", exact: true });     // 737 MAX 8
  assert.deepEqual(chooseModel("E75L", have), { key: "e170", exact: true });
  assert.deepEqual(chooseModel("EC35", have), { key: "heli", exact: true });
  assert.deepEqual(chooseModel("ZZZZ", have), { key: "a320", exact: false });    // default
  assert.deepEqual(chooseModel(null, have), { key: "a320", exact: false });
  assert.deepEqual(chooseModel("A20N", new Set(["b738", "e170"])), { key: "b738", exact: false });
  assert.equal(chooseModel("A320", new Set()), null);
});

test("every model named in TYPE_TO_MODEL exists in models/", async () => {
  const { TYPE_TO_MODEL } = await load("aircraft-types.js");
  const files = new Set(
    fs.readdirSync(path.join(ROOT, "models"))
      .filter((f) => /\.(glb|gltf)$/.test(f))
      .map((f) => f.replace(/\.(glb|gltf)$/, ""))
  );

  for (const [type, model] of Object.entries(TYPE_TO_MODEL)) {
    assert.ok(files.has(model), `${type} -> ${model}: no such model file`);
  }
});

test("every model has a converted glTF 2.0 file", () => {
  const converted = new Set(
    fs.readdirSync(path.join(ROOT, "models", "gltf2")).map((f) => f.replace(".glb", ""))
  );
  const sources = fs.readdirSync(path.join(ROOT, "models"))
    .filter((f) => /\.(glb|gltf)$/.test(f))
    .map((f) => f.replace(/\.(glb|gltf)$/, ""))
    .filter((k) => k !== "millennium_falcon");

  for (const key of sources) assert.ok(converted.has(key), `${key} not converted`);
});

// ------------------------------------------------------------------ feed.js

test("applyAircraftUpdate builds records and de-duplicates reports", async () => {
  const { applyAircraftUpdate } = await load("feed.js");
  const { aircraftStore } = await load("state.js");
  aircraftStore.clear();

  const nowSec = Date.now() / 1000;
  const aircraft = (over = {}) => ({
    id: "x1", callsign: "ba117", flightNumber: "BA117", registration: "G-ABCD",
    airline: "BAW", type: "B772", origin: "LHR", destination: "JFK",
    lat: 51.4, lon: -0.4, track: 270, altFt: 3000, groundSpeedKt: 250,
    verticalSpeedFpm: 1500, onGround: false, time: nowSec - 4, ...over
  });

  applyAircraftUpdate({ fetchedAt: nowSec, aircraft: [aircraft()] });

  const record = aircraftStore.get("x1");
  assert.equal(record.callsign, "BA117");
  assert.ok(record.searchText.includes("LHR") && record.searchText.includes("JFK"));
  assert.equal(record.history.length, 1);

  // report is 4 s old, so its timestamp must be ~4 s before "now"
  const age = Date.now() - record.history[0].ts;
  assert.ok(age >= 3900 && age < 4500, `age ${age}`);
  assert.equal(record.history[0].gs, 250);
  assert.equal(record.history[0].vs, 1500);

  // same report again -> not stored twice
  applyAircraftUpdate({ fetchedAt: nowSec, aircraft: [aircraft()] });
  assert.equal(record.history.length, 1);

  // a newer, moved report is appended
  applyAircraftUpdate({
    fetchedAt: nowSec + 10,
    aircraft: [aircraft({ time: nowSec + 8, lat: 51.41 })]
  });
  assert.equal(record.history.length, 2);

  // history is capped
  for (let i = 0; i < 30; i++) {
    applyAircraftUpdate({
      fetchedAt: nowSec + 20 + i * 5,
      aircraft: [aircraft({ time: nowSec + 20 + i * 5, lat: 52 + i / 100 })]
    });
  }
  assert.ok(record.history.length <= 12);
});

test("currentSearchArea: normal mode uses the config, follow mode uses the plane", async () => {
  const { currentSearchArea, MIN_FOLLOW_RADIUS_NM } = await load("feed.js");
  const { CONFIG } = await load("config.js");
  const { aircraftStore, state } = await load("state.js");
  aircraftStore.clear();

  CONFIG.center = [39.15, 21.68];
  CONFIG.radiusNm = 60;

  assert.deepEqual(currentSearchArea(), { lat: 21.68, lng: 39.15, radiusNm: 60, following: false });

  // following a plane: the API call is made from its LAST KNOWN position
  aircraftStore.set("p1", {
    id: "p1",
    history: [snap(1000, 24.0, 40.0, 30000, 90), snap(2000, 24.5, 41.5, 30000, 90)]
  });
  state.followId = "p1";

  assert.deepEqual(currentSearchArea(), { lat: 24.5, lng: 41.5, radiusNm: 60, following: true });
  assert.deepEqual(CONFIG.center, [41.5, 24.5], "the config follows the plane too");

  // the search circle never gets too small to catch a fast plane
  CONFIG.radiusNm = 5;
  assert.equal(currentSearchArea().radiusNm, MIN_FOLLOW_RADIUS_NM);
  CONFIG.radiusNm = 100;
  assert.equal(currentSearchArea().radiusNm, 100);

  // the plane vanished from the store: back to the (last) config centre
  aircraftStore.clear();
  const area = currentSearchArea();
  assert.equal(area.following, false);
  assert.deepEqual([area.lng, area.lat], [41.5, 24.5]);

  state.followId = null;
  CONFIG.radiusNm = 60;
});

test("follow.js: camera maths", async () => {
  const f = await load("follow.js");

  // zoom <-> camera distance are inverses
  const d = f.cameraDistanceM(14, 21.68, 800);
  assert.ok(Math.abs(f.zoomForCameraDistance(d, 21.68, 800) - 14) < 1e-9);
  assert.ok(f.cameraDistanceM(13, 21.68, 800) > d * 1.99, "one zoom level out = twice as far");

  // on the ground or looking straight down: the camera target is the plane itself
  const plane = { lat: 21.68, lng: 39.15 };
  assert.deepEqual(f.followCenter(plane, 0, 90, 70), plane);
  assert.deepEqual(f.followCenter(plane, 5000, 45, 0), plane);

  // looking north at 45 deg, plane 1000 m up: target 1000 m NORTH of the plane
  const north = f.followCenter(plane, 1000, 0, 45);
  assert.ok(Math.abs((north.lat - plane.lat) * 111320 - 1000) < 1);
  assert.equal(north.lng, plane.lng);

  // looking east: target is east of the plane
  const east = f.followCenter(plane, 1000, 90, 45);
  assert.ok(east.lng > plane.lng && Math.abs(east.lat - plane.lat) < 1e-9);

  // angle interpolation takes the short way round north
  assert.equal(f.lerpAngle(350, 10, 0.5), 360);
  assert.equal(f.lerpAngle(10, 350, 0.5), 0);

  // camera angles
  const modes = Object.fromEntries(f.CAMERA_MODES.map((m) => [m.key, m]));
  assert.deepEqual(Object.keys(modes), ["free", "chase", "side", "nose", "top", "orbit"]);
  assert.equal(modes.free.bearing, undefined, "free does not lock the angle");
  assert.equal(modes.chase.bearing(120), 120);
  assert.equal(modes.nose.bearing(120), 300);
  assert.equal(modes.top.pitch, 0);
  assert.ok(modes.orbit.bearing(0, 10, 100) > modes.orbit.bearing(0, 0, 100));
});

test("follow.js: the camera stays the same distance from the plane whatever its altitude", async () => {
  const f = await load("follow.js");

  // Real geometry in a vertical plane. Ground target at (0, 0); the camera looks
  // along the ray from the camera to the target, tilted `pitch` from vertical:
  //   camera = (-G sin p, G cos p)       G = distance camera -> ground target
  //   plane  = (-alt tan p, alt)         (followCenter puts the target alt*tan p ahead of it)
  const distanceToPlane = (followM, altM, pitch) => {
    const G = f.groundDistanceForFollow(followM, altM, pitch);
    const p = (pitch * Math.PI) / 180;
    const camera = [-G * Math.sin(p), G * Math.cos(p)];
    const plane = [-altM * Math.tan(p), altM];
    return Math.hypot(camera[0] - plane[0], camera[1] - plane[1]);
  };

  for (const pitch of [0, 45, 60, 70, 80]) {
    for (const altM of [0, 300, 3000, 12000]) {
      const d = distanceToPlane(2000, altM, pitch);
      assert.ok(Math.abs(d - 2000) < 1e-6, `pitch ${pitch}, alt ${altM}: ${d}`);
    }
  }

  // the camera is always above the plane, even at 12 km altitude with a 70 deg tilt
  const G = f.groundDistanceForFollow(500, 12000, 70);
  assert.ok(G * Math.cos((70 * Math.PI) / 180) > 12000);

  // a climbing plane moves the ground target away, a descending one brings it back
  assert.ok(f.groundDistanceForFollow(1000, 6000, 70) > f.groundDistanceForFollow(1000, 3000, 70));
  assert.equal(f.groundDistanceForFollow(1000, 0, 70), 1000);
});

test("follow.js: reading the user's zoom back as a distance to the plane", async () => {
  const f = await load("follow.js");
  // the inverse of groundDistanceForFollow
  const G = f.groundDistanceForFollow(1800, 5000, 65);
  assert.ok(Math.abs(f.followDistanceFor(G, 5000, 65) - 1800) < 1e-6);
  // climbing while the user does nothing keeps the same distance to the plane
  const zoomAt = (alt) => f.zoomForCameraDistance(f.groundDistanceForFollow(1800, alt, 70), 21.7, 800);
  assert.ok(zoomAt(9000) < zoomAt(1000), "the map zooms out to make room for a higher plane");
  // zooming into the plane stops at a floor
  assert.equal(f.followDistanceFor(50, 0, 70), f.MIN_FOLLOW_DISTANCE_M);

  // a zoom step scales the distance to the plane: one level in = half, at any altitude
  assert.equal(f.followDistanceAfterZoom(4000, 1), 2000);
  assert.equal(f.followDistanceAfterZoom(4000, -1), 8000);
  assert.ok(Math.abs(f.followDistanceAfterZoom(f.followDistanceAfterZoom(4000, 0.7), -0.7) - 4000) < 1e-9);
  assert.equal(f.followDistanceAfterZoom(200, 3), f.MIN_FOLLOW_DISTANCE_M);
  // a very steep tilt does not blow up the maths
  assert.ok(Number.isFinite(f.planeOffsetM(10000, 89.9)));
});

// ------------------------------------------------- dashboard/format.js

test("formatDuration reads like a person would", async () => {
  const { formatDuration } = await load("dashboard/format.js");
  assert.equal(formatDuration(0), "0m");
  assert.equal(formatDuration(20_000), "<1m");
  assert.equal(formatDuration(20_000, { seconds: true }), "20s");
  assert.equal(formatDuration(5 * 60_000), "5m");
  assert.equal(formatDuration(12 * 60_000 + 5_000, { seconds: true }), "12m 05s");
  assert.equal(formatDuration(2 * 3600_000 + 5 * 60_000), "2h 5m");
  assert.equal(formatDuration(26 * 3600_000), "1d 2h");
  assert.equal(formatDuration(-5000), "0m");           // never negative
  assert.equal(formatDuration(NaN), "—");
});

test("clock times are written in the airport's zone, not the viewer's", async () => {
  const { formatClock, formatDay, utcLabel } = await load("dashboard/format.js");
  const ms = Date.UTC(2026, 11, 5, 23, 30);            // Sat 5 Dec 23:30 UTC
  assert.equal(formatClock(ms, 10800), "02:30");       // UTC+3 -> already Sunday
  assert.equal(formatDay(ms, 10800), "Sun 6 Dec");
  assert.equal(formatClock(ms, -18000), "18:30");      // UTC-5
  assert.equal(formatDay(ms, -18000), "Sat 5 Dec");
  assert.equal(formatClock(NaN, 0), "—");

  assert.equal(utcLabel(10800), "UTC+3");
  assert.equal(utcLabel(19800), "UTC+5:30");
  assert.equal(utcLabel(-18000), "UTC-5");
  assert.equal(utcLabel(0), "UTC");
  assert.equal(utcLabel(null), "");
});

test("zonedToEpochMs (dashboard copy) agrees with the server's", async () => {
  const dash = await load("dashboard/format.js");
  const server = require("../lib/flight-logic");
  for (const [d, t, off] of [["2026-12-05", "14:30", 10800], ["2026-03-29", "02:30", 3600], ["2026-12-31", "23:59", -28800]]) {
    assert.equal(dash.zonedToEpochMs(d, t, off), server.zonedToEpochMs(d, t, off));
  }
  assert.equal(dash.zonedToEpochMs("2026-02-30", "10:00", 0), null);
});

test("formatDelay, distance, altitude and speed", async () => {
  const f = await load("dashboard/format.js");
  assert.equal(f.formatDelay(2), "On time");
  assert.equal(f.formatDelay(-3), "On time");
  assert.equal(f.formatDelay(25), "25m late");
  assert.equal(f.formatDelay(-70), "1h 10m early");
  assert.equal(f.formatDelay(null), "");
  assert.equal(f.formatDistance(100), "100 nm (185 km)");
  assert.equal(f.formatDistance(null), "—");
  assert.equal(f.formatAltitude(35000), "FL350");
  assert.equal(f.formatAltitude(12400), "12,400 ft");
  assert.equal(f.formatSpeed(450), "450 kt (833 km/h)");
});

test("describeStatus: the chip for every state of a scheduled flight", async () => {
  const { describeStatus } = await load("dashboard/format.js");
  const now = 1_000_000;
  const flight = (extra) => ({ airport: "JED", trackFromAt: now + 2 * 3600_000 + 30_000, phase: null, phaseLabel: null, ...extra });

  let s = describeStatus(flight({ state: "scheduled" }), now);
  assert.equal(s.label, "Scheduled");
  assert.equal(s.detail, "Tracking starts in 2h 0m");
  assert.equal(s.active, false);

  s = describeStatus(flight({ state: "watching" }), now);
  assert.equal(s.label, "Looking for flight");
  assert.equal(s.active, true);

  s = describeStatus(flight({ state: "watching", phase: "scheduled" }), now);
  assert.equal(s.label, "Found");

  s = describeStatus(flight({ state: "tracking", phase: "en_route", phaseLabel: "On route" }), now);
  assert.deepEqual([s.label, s.tone, s.active], ["On route", "green", true]);

  s = describeStatus(flight({ state: "tracking", phase: "taxi_out", phaseLabel: "Taxiing to the runway" }), now);
  assert.equal(s.tone, "amber");

  assert.deepEqual(
    ["completed", "canceled", "missed"].map((state) => describeStatus(flight({ state }), now).label),
    ["Arrived", "Canceled", "Not found"]
  );
  assert.equal(describeStatus(flight({ state: "completed" }), now).active, false);
});

test("routeCodes uses the best airport codes available", async () => {
  const { routeCodes } = await load("dashboard/format.js");
  assert.deepEqual(routeCodes({ airport: "OEJN", airportInfo: { iata: "JED" }, flight: null }), { from: "JED", to: null });
  assert.deepEqual(routeCodes({ airport: "JED", airportInfo: null, flight: { origin: { iata: "JED" }, destination: { iata: "RUH" } } }), { from: "JED", to: "RUH" });
  assert.deepEqual(routeCodes({ airport: "JED", flight: null }), { from: "JED", to: null });
});

// ------------------------------------------------- tracked.js (map following a scheduled flight)

const trackedView = (extra = {}) => ({
  id: "f_1", name: "Ahmed", flightCode: "SV705", phase: "en_route",
  airportInfo: { iata: "JED", lat: 21.68, lon: 39.16 },
  flight: {
    id: "abc123", number: "SV705", callsign: "SVA705",
    aircraft: { code: "A320", registration: "HZ-ASA" },
    origin: { iata: "JED", lat: 21.68, lon: 39.16 }, destination: { iata: "RUH" }
  },
  live: { lat: 23.3, lon: 42.9, altFt: 35000, speedKt: 450, heading: 60, verticalSpeedFpm: 0, reportedAt: 1_800_000_000_000 },
  ...extra
});

test("trackedCenter prefers the aircraft, then the departure airport", async () => {
  const { trackedCenter } = await load("tracked.js");
  assert.deepEqual(trackedCenter(trackedView()), [42.9, 23.3]);
  assert.deepEqual(trackedCenter(trackedView({ live: null })), [39.16, 21.68]);
  assert.equal(trackedCenter({ live: null, flight: null, airportInfo: null }), null);
});

test("pinnedAircraft turns the tracker's knowledge into a feed entry", async () => {
  const { pinnedAircraft } = await load("tracked.js");
  const ac = pinnedAircraft(trackedView());

  assert.equal(ac.id, "abc123");
  assert.equal(ac.callsign, "SVA705");
  assert.equal(ac.type, "A320");
  assert.equal(ac.registration, "HZ-ASA");
  assert.equal(ac.origin, "JED");
  assert.equal(ac.destination, "RUH");
  assert.equal(ac.lat, 23.3);
  assert.equal(ac.lon, 42.9);
  assert.equal(ac.track, 60);
  assert.equal(ac.altFt, 35000);
  assert.equal(ac.groundSpeedKt, 450);
  assert.equal(ac.onGround, false);
  assert.equal(ac.time, 1_800_000_000);
});

test("pinnedAircraft: a parked plane is on the ground at 0 ft; nothing to pin without id or position", async () => {
  const { pinnedAircraft } = await load("tracked.js");
  const parked = pinnedAircraft(trackedView({ phase: "arrived", live: { lat: 24.9, lon: 46.7, altFt: 12, speedKt: 0, heading: 120, reportedAt: 5000 } }));
  assert.equal(parked.onGround, true);
  assert.equal(parked.altFt, 0);

  assert.equal(pinnedAircraft(trackedView({ live: null })), null);
  assert.equal(pinnedAircraft(trackedView({ flight: { id: null } })), null);
  assert.equal(pinnedAircraft(trackedView({ flight: null })), null);
});

test("needsPin: only when the feed has been silent about the plane for a while", async () => {
  const { needsPin, PIN_AFTER_MS } = await load("tracked.js");
  const { CONFIG } = await load("config.js");
  assert.equal(needsPin(undefined, 1000), true);
  assert.equal(needsPin({ lastSeen: 1000 }, 1000 + PIN_AFTER_MS - 1), false);
  assert.equal(needsPin({ lastSeen: 1000 }, 1000 + PIN_AFTER_MS + 1), true);
  // the stand-in is refreshed long before the layer would drop the plane
  assert.ok(PIN_AFTER_MS + 6000 /* poll interval */ < CONFIG.staleTimeoutMs);
});

test("needsFollow: follow and select the plane once it is on the map, and again if the selection is lost", async () => {
  const { needsFollow } = await load("tracked.js");
  // not on the map yet / no id: nothing to do
  assert.equal(needsFollow({ followId: null, selectedId: null }, "abc", false), false);
  assert.equal(needsFollow({ followId: null, selectedId: null }, null, true), false);
  // on the map, not followed yet
  assert.equal(needsFollow({ followId: null, selectedId: null }, "abc", true), true);
  // followed and selected: leave it alone
  assert.equal(needsFollow({ followId: "abc", selectedId: "abc" }, "abc", true), false);
  // followed, but the plane was dropped as stale and so deselected: select it again
  assert.equal(needsFollow({ followId: "abc", selectedId: null }, "abc", true), true);
});

test("a pinned aircraft goes through the normal feed merge and a later real report wins", async () => {
  const { pinnedAircraft } = await load("tracked.js");
  const { applyAircraftUpdate } = await load("feed.js");
  const { aircraftStore } = await load("state.js");
  aircraftStore.clear();

  const pinned = pinnedAircraft(trackedView({ live: { lat: 23.3, lon: 42.9, altFt: 35000, speedKt: 450, heading: 60, reportedAt: Date.now() - 5000 } }));
  applyAircraftUpdate({ fetchedAt: Date.now() / 1000, aircraft: [pinned] });

  const record = aircraftStore.get("abc123");
  assert.ok(record, "stored");
  assert.equal(record.callsign, "SVA705");
  assert.equal(record.history.length, 1);

  const real = { ...pinned, lat: 23.31, lon: 42.92, time: Math.round(Date.now() / 1000), groundSpeedKt: 452 };
  applyAircraftUpdate({ fetchedAt: Date.now() / 1000, aircraft: [real] });
  assert.equal(aircraftStore.get("abc123").ac.groundSpeedKt, 452);
  assert.equal(aircraftStore.get("abc123").history.length, 2);
  aircraftStore.clear();
});

test("the follow controller can start in a given camera angle", async () => {
  const { CAMERA_MODES } = await load("follow.js");
  assert.ok(CAMERA_MODES.some((m) => m.key === "chase"), "chase exists (tracked mode starts there)");
  assert.equal(CAMERA_MODES.length, 6);
});
