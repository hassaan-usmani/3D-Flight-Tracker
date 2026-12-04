/**
 * Tests for lib/tracker.js and lib/schedule-store.js: `npm test`
 *
 * The tracker is driven with a fake clock and a fake FlightRadar24 (the
 * `bridge`), so whole flights - from "30 minutes before departure" to "parked
 * at the gate" - run in milliseconds and every branch is deterministic.
 */

const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { ScheduleStore } = require("../lib/schedule-store");
const { Tracker } = require("../lib/tracker");

const MIN = 60 * 1000;
const T0 = Date.UTC(2026, 11, 5, 10, 0); // 10:00 UTC

const JED = { iata: "JED", icao: "OEJN", name: "Jeddah King Abdulaziz International Airport", city: "Jeddah", lat: 21.67956, lon: 39.156528, tzOffsetSec: 10800 };
const RUH = { iata: "RUH", icao: "OERK", name: "King Khalid International Airport", city: "Riyadh", lat: 24.957629, lon: 46.698776, tzOffsetSec: 10800 };
const silent = { warn() {}, log() {} };

let dir;
let clock;
let world;
let calls;

/** What the fake FlightRadar24 says right now. Tests change `world`. */
function freshWorld() {
  return {
    board: [],                   // departure board rows
    live: [],                    // /--find-live hits
    details: null,               // /--details answer (or a function)
    error: null                  // Error thrown by every call
  };
}

const bridge = {
  async departures(code, page) {
    calls.push(`departures ${code} ${page}`);
    if (world.error) throw world.error;
    return { airport: JED, page, totalPages: 1, flights: world.board };
  },
  async findLive(code) {
    calls.push(`findLive ${code}`);
    if (world.error) throw world.error;
    return { flights: world.live };
  },
  async details(id) {
    calls.push(`details ${id}`);
    if (world.error) throw world.error;
    return typeof world.details === "function" ? world.details() : world.details;
  },
  async airport() { return JED; }
};

function makeTracker(config = {}, file = path.join(dir, "schedule.json")) {
  const store = new ScheduleStore(file);
  return new Tracker({
    store,
    bridge,
    now: () => clock,
    logger: silent,
    config: { leadMs: 30 * MIN, watchEveryMs: 60e3, liveEveryMs: 20e3, giveUpAfterMs: 4 * 60 * MIN, rateLimitPauseMs: 60e3, ...config }
  });
}

const boardRow = (extra = {}) => ({
  flightNumber: "SV705", codeshare: [], id: null, callsign: null,
  statusText: "Estimated dep 13:00", statusType: "estimated", live: false,
  scheduledDeparture: Math.round((T0 + 40 * MIN) / 1000),
  estimatedDeparture: Math.round((T0 + 40 * MIN) / 1000),
  realDeparture: null,
  scheduledArrival: Math.round((T0 + 40 * MIN + 100 * MIN) / 1000),
  destination: RUH,
  aircraft: { code: "A320", model: "Airbus A320-214", registration: "HZ-ASA" },
  airline: "Saudia",
  ...extra
});

/** A /--details answer. */
function detailsAnswer({ alt = 0, spd = 0, vs = null, stopped = 0, maxSpeed = 0, maxAlt = 0, live = true,
  status = "Estimated", statusType = "estimated", ts = clock, times = {}, lat = 22, lon = 40, flown = 0 } = {}) {
  return {
    id: "abc123",
    position: { lat, lon, altFt: alt, speedKt: spd, heading: 60, ts: Math.round(ts / 1000) },
    trail: { points: 20, maxAltFt: maxAlt, maxSpeedKt: maxSpeed, verticalSpeedFpm: vs, stoppedForSec: stopped, distanceFlownNm: flown },
    statusType, status, live,
    flightNumber: "SV705", callsign: "SVA705",
    aircraft: { code: "A320", model: "Airbus A320-214", registration: "HZ-ASA" },
    airline: { name: "Saudia", iata: "SV", icao: "SVA" },
    origin: JED, destination: RUH,
    times: {
      scheduledDeparture: Math.round((T0 + 40 * MIN) / 1000),
      scheduledArrival: Math.round((T0 + 140 * MIN) / 1000),
      realDeparture: null, realArrival: null, estimatedArrival: null, eta: null,
      ...times
    }
  };
}

