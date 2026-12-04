/**
 * Server tests: `npm test`
 *
 * Starts the real server.js on a spare port, but with a FAKE Python
 * interpreter (test/fixtures/fake-python.sh) so no network access to
 * FlightRadar24 is needed and every scenario (success, failure, HTTP 429)
 * is deterministic.
 */

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tiny-airspace-"));
const MODE_FILE = path.join(tmp, "mode");
const COUNT_FILE = path.join(tmp, "count");
const SCENARIO_FILE = path.join(tmp, "scenario");
const SCHEDULE_FILE = path.join(tmp, "data", "schedule.json");

let server;

const setMode = (mode) => fs.writeFileSync(MODE_FILE, mode);
const upstreamCalls = () =>
  fs.existsSync(COUNT_FILE)
    ? fs.readFileSync(COUNT_FILE, "utf8").split("\n").filter(Boolean).length
    : 0;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function spawnServer() {
  return spawn("node", ["server.js"], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      PORT: String(PORT),
      TA_SKIP_PREFLIGHT: "1",            // the start-up check would count as an upstream call
      FR_PYTHON: path.join(__dirname, "fixtures", "fake-python.sh"),
      FAKE_MODE_FILE: MODE_FILE,
      FAKE_COUNT_FILE: COUNT_FILE,
      FAKE_SCENARIO_FILE: SCENARIO_FILE,
      SCHEDULE_FILE,
      POLL_SECONDS: "2",                 // cache TTL becomes 1 s
      RATE_LIMIT_COOLDOWN_SECONDS: "3",
      TRACK_WATCH_SECONDS: "0.3",        // flight tracker: check quickly
      TRACK_LIVE_SECONDS: "0.3",
      TRACK_TICK_SECONDS: "0.2"
    },
    stdio: "ignore"
  });
}

async function waitForServer() {
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(`${BASE}/api/config`);
      return;
    } catch (_) {
      await sleep(100);
    }
  }
  throw new Error("server did not start");
}

before(async () => {
  setMode("ok");
  server = spawnServer();
  await waitForServer();
});