const input = { name: "Ahmed", flightCode: "SV705", airport: "JED", departureAt: T0 + 40 * MIN };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-test-"));
  clock = T0;
  world = freshWorld();
  calls = [];
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const phases = (view) => view.events.filter((e) => e.phase).map((e) => e.phase);

/** Move the clock and let the tracker work. */
async function advance(tracker, ms) {
  clock += ms;
  await tracker.tick();
}

// ---------------------------------------------------------------- timing

test("nothing is requested until 30 minutes before departure", async () => {
  const tracker = makeTracker();
  const entry = tracker.add(input, JED);

  await tracker.tick();
  assert.equal(tracker.view(entry.id).state, "scheduled");
  assert.deepEqual(calls, []);

  await advance(tracker, 9 * MIN);     // 10:09, window opens at 10:10
  assert.equal(tracker.view(entry.id).state, "scheduled");
  assert.deepEqual(calls, []);

  await advance(tracker, 1 * MIN);     // 10:10
  const view = tracker.view(entry.id);
  assert.equal(view.state, "watching");
  assert.deepEqual(calls, ["departures JED 1"]);
  assert.equal(view.trackFromAt, T0 + 10 * MIN);
  assert.match(view.events.map((e) => e.text).join("\n"), /Tracking started/);
});

test("a flight added inside the window starts at once", async () => {
  const tracker = makeTracker();
  const entry = tracker.add({ ...input, departureAt: T0 + 5 * MIN }, JED);
  await tracker.tick();
  assert.equal(tracker.view(entry.id).state, "watching");
});

test("the board is only re-checked once per watch interval", async () => {
  const tracker = makeTracker();
  tracker.add({ ...input, departureAt: T0 + 5 * MIN }, JED);

  await tracker.tick();
  await advance(tracker, 20e3);
  await advance(tracker, 20e3);
  assert.equal(calls.length, 1, "no new request within 60 s");

  await advance(tracker, 25e3);
  assert.equal(calls.length, 2);
});

// ---------------------------------------------------------------- finding the flight

test("not on the board: keeps looking and says so once", async () => {
  const tracker = makeTracker();
  const entry = tracker.add({ ...input, departureAt: T0 + 5 * MIN }, JED);

  await tracker.tick();
  await advance(tracker, 61e3);
  await advance(tracker, 61e3);

  const view = tracker.view(entry.id);
  assert.equal(view.state, "watching");
  assert.equal(view.flight, null);
  assert.equal(view.events.filter((e) => /not on the JED departure board/.test(e.text)).length, 1);
});

test("on the board without an aircraft: shown as scheduled, not trackable on the map yet", async () => {
  world.board = [boardRow()];
  const tracker = makeTracker();
  const entry = tracker.add(input, JED);

  await advance(tracker, 10 * MIN);
  const view = tracker.view(entry.id);
  assert.equal(view.state, "watching");
  assert.equal(view.phase, "scheduled");
  assert.equal(view.flight.number, "SV705");
  assert.equal(view.flight.destination.iata, "RUH");
  assert.equal(view.flight.id, null);
  assert.equal(view.mapAvailable, false);
  assert.match(view.events.map((e) => e.text).join("\n"), /Found SV705 to RUH \(Riyadh\)/);
});

test("the other days' flights with the same number are not mistaken for it", async () => {
  const tomorrow = Math.round((T0 + 40 * MIN) / 1000) + 24 * 3600;
  world.board = [boardRow({ id: "wrong", scheduledDeparture: tomorrow, estimatedDeparture: tomorrow })];
  const tracker = makeTracker();
  const entry = tracker.add(input, JED);

  await advance(tracker, 10 * MIN);
  assert.equal(tracker.view(entry.id).flight, null);
  assert.ok(!calls.some((c) => c.startsWith("details")));
});

test("once the aircraft has an id, tracking starts in the same pass", async () => {
  world.board = [boardRow({ id: "abc123" })];
  world.details = () => detailsAnswer({ spd: 0 });
  const tracker = makeTracker();
  const entry = tracker.add(input, JED);

  await advance(tracker, 10 * MIN);
  const view = tracker.view(entry.id);
  assert.equal(view.state, "tracking");
  assert.equal(view.phase, "at_gate");
  assert.equal(view.mapAvailable, true);
  assert.equal(view.flight.id, "abc123");
  assert.deepEqual(calls, ["departures JED 1", "details abc123"]);
});

test("a flight that already left and fell off the board is found among live flights", async () => {
  world.board = [];
  world.live = [{ id: "live1", flightNumber: "SV705", callsign: "SVA705", from: "JED", to: "RUH", type: "A320", registration: "HZ-ASA" }];
  world.details = () => detailsAnswer({ alt: 30000, spd: 440, vs: 0, maxAlt: 30000 });
  const tracker = makeTracker();
  const entry = tracker.add({ ...input, departureAt: T0 - 20 * MIN }, JED);

  await tracker.tick();
  const view = tracker.view(entry.id);
  assert.equal(view.state, "tracking");
  assert.equal(view.flight.id, "live1");
  assert.equal(view.phase, "en_route");
  assert.ok(calls.includes("findLive SV705"));
});

test("live flights that leave from another airport are ignored", async () => {
  world.live = [{ id: "other", flightNumber: "SV705", from: "RUH", to: "JED" }];
  const tracker = makeTracker();
  const entry = tracker.add({ ...input, departureAt: T0 - 20 * MIN }, JED);

  await tracker.tick();
  assert.equal(tracker.view(entry.id).state, "watching");
});

test("gives up a few hours after departure", async () => {
  const tracker = makeTracker({ giveUpAfterMs: 2 * 60 * MIN });
  const entry = tracker.add(input, JED);

  await advance(tracker, 10 * MIN);
  await advance(tracker, 40 * MIN + 2 * 60 * MIN + MIN);
  const view = tracker.view(entry.id);
  assert.equal(view.state, "missed");
  assert.match(view.events.at(-1).text, /Could not find SV705/);

  const before = calls.length;
  await advance(tracker, 10 * MIN);
  assert.equal(calls.length, before, "a missed flight is not polled any more");
});

test("a canceled flight ends the tracking", async () => {
  world.board = [boardRow({ statusText: "Canceled", statusType: "canceled" })];
  const tracker = makeTracker();
  const entry = tracker.add(input, JED);

  await advance(tracker, 10 * MIN);
  const view = tracker.view(entry.id);
  assert.equal(view.state, "canceled");
  assert.equal(view.phase, "canceled");
});

// ---------------------------------------------------------------- following a flight