after(() => {
  server.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("/api/config exposes the poll interval", async () => {
  const body = await (await fetch(`${BASE}/api/config`)).json();
  assert.equal(body.pollIntervalMs, 2000);
});

test("/api/models lists the converted models", async () => {
  const keys = await (await fetch(`${BASE}/api/models`)).json();
  assert.ok(Array.isArray(keys) && keys.length > 0, "no models; run npm run convert-models");
  assert.ok(keys.includes("a320"));
  assert.ok(!keys.includes("millennium_falcon"));
});

test("static files: app is public, source files are not", async () => {
  for (const url of [
    "/", "/map.html", "/style.css", "/dashboard.css",
    "/js/main.js", "/js/follow.js", "/js/tracked.js", "/js/dashboard/dashboard.js", "/js/dashboard/format.js",
    "/models/a320.glb"
  ]) {
    assert.equal((await fetch(BASE + url)).status, 200, url);
  }
  for (const url of [
    "/server.js", "/package.json", "/flight_bridge.py", "/.venv/pyvenv.cfg",
    "/lib/tracker.js", "/lib/schedule-store.js", "/data/schedule.json", "/test/server.test.js"
  ]) {
    assert.equal((await fetch(BASE + url)).status, 404, url);
  }

  // "/" is the dashboard, "/map.html" the map
  assert.match(await (await fetch(`${BASE}/`)).text(), /Track a flight/);
  assert.match(await (await fetch(`${BASE}/map.html`)).text(), /id="map"/);
});

test("/api/aircraft validates its parameters", async () => {
  for (const query of [
    "",
    "lat=abc&lon=0",
    "lat=91&lon=0",
    "lat=0&lon=181",
    "lat=0&lon=0&dist=0",
    "lat=0&lon=0&dist=251"
  ]) {
    const response = await fetch(`${BASE}/api/aircraft?${query}`);
    assert.equal(response.status, 400, query);
  }
  assert.equal(upstreamCalls(), 0, "invalid requests must not reach upstream");
});

test("/api/aircraft returns data and shares one upstream call", async () => {
  const url = `${BASE}/api/aircraft?lat=51.47&lon=-0.45&dist=25`;

  const [a, b] = await Promise.all([fetch(url), fetch(url)]);
  assert.equal(a.status, 200);

  const body = await a.json();
  assert.equal(body.source, "flightradar24");
  assert.equal(body.stale, false);
  assert.equal(body.aircraft.length, 1);
  assert.equal(body.aircraft[0].type, "A320");
  assert.equal((await b.json()).aircraft.length, 1);

  await fetch(url); // still inside the cache window
  assert.equal(upstreamCalls(), 1, "concurrent + repeated requests must share one call");
});

test("large radius: exact inner area + wide outer area, merged by id", async () => {
  const callsBefore = upstreamCalls();
  const url = `${BASE}/api/aircraft?lat=33.6367&lon=-84.4279&dist=200`;

  const response = await fetch(url);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.aircraft.length, 1, "same plane in both answers appears once");

  const lines = fs.readFileSync(COUNT_FILE, "utf8").split("\n").filter(Boolean).slice(callsBefore);
  assert.equal(lines.length, 2, "one inner + one wide request");
  assert.ok(lines.some((l) => l.includes("--radius-nm 60")), "inner request is capped at the precise radius");
  assert.ok(lines.some((l) => l.includes("--radius-nm 200")), "wide request uses the requested radius");

  // 1 s later the inner area is refreshed, the wide one (2 s poll -> 3 s TTL) is not.
  await sleep(1200);
  await fetch(url);
  const after = fs.readFileSync(COUNT_FILE, "utf8").split("\n").filter(Boolean).slice(callsBefore + 2);
  assert.equal(after.length, 1);
  assert.ok(after[0].includes("--radius-nm 60"));
});

test("/api/flight/:id validates the id and returns details", async () => {
  assert.equal((await fetch(`${BASE}/api/flight/not-hex!`)).status, 400);
  assert.equal((await fetch(`${BASE}/api/flight/zz`)).status, 400);

  const before = upstreamCalls();
  const response = await fetch(`${BASE}/api/flight/abc123`);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).aircraft.model, "Airbus A320");

  await fetch(`${BASE}/api/flight/abc123`); // cached for 60 s
  assert.equal(upstreamCalls(), before + 1);
});

test("/api/airport/:code validates, looks up, caches and reports unknown codes", async () => {
  for (const code of ["ab", "toolong", "a-b"]) {
    assert.equal((await fetch(`${BASE}/api/airport/${code}`)).status, 400, code);
  }

  const before = upstreamCalls();
  const response = await fetch(`${BASE}/api/airport/jed`); // case-insensitive
  assert.equal(response.status, 200);
  const airport = await response.json();
  assert.equal(airport.iata, "JED");
  assert.ok(Math.abs(airport.lat - 21.68) < 0.01);
  assert.ok(Math.abs(airport.lon - 39.16) < 0.01);

  await fetch(`${BASE}/api/airport/JED`); // airports are cached
  assert.equal(upstreamCalls(), before + 1);
  assert.ok(fs.readFileSync(COUNT_FILE, "utf8").includes("--airport JED"));

  const unknown = await fetch(`${BASE}/api/airport/NOPE`);
  assert.equal(unknown.status, 404);
  assert.match((await unknown.json()).details, /NOPE/);
});

test("upstream failure falls back to the last good data (stale)", async () => {
  const url = `${BASE}/api/aircraft?lat=51.47&lon=-0.45&dist=25`;

  await sleep(1200);          // let the 1 s cache expire
  setMode("fail");

  const response = await fetch(url);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.stale, true);
  assert.equal(body.aircraft.length, 1);

  // A location with no cached data has nothing to fall back to
  const other = await fetch(`${BASE}/api/aircraft?lat=10&lon=10&dist=25`);
  assert.equal(other.status, 502);
});