test("a whole flight: gate, taxi, take-off, climb, cruise, descent, landing, taxi, parked", async () => {
  world.board = [boardRow({ id: "abc123" })];
  const tracker = makeTracker();
  const entry = tracker.add(input, JED);
  const step = async (answer, ms = 20e3) => {
    world.details = () => answer;
    await advance(tracker, ms);
    return tracker.view(entry.id);
  };

  world.details = () => detailsAnswer({});
  await advance(tracker, 10 * MIN);
  assert.equal(tracker.view(entry.id).phase, "at_gate");

  assert.equal((await step(detailsAnswer({ spd: 8, maxSpeed: 8 }))).phase, "taxi_out");
  assert.equal((await step(detailsAnswer({ spd: 120, maxSpeed: 120 }))).phase, "takeoff");
  assert.equal((await step(detailsAnswer({ alt: 3000, spd: 190, vs: 2500, maxSpeed: 190, maxAlt: 3000, times: { realDeparture: clock / 1000 } }))).phase, "climbing");

  // levelling off: the first reading is not enough, the second one is
  const level = detailsAnswer({ alt: 35000, spd: 450, vs: 0, maxAlt: 35000, times: { realDeparture: 1 }, flown: 120 });
  assert.equal((await step(level)).phase, "climbing");
  const cruising = await step(level);
  assert.equal(cruising.phase, "en_route");
  assert.equal(cruising.state, "tracking");
  assert.ok(cruising.metrics.distanceRemainingNm > 0);
  assert.ok(cruising.metrics.progress > 0 && cruising.metrics.progress < 1);

  const down = detailsAnswer({ alt: 9000, spd: 300, vs: -1800, maxAlt: 35000, times: { realDeparture: 1 } });
  await step(down);
  assert.equal((await step(down)).phase, "descending");

  const touchdown = { realDeparture: 1, realArrival: Math.round(clock / 1000) };
  assert.equal((await step(detailsAnswer({ spd: 100, maxAlt: 35000, status: "Landed", statusType: "landed", times: touchdown }))).phase, "landed");
  assert.equal((await step(detailsAnswer({ spd: 12, maxAlt: 35000, maxSpeed: 150, status: "Landed", statusType: "landed", times: touchdown }))).phase, "taxi_in");

  const parked = await step(detailsAnswer({ spd: 0, stopped: 120, maxAlt: 35000, maxSpeed: 150, status: "Landed", statusType: "landed", times: touchdown, lat: RUH.lat, lon: RUH.lon }));
  assert.equal(parked.phase, "arrived");
  assert.equal(parked.state, "completed");
  assert.equal(parked.metrics.progress, 1);
  assert.equal(parked.metrics.distanceRemainingNm, 0);
  assert.equal(parked.metrics.etaSource, "actual");

  assert.deepEqual(phases(parked), [
    "scheduled", "at_gate", "taxi_out", "takeoff", "climbing", "en_route", "descending", "landed", "taxi_in", "arrived"
  ].filter((p) => p !== "scheduled"));

  // the log reads like a story
  const text = parked.events.map((e) => e.text).join("\n");
  assert.match(text, /Taxiing to the runway/);
  assert.match(text, /Climbing through 3,000 ft/);
  assert.match(text, /On route at FL350/);
  assert.match(text, /Descending through 9,000 ft/);
  assert.match(text, /Landed at RUH/);
  assert.match(text, /Arrived: parked at the gate/);

  // and polling stops once the flight is complete
  const before = calls.length;
  await advance(tracker, 5 * MIN);
  assert.equal(calls.length, before);
});

test("live flights are refreshed every 20 seconds, not on every tick", async () => {
  world.board = [boardRow({ id: "abc123" })];
  world.details = () => detailsAnswer({ alt: 35000, spd: 450, vs: 0, maxAlt: 35000 });
  const tracker = makeTracker();
  tracker.add(input, JED);

  await advance(tracker, 10 * MIN);
  const detailCalls = () => calls.filter((c) => c.startsWith("details")).length;
  assert.equal(detailCalls(), 1);

  await advance(tracker, 5e3);
  await advance(tracker, 5e3);
  assert.equal(detailCalls(), 1);
  await advance(tracker, 11e3);
  assert.equal(detailCalls(), 2);
});

test("a flight first seen already taxiing in still logs the landing", async () => {
  world.board = [boardRow({ id: "abc123" })];
  const landedAt = Math.round((T0 + 9 * MIN) / 1000);
  world.details = () => detailsAnswer({
    spd: 14, maxAlt: 35000, maxSpeed: 150, status: "Landed", statusType: "landed",
    times: { realDeparture: 1, realArrival: landedAt }
  });
  const tracker = makeTracker();
  const entry = tracker.add(input, JED);

  await advance(tracker, 10 * MIN);
  const view = tracker.view(entry.id);
  assert.deepEqual(phases(view), ["landed", "taxi_in"]);
  assert.equal(view.events.find((e) => e.phase === "landed").ts, landedAt * 1000, "landing is stamped with the touchdown time");
});

test("a stale report after landing cannot move the phase backwards", async () => {
  world.board = [boardRow({ id: "abc123" })];
  const tracker = makeTracker();
  const entry = tracker.add(input, JED);

  world.details = () => detailsAnswer({ spd: 12, maxAlt: 35000, status: "Landed", statusType: "landed", times: { realArrival: 5 } });
  await advance(tracker, 10 * MIN);
  assert.equal(tracker.view(entry.id).phase, "taxi_in");

  world.details = () => detailsAnswer({ alt: 20000, spd: 400, vs: 0, maxAlt: 35000 });
  await advance(tracker, 30e3);
  assert.equal(tracker.view(entry.id).phase, "taxi_in");
});

test("a landed flight that never reads as parked is completed after the grace period", async () => {
  world.board = [boardRow({ id: "abc123" })];
  const tracker = makeTracker({ completeGraceMs: 10 * MIN });
  const entry = tracker.add(input, JED);

  // the transponder keeps reporting a slow taxi forever
  world.details = () => detailsAnswer({ spd: 5, maxAlt: 35000, status: "Landed", statusType: "landed", times: { realArrival: Math.round(clock / 1000) } });
  await advance(tracker, 10 * MIN);
  assert.equal(tracker.view(entry.id).state, "tracking");

  await advance(tracker, 11 * MIN);
  assert.equal(tracker.view(entry.id).state, "completed");
});

test("a clearly changed arrival estimate is written to the log (in destination time)", async () => {
  world.board = [boardRow({ id: "abc123" })];
  const tracker = makeTracker();
  const entry = tracker.add(input, JED);
  const cruise = (eta) => detailsAnswer({ alt: 35000, spd: 450, vs: 0, maxAlt: 35000, times: { realDeparture: 1, estimatedArrival: eta, eta } });
  const scheduledArrival = Math.round((T0 + 140 * MIN) / 1000);

  world.details = () => cruise(scheduledArrival);
  await advance(tracker, 10 * MIN);
  assert.ok(!tracker.view(entry.id).events.some((e) => /Estimated arrival/.test(e.text)), "the first estimate is not news");

  world.details = () => cruise(scheduledArrival + 5 * 60);           // 5 min: ignored
  await advance(tracker, 20e3);
  assert.ok(!tracker.view(entry.id).events.some((e) => /Estimated arrival/.test(e.text)));

  world.details = () => cruise(scheduledArrival + 25 * 60);          // 25 min late
  await advance(tracker, 20e3);
  const line = tracker.view(entry.id).events.find((e) => /Estimated arrival/.test(e.text));
  assert.ok(line, "estimate change logged");
  // 10:00 UTC + 140 min + 25 min = 12:45 UTC = 15:45 in UTC+3
  assert.match(line.text, /now 15:45 \(25 min later than scheduled\)/);
});

// ---------------------------------------------------------------- failures

test("a rate limit pauses the flight's checks and is shown, then it recovers", async () => {
  const tracker = makeTracker({ rateLimitPauseMs: 90e3 });
  const entry = tracker.add({ ...input, departureAt: T0 + 5 * MIN }, JED);

  const limited = new Error("429");
  limited.name = "RateLimitedError";
  world.error = limited;
  await tracker.tick();
  assert.equal(calls.length, 1);
  assert.match(tracker.view(entry.id).lastError.message, /rate limiting/);

  await advance(tracker, 61e3);                 // still inside the 90 s pause
  assert.equal(calls.length, 1);

  world.error = null;
  world.board = [boardRow({ id: null })];
  await advance(tracker, 40e3);
  assert.equal(calls.length, 2);
  assert.equal(tracker.view(entry.id).lastError, null);
  assert.equal(tracker.view(entry.id).phase, "scheduled");
});

test("an upstream failure is recorded and retried", async () => {
  const tracker = makeTracker();
  const entry = tracker.add({ ...input, departureAt: T0 + 5 * MIN }, JED);

  world.error = new Error("boom");
  await tracker.tick();
  assert.equal(tracker.view(entry.id).lastError.message, "boom");
  assert.equal(tracker.view(entry.id).state, "watching");

  world.error = null;
  await advance(tracker, 61e3);
  assert.equal(tracker.view(entry.id).lastError, null);
});