test("HTTP 429 from FlightRadar24 starts a cool-down with no further calls", async () => {
  setMode("ratelimit");

  const first = await fetch(`${BASE}/api/aircraft?lat=20&lon=20&dist=25`);
  assert.equal(first.status, 429);
  assert.ok(first.headers.get("retry-after"));

  const callsAfterFirst = upstreamCalls();

  // During the cool-down nothing may reach upstream, even for other places
  // and even after the mode is "fixed" - and the cached place stays served.
  setMode("ok");
  const second = await fetch(`${BASE}/api/aircraft?lat=30&lon=30&dist=25`);
  assert.equal(second.status, 429);
  const stale = await fetch(`${BASE}/api/aircraft?lat=51.47&lon=-0.45&dist=25`);
  assert.equal(stale.status, 200);
  assert.equal((await stale.json()).stale, true);
  assert.equal(upstreamCalls(), callsAfterFirst);

  // After the cool-down it works again
  await sleep(3200);
  const recovered = await fetch(`${BASE}/api/aircraft?lat=30&lon=30&dist=25`);
  assert.equal(recovered.status, 200);
});

// ---------------------------------------------------------------------------
// Scheduled flights + flight tracker
// ---------------------------------------------------------------------------

const post = (body, raw = false) =>
  fetch(`${BASE}/api/schedule`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: raw ? body : JSON.stringify(body)
  });

const goodFlight = (overrides = {}) => ({
  name: "Ahmed",
  flightCode: "sv 705",
  airport: "jed",
  departureAt: Date.now() + 10 * 60 * 1000,   // inside the 30 minute window
  ...overrides
});

async function waitFor(check, what, timeoutMs = 6000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await check();
    if (last) return last;
    await sleep(100);
  }
  throw new Error(`timed out waiting for: ${what}`);
}

const getFlight = async (id) => (await fetch(`${BASE}/api/schedule/${id}`)).json();

test("POST /api/schedule validates the form", async () => {
  const bad = [
    [{}, /name/],
    [goodFlight({ name: "" }), /name/],
    [goodFlight({ flightCode: "ABCDEFGH" }), /flight code/],
    [goodFlight({ flightCode: "XKQ7ZW" }), /flight code/],          // a PNR is not a flight number
    [goodFlight({ airport: "X" }), /airport/],
    [goodFlight({ departureAt: "tomorrow" }), /date and time/],
    [goodFlight({ departureAt: Date.now() - 48 * 3600e3 }), /past/],
    [goodFlight({ departureAt: Date.now() + 500 * 24 * 3600e3 }), /year/]
  ];
  for (const [body, message] of bad) {
    const response = await post(body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.match((await response.json()).error, message);
  }

  assert.equal((await post("{not json", true)).status, 400);
  assert.equal((await post(JSON.stringify({ name: "x".repeat(10000) }), true)).status, 413);
  const noType = await fetch(`${BASE}/api/schedule`, { method: "POST", body: JSON.stringify(goodFlight()) });
  assert.equal(noType.status, 400, "a body without a JSON content type is refused");

  assert.deepEqual((await (await fetch(`${BASE}/api/schedule`)).json()).flights, []);
});

test("POST /api/schedule refuses an unknown airport", async () => {
  const response = await post(goodFlight({ airport: "NOPE" }));
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /NOPE.*not found/);
  assert.deepEqual((await (await fetch(`${BASE}/api/schedule`)).json()).flights, []);
});

test("a far-away flight is saved but nothing is requested for it yet", async () => {
  const callsBefore = upstreamCalls();
  const response = await post(goodFlight({ departureAt: Date.now() + 5 * 3600e3 }));
  assert.equal(response.status, 201);

  const flight = await response.json();
  assert.match(flight.id, /^f_[0-9a-f]{12}$/);
  assert.equal(flight.name, "Ahmed");
  assert.equal(flight.flightCode, "SV705");          // normalised
  assert.equal(flight.airport, "JED");
  assert.equal(flight.state, "scheduled");
  assert.equal(flight.airportInfo.tzOffsetSec, 10800);
  assert.equal(flight.mapAvailable, false);
  assert.ok(flight.trackFromAt < flight.departureAt);

  await sleep(700);                                  // several tracker ticks
  assert.equal((await getFlight(flight.id)).state, "scheduled");
  const lines = fs.readFileSync(COUNT_FILE, "utf8").split("\n").filter(Boolean).slice(callsBefore);
  assert.ok(lines.every((l) => l.includes("--airport")), `only the airport lookup: ${lines}`);

  // it is on disk
  const saved = JSON.parse(fs.readFileSync(SCHEDULE_FILE, "utf8"));
  assert.equal(saved.entries.length, 1);

  assert.equal((await fetch(`${BASE}/api/schedule/${flight.id}`, { method: "DELETE" })).status, 204);
  assert.equal((await fetch(`${BASE}/api/schedule/${flight.id}`, { method: "DELETE" })).status, 404);
  assert.equal((await fetch(`${BASE}/api/schedule/${flight.id}`)).status, 404);
  assert.equal(JSON.parse(fs.readFileSync(SCHEDULE_FILE, "utf8")).entries.length, 0);
});