test("one failing flight does not stop the others", async () => {
  const tracker = makeTracker();
  tracker.add({ ...input, departureAt: T0 + 5 * MIN }, JED);
  const second = tracker.add({ ...input, flightCode: "SV999", departureAt: T0 + 6 * MIN }, JED);

  world.board = [boardRow({ flightNumber: "SV999", id: null })];
  await tracker.tick();
  assert.equal(tracker.view(second.id).phase, "scheduled");
});

test("overlapping ticks are ignored", async () => {
  const tracker = makeTracker();
  tracker.add({ ...input, departureAt: T0 + 5 * MIN }, JED);
  await Promise.all([tracker.tick(), tracker.tick(), tracker.tick()]);
  assert.equal(calls.length, 1);
});

// ---------------------------------------------------------------- persistence

test("the schedule and its log survive a restart", async () => {
  world.board = [boardRow({ id: "abc123" })];
  world.details = () => detailsAnswer({ alt: 35000, spd: 450, vs: 0, maxAlt: 35000, times: { realDeparture: 1 } });

  const file = path.join(dir, "persist.json");
  const first = makeTracker({}, file);
  const entry = first.add(input, JED);
  await advance(first, 10 * MIN);
  assert.equal(first.view(entry.id).state, "tracking");
  const logLength = first.view(entry.id).events.length;

  // "restart": a new store and tracker read the same file
  const second = makeTracker({}, file);
  const view = second.view(entry.id);
  assert.equal(view.state, "tracking");
  assert.equal(view.name, "Ahmed");
  assert.equal(view.flight.id, "abc123");
  assert.equal(view.events.length, logLength);

  // and it carries on from where it was
  world.details = () => detailsAnswer({ alt: 20000, spd: 400, vs: 0, maxAlt: 35000, times: { realDeparture: 1 } });
  await advance(second, 30e3);
  assert.ok(second.view(entry.id).live.altFt === 20000);
});

test("removing a flight deletes it for good", async () => {
  const file = path.join(dir, "remove.json");
  const tracker = makeTracker({}, file);
  const entry = tracker.add(input, JED);

  assert.equal(tracker.remove(entry.id), true);
  assert.equal(tracker.remove(entry.id), false);
  assert.equal(tracker.view(entry.id), null);
  assert.equal(makeTracker({}, file).list().length, 0);
});

test("list() is sorted by departure time", () => {
  const tracker = makeTracker();
  tracker.add({ ...input, name: "Late", departureAt: T0 + 5 * 3600e3 }, JED);
  tracker.add({ ...input, name: "Early", departureAt: T0 + 1 * 3600e3 }, JED);
  assert.deepEqual(tracker.list().map((f) => f.name), ["Early", "Late"]);
});

test("a corrupt schedule file is set aside instead of crashing", () => {
  const file = path.join(dir, "broken.json");
  fs.writeFileSync(file, "{ this is not json");
  const store = new ScheduleStore(file);

  assert.equal(store.all().length, 0);
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith("broken.json.corrupt-")));
  store.add({ id: "x", name: "ok" });                       // and it is usable afterwards
  assert.equal(new ScheduleStore(file).all().length, 1);
});

test("the store creates its folder and never leaves a temp file behind", () => {
  const file = path.join(dir, "nested", "deeper", "schedule.json");
  const store = new ScheduleStore(file);
  store.add({ id: "a" });
  assert.ok(fs.existsSync(file));
  assert.ok(!fs.existsSync(`${file}.tmp`));
});

test("the public view does not leak internals", () => {
  const tracker = makeTracker();
  const entry = tracker.add(input, JED);
  const view = tracker.view(entry.id);
  for (const secret of ["nextCheckAt", "pending", "foundLogged", "notListedLogged", "loggedEtaMs"]) {
    assert.ok(!(secret in view), secret);
  }
});