test("flight tracker: looks for the flight 30 min before, follows it, and ends when it is parked", async () => {
  fs.writeFileSync(SCENARIO_FILE, "none");
  const created = await (await post(goodFlight())).json();
  const id = created.id;

  // 1. inside the window and not on the board yet: watching
  const watching = await waitFor(async () => {
    const f = await getFlight(id);
    return f.state === "watching" && f.events.some((e) => /not on the JED departure board/.test(e.text)) && f;
  }, "watching");
  assert.equal(watching.mapAvailable, false);

  // 2. on the board but the aircraft is not live: found, no map yet
  fs.writeFileSync(SCENARIO_FILE, "board");
  const found = await waitFor(async () => {
    const f = await getFlight(id);
    return f.flight && f.phase === "scheduled" && f;
  }, "flight found on the board");
  assert.equal(found.flight.destination.iata, "RUH");
  assert.equal(found.mapAvailable, false);
  assert.equal(found.state, "watching");

  // 3. aircraft at the gate
  fs.writeFileSync(SCENARIO_FILE, "gate");
  await waitFor(async () => (await getFlight(id)).phase === "at_gate", "at the gate");

  // 4. cruising: the map can follow, numbers are there
  fs.writeFileSync(SCENARIO_FILE, "enroute");
  const cruising = await waitFor(async () => {
    const f = await getFlight(id);
    return f.phase === "en_route" && f;
  }, "en route");
  assert.equal(cruising.state, "tracking");
  assert.equal(cruising.mapAvailable, true);
  assert.equal(cruising.flight.id, "abc123");
  assert.equal(cruising.live.altFt, 35000);
  assert.equal(cruising.live.speedKt, 450);
  assert.ok(cruising.metrics.distanceRemainingNm > 0);
  assert.equal(cruising.metrics.etaSource, "flightradar24");
  assert.equal(cruising.phaseLabel, "On route");

  // 5. landed and parked: complete
  fs.writeFileSync(SCENARIO_FILE, "parked");
  const done = await waitFor(async () => {
    const f = await getFlight(id);
    return f.state === "completed" && f;
  }, "completed");
  assert.equal(done.phase, "arrived");
  assert.equal(done.metrics.progress, 1);

  const log = done.events.filter((e) => e.phase).map((e) => e.phase);
  assert.deepEqual(log.slice(0, 1), ["scheduled"]);
  assert.ok(log.includes("at_gate") && log.includes("en_route") && log.includes("landed") && log.at(-1) === "arrived", log.join(","));

  // 6. it is in the list, and completed flights are not polled any more
  const list = (await (await fetch(`${BASE}/api/schedule`)).json()).flights;
  assert.equal(list.length, 1);
  const calls = upstreamCalls();
  await sleep(800);
  assert.equal(upstreamCalls(), calls, "no upstream calls for a completed flight");

  await fetch(`${BASE}/api/schedule/${id}`, { method: "DELETE" });
});

test("the schedule survives a server restart", async () => {
  fs.writeFileSync(SCENARIO_FILE, "none");
  const created = await (await post(goodFlight({ name: "Persisted", departureAt: Date.now() + 5 * 3600e3 }))).json();

  server.kill();
  await new Promise((resolve) => server.once("exit", resolve));
  server = spawnServer();
  await waitForServer();

  const flight = await getFlight(created.id);
  assert.equal(flight.name, "Persisted");
  assert.equal(flight.state, "scheduled");
});
