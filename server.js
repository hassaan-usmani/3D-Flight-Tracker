/**
 * Tiny Airspace - web server
 * ==========================
 *
 * Responsibilities
 *   1. Serve the static frontend: the dashboard (index.html, dashboard.css),
 *      the live map (map.html, style.css), js/, models/, tools/.
 *   2. Provide a small JSON API the frontend polls:
 *        GET /api/config             -> client settings (poll interval)
 *        GET /api/models             -> which 3D model files exist
 *        GET /api/aircraft?lat&lon&dist -> live aircraft around a point
 *        GET /api/flight/:id         -> details for one clicked aircraft
 *        GET /api/airport/:code      -> coordinates of an airport (IATA / ICAO code)
 *        GET    /api/schedule        -> the scheduled flights and their live status
 *        POST   /api/schedule        -> schedule a flight to be tracked
 *        GET    /api/schedule/:id    -> one scheduled flight
 *        DELETE /api/schedule/:id    -> stop tracking / forget a flight
 *   3. Run the flight tracker (lib/tracker.js): 30 minutes before a scheduled
 *      departure it looks for the flight on the airport's departure board and
 *      then follows it until it is parked at the destination.
 *   4. Protect FlightRadar24 from being hammered (that is what causes the
 *      HTTP 429 "Too Many Requests" errors), see "Rate limiting" below.
 *
 * Where the data comes from
 *   FlightRadar24 is reached through the Python package `FlightRadarAPI`.
 *   Node cannot use it directly, so every upstream call runs
 *   `flight_bridge.py` as a child process and parses the JSON it prints.
 *
 * Rate limiting (why you used to see 429s)
 *   - POLL_INTERVAL_MS (10 s) is sent to the browser via /api/config, so the
 *     frontend never polls faster than this.
 *   - Responses are cached for slightly less than one poll interval, so any
 *     number of browser tabs share a single upstream request per interval.
 *   - Identical requests that arrive while one is already running share that
 *     request ("in-flight de-duplication").
 *   - If FlightRadar24 answers 429 / Cloudflare-blocks us, a global cool-down
 *     starts (RATE_LIMIT_COOLDOWN_MS). While it lasts no upstream calls are
 *     made and the last good data is served (flagged `stale: true`).
 *
 * Position precision
 *   FlightRadar24 rounds positions more coarsely the larger the requested
 *   area is (4 decimals ~10 m up to ~65 nm, 3 decimals ~100 m from ~80 nm).
 *   For radii above PRECISE_RADIUS_NM the server therefore makes two requests
 *   (exact inner circle + wide outer circle) and merges them, see getAircraft().
 *
 * Environment variables
 *   PORT          port to listen on                         (default 3000)
 *   FR_PYTHON     python executable to use                  (default .venv or python3)
 *   POLL_SECONDS  seconds between upstream calls            (default 10)
 *   RATE_LIMIT_COOLDOWN_SECONDS  pause after a 429          (default 60)
 *   SCHEDULE_FILE where scheduled flights are saved         (default data/schedule.json)
 *   TRACK_LEAD_MINUTES    start looking this long before departure (default 30)
 *   TRACK_WATCH_SECONDS   departure-board check interval    (default 60)
 *   TRACK_LIVE_SECONDS    live-flight refresh interval      (default 20)
 *   TRACK_TICK_SECONDS    how often the tracker wakes up    (default 5)
 *   TRACK_GIVE_UP_MINUTES keep searching this long after departure (default 240)
 */

const express = require("express");
const path = require("path");
const fs = require("fs");
const { execFile } = require("child_process");
const { ScheduleStore } = require("./lib/schedule-store");
const { Tracker } = require("./lib/tracker");
const { createTtlCache } = require("./lib/ttl-cache");
const { validateScheduleInput } = require("./lib/flight-logic");
const { resolvePython } = require("./lib/python");
const { checkEnvironment } = require("./lib/preflight");

// ------------------------------------------------------------------
// Settings
// ------------------------------------------------------------------

const PORT = Number(process.env.PORT) || 3000;

/** How often the browser asks for fresh aircraft. */
const POLL_INTERVAL_MS = (Number(process.env.POLL_SECONDS) || 10) * 1000;

/** A cached aircraft response is reused for this long (just under a poll). */
const CACHE_TTL_MS = POLL_INTERVAL_MS - 1000;

/** Largest radius for which FlightRadar24 still returns ~10 m exact positions
 *  (measured: 4 decimals at 64 nm, 3 decimals from 80 nm). Kept below that. */
const PRECISE_RADIUS_NM = 60;

/** The wide (low-precision) outer request is refreshed every other poll. */
const WIDE_CACHE_TTL_MS = POLL_INTERVAL_MS * 2 - 1000;

/** Cached flight-detail responses (one per clicked aircraft) live this long. */
const DETAILS_TTL_MS = 60 * 1000;

/** Airports do not move: a looked-up airport is remembered this long. */
const AIRPORT_TTL_MS = 24 * 60 * 60 * 1000;

/** If upstream fails we keep serving the last good aircraft payload this long. */
const STALE_GRACE_MS = 2 * 60 * 1000;

/** No upstream calls at all for this long after a 429 / Cloudflare block. */
const RATE_LIMIT_COOLDOWN_MS =
  (Number(process.env.RATE_LIMIT_COOLDOWN_SECONDS) || 60) * 1000;

/** A bridge run that takes longer than this is killed. */
const BRIDGE_TIMEOUT_MS = 20 * 1000;

/** Largest search radius the API accepts, in nautical miles. */
const MAX_RADIUS_NM = 250;

/** Where the scheduled flights are saved. */
const SCHEDULE_FILE = process.env.SCHEDULE_FILE ||
  path.join(__dirname, "data", "schedule.json");

/** Flight tracker timing (see lib/tracker.js). */
const num = (name, fallback) => (Number(process.env[name]) > 0 ? Number(process.env[name]) : fallback);
const TRACKER_CONFIG = {
  leadMs: num("TRACK_LEAD_MINUTES", 30) * 60 * 1000,
  watchEveryMs: num("TRACK_WATCH_SECONDS", 60) * 1000,
  liveEveryMs: num("TRACK_LIVE_SECONDS", 20) * 1000,
  tickMs: num("TRACK_TICK_SECONDS", 5) * 1000,
  giveUpAfterMs: num("TRACK_GIVE_UP_MINUTES", 240) * 60 * 1000,
  rateLimitPauseMs: RATE_LIMIT_COOLDOWN_MS
};

/** Largest number of flights that can be scheduled. */
const MAX_SCHEDULED = 50;

const ROOT = __dirname;
const BRIDGE_SCRIPT = path.join(ROOT, "flight_bridge.py");
const MODELS_DIR = path.join(ROOT, "models", "gltf2");

// ------------------------------------------------------------------
// Python discovery
// ------------------------------------------------------------------

// The python executable: $FR_PYTHON, else the project's own `.venv`, else the
// one on the PATH (see lib/python.js, shared with the setup scripts).
const PYTHON = resolvePython(ROOT);

// ------------------------------------------------------------------
// Upstream access (Python bridge)
// ------------------------------------------------------------------

/** Error thrown when FlightRadar24 says we are calling too often. */
class RateLimitedError extends Error {
  constructor(message) {
    super(message);
    this.name = "RateLimitedError";
  }
}

/** Error thrown when FlightRadar24 does not know what was asked for. */
class NotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = "NotFoundError";
  }
}

/**
 * Run `flight_bridge.py` with the given arguments and resolve with the parsed
 * JSON it prints. Rejects with RateLimitedError for 429 / Cloudflare blocks
 * and with NotFoundError for unknown airport codes.
 *
 * @param {string[]} args command line arguments for the script
 * @returns {Promise<object>}
 */
function runBridge(args) {
  return new Promise((resolve, reject) => {
    execFile(
      PYTHON,
      [BRIDGE_SCRIPT, ...args],
      { timeout: BRIDGE_TIMEOUT_MS, maxBuffer: 20 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          // The bridge writes {"error": "...", "rateLimited": bool} to stderr.
          let detail = (stderr || "").trim() || error.message;
          let rateLimited = false;
          let notFound = false;
          try {
            const parsed = JSON.parse(stderr);
            detail = parsed.error || detail;
            rateLimited = Boolean(parsed.rateLimited);
            notFound = Boolean(parsed.notFound);
          } catch (_) { /* stderr was not JSON (e.g. Python crashed) */ }

          if (rateLimited) return reject(new RateLimitedError(detail));
          if (notFound) return reject(new NotFoundError(detail));
          return reject(new Error(detail));
        }

        try {
          resolve(JSON.parse(stdout));
        } catch (parseError) {
          reject(new Error(`Bridge returned invalid JSON: ${parseError.message}`));
        }
      }
    );
  });
}

/** Timestamp (ms) until which upstream calls are paused after a 429. */
let rateLimitedUntil = 0;

/** Run the bridge, honouring (and triggering) the global cool-down. */
async function callUpstream(args) {
  const remaining = rateLimitedUntil - Date.now();
  if (remaining > 0) {
    throw new RateLimitedError(
      `FlightRadar24 rate limit cool-down, ${Math.ceil(remaining / 1000)}s left`
    );
  }

  try {
    return await runBridge(args);
  } catch (error) {
    if (error instanceof RateLimitedError) {
      rateLimitedUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
      console.warn(
        `FlightRadar24 rate limited us; pausing upstream calls for ` +
        `${RATE_LIMIT_COOLDOWN_MS / 1000}s`
      );
    }
    throw error;
  }
}

// ------------------------------------------------------------------
// Aircraft cache
// ------------------------------------------------------------------

/**
 * One entry per (rounded lat, lon, radius):
 *   data      last good payload from the bridge
 *   fetchedAt when `data` was fetched (ms)
 *   inflight  Promise of a running request, or null
 * @type {Map<string, {data?: object, fetchedAt?: number, inflight?: Promise|null}>}
 */
const aircraftCache = new Map();

/**
 * Get aircraft around a point.
 *
 * WHY TWO TIERS: FlightRadar24 reduces the precision of every position when
 * the requested area is large. Up to ~65 nm radius positions have 4 decimals
 * (about 10 m); from ~80 nm on they are rounded to 3 decimals (about 100 m)
 * and later to 2. Planes parked at gates would then be drawn on the grass or
 * on top of terminals. So:
 *
 *   - the area within PRECISE_RADIUS_NM of the centre is ALWAYS requested on
 *     its own, which gives exact positions where the map is actually looked at;
 *   - if a bigger radius was asked for, a second wide request adds the planes
 *     further out (their positions are coarser, but far away that is not
 *     visible). That wide request is refreshed less often to limit load, and
 *     the exact positions win whenever a plane is in both answers.
 *
 * @returns {Promise<{data: object, stale: boolean}>} `stale` is true when the
 *   payload is older than the cache TTL because upstream is failing.
 */
async function getAircraft(lat, lon, radiusNm) {
  if (radiusNm <= PRECISE_RADIUS_NM) {
    return getTier(lat, lon, radiusNm, CACHE_TTL_MS);
  }

  const near = await getTier(lat, lon, PRECISE_RADIUS_NM, CACHE_TTL_MS);

  let wide = null;
  try {
    wide = await getTier(lat, lon, radiusNm, WIDE_CACHE_TTL_MS);
  } catch (error) {
    // The exact inner area is more important than the far fringe.
    console.warn(`Wide-area request failed, serving the inner area only: ${error.message}`);
  }
  if (!wide) return near;

  const byId = new Map();
  for (const plane of wide.data.aircraft) byId.set(plane.id, plane);
  for (const plane of near.data.aircraft) byId.set(plane.id, plane); // exact wins

  return {
    data: { ...near.data, bounds: wide.data.bounds, aircraft: [...byId.values()] },
    stale: near.stale || wide.stale
  };
}

/**
 * One cached upstream request for a circle (see getAircraft).
 * @param {number} ttlMs how long a cached answer may be reused
 */
async function getTier(lat, lon, radiusNm, ttlMs) {
  // Round so clients with nearly identical centres share one upstream request.
  const key = `${lat.toFixed(3)},${lon.toFixed(3)},${radiusNm.toFixed(1)}`;
  const entry = aircraftCache.get(key) || {};
  aircraftCache.set(key, entry);

  const age = Date.now() - (entry.fetchedAt || 0);

  if (entry.data && age < ttlMs) {
    return { data: entry.data, stale: false };
  }

  if (!entry.inflight) {
    entry.inflight = callUpstream([
      "--lat", String(lat),
      "--lon", String(lon),
      "--radius-nm", String(radiusNm)
    ])
      .then((data) => {
        entry.data = data;
        entry.fetchedAt = Date.now();
        return data;
      })
      .finally(() => {
        entry.inflight = null;
      });
  }

  try {
    return { data: await entry.inflight, stale: false };
  } catch (error) {
    // Upstream failed: fall back to the last good data if it is not too old.
    if (entry.data && Date.now() - entry.fetchedAt < STALE_GRACE_MS) {
      console.warn(`Upstream failed, serving cached data: ${error.message}`);
      return { data: entry.data, stale: true };
    }
    throw error;
  }
}

// ------------------------------------------------------------------
// Flight-details cache
// ------------------------------------------------------------------

/** flightId -> { data, fetchedAt, inflight } */
const detailsCache = new Map();

/** Details (airline name, airports, times, photo...) for one flight id. */
async function getFlightDetails(flightId) {
  const entry = detailsCache.get(flightId) || {};
  detailsCache.set(flightId, entry);

  if (entry.data && Date.now() - entry.fetchedAt < DETAILS_TTL_MS) {
    return entry.data;
  }

  if (!entry.inflight) {
    entry.inflight = callUpstream(["--details", flightId])
      .then((data) => {
        entry.data = data;
        entry.fetchedAt = Date.now();
        return data;
      })
      .finally(() => {
        entry.inflight = null;
      });
  }

  return entry.inflight;
}

// ------------------------------------------------------------------
// Airport cache
// ------------------------------------------------------------------

/** "JED" -> { data, fetchedAt, inflight }. Unknown codes are not cached. */
const airportCache = new Map();

/** Coordinates and names of one airport (looked up by IATA or ICAO code). */
async function getAirport(code) {
  const entry = airportCache.get(code) || {};
  airportCache.set(code, entry);

  if (entry.data && Date.now() - entry.fetchedAt < AIRPORT_TTL_MS) {
    return entry.data;
  }

  if (!entry.inflight) {
    entry.inflight = callUpstream(["--airport", code])
      .then((data) => {
        entry.data = data;
        entry.fetchedAt = Date.now();
        return data;
      })
      .finally(() => {
        entry.inflight = null;
      });
  }

  try {
    return await entry.inflight;
  } catch (error) {
    if (!entry.data) airportCache.delete(code);
    throw error;
  }
}

// ------------------------------------------------------------------
// Flight tracker
// ------------------------------------------------------------------

const trackerCache = createTtlCache();

/**
 * What the tracker may ask FlightRadar24. Everything goes through
 * `callUpstream` (so the 429 cool-down applies) and answers are shared for
 * a moment, so tracking several flights from one airport costs one request.
 */
const trackerBridge = {
  departures: (code, page) =>
    trackerCache(`dep:${code}:${page}`, TRACKER_CONFIG.watchEveryMs - 1000, () =>
      callUpstream(["--departures", code, "--page", String(page)])),

  findLive: (flightCode) =>
    trackerCache(`live:${flightCode}`, TRACKER_CONFIG.watchEveryMs - 1000, () =>
      callUpstream(["--find-live", flightCode])),

  details: (flightId) =>
    trackerCache(`det:${flightId}`, TRACKER_CONFIG.liveEveryMs - 1000, () =>
      callUpstream(["--details", flightId])),

  airport: (code) => getAirport(code)
};

const scheduleStore = new ScheduleStore(SCHEDULE_FILE);
const tracker = new Tracker({
  store: scheduleStore,
  bridge: trackerBridge,
  config: TRACKER_CONFIG
});

// Forget cache entries nobody has asked for in a while (keeps memory flat).
setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const cache of [aircraftCache, detailsCache]) {
    for (const [key, entry] of cache) {
      if (!entry.inflight && (entry.fetchedAt || 0) < cutoff) cache.delete(key);
    }
  }
}, 60 * 1000).unref();

// ------------------------------------------------------------------
// HTTP server
// ------------------------------------------------------------------

const app = express();

// --- static files: only these are public, never the whole project folder ---

app.get("/", (req, res) => res.sendFile(path.join(ROOT, "index.html")));        // dashboard
app.get("/map.html", (req, res) => res.sendFile(path.join(ROOT, "map.html")));  // live map
app.get("/style.css", (req, res) => res.sendFile(path.join(ROOT, "style.css")));
app.get("/dashboard.css", (req, res) => res.sendFile(path.join(ROOT, "dashboard.css")));
app.use("/js", express.static(path.join(ROOT, "js")));
app.use("/tools", express.static(path.join(ROOT, "tools")));
// glTF 2.0 models produced by `npm run convert-models`
app.use("/models", express.static(MODELS_DIR));

/** Map an error to an HTTP response. */
function sendUpstreamError(res, error, what) {
  if (error instanceof RateLimitedError) {
    res.set("Retry-After", String(Math.ceil(RATE_LIMIT_COOLDOWN_MS / 1000)));
    return res.status(429).json({
      error: "FlightRadar24 is rate limiting us, backing off",
      details: error.message
    });
  }

  console.error(`${what} failed:`, error.message);
  res.status(502).json({ error: `Unable to retrieve ${what}`, details: error.message });
}

/** GET /api/config - settings the browser must follow. */
app.get("/api/config", (req, res) => {
  res.json({ pollIntervalMs: POLL_INTERVAL_MS });
});

/** GET /api/models - model keys available, e.g. ["a320","b738"]. */
app.get("/api/models", (req, res) => {
  let keys = [];
  try {
    keys = fs.readdirSync(MODELS_DIR)
      .filter((file) => file.endsWith(".glb"))
      .map((file) => file.slice(0, -".glb".length))
      .sort();
  } catch (_) { /* folder missing: run `npm run convert-models` */ }

  res.json(keys);
});

/**
 * GET /api/aircraft?lat=51.47&lon=-0.45&dist=25
 * `dist` is the search radius in nautical miles.
 */
app.get("/api/aircraft", async (req, res) => {
  const lat = Number(req.query.lat);
  const lon = Number(req.query.lon);
  const dist = Number(req.query.dist ?? 25);

  if (
    !Number.isFinite(lat) || lat < -90 || lat > 90 ||
    !Number.isFinite(lon) || lon < -180 || lon > 180 ||
    !Number.isFinite(dist) || dist <= 0 || dist > MAX_RADIUS_NM
  ) {
    return res.status(400).json({
      error: `Expected lat in [-90, 90], lon in [-180, 180] and 0 < dist <= ${MAX_RADIUS_NM} (nm)`
    });
  }

  try {
    const { data, stale } = await getAircraft(lat, lon, dist);

    res.set("Cache-Control", "no-store");
    res.json({ ...data, stale, source: "flightradar24" });
  } catch (error) {
    sendUpstreamError(res, error, "aircraft data");
  }
});

/** GET /api/flight/:id - details of one flight (id from /api/aircraft). */
app.get("/api/flight/:id", async (req, res) => {
  const id = req.params.id;

  // FR24 ids are hex strings; reject anything else before it reaches Python.
  if (!/^[0-9a-f]{4,16}$/i.test(id)) {
    return res.status(400).json({ error: "Invalid flight id" });
  }

  try {
    res.set("Cache-Control", "no-store");
    res.json(await getFlightDetails(id));
  } catch (error) {
    sendUpstreamError(res, error, "flight details");
  }
});

/**
 * GET /api/airport/JED - position of an airport from its IATA (3 letters) or
 * ICAO (4 letters) code. 404 if FlightRadar24 does not know the code.
 */
app.get("/api/airport/:code", async (req, res) => {
  const code = req.params.code.toUpperCase();

  // Only plain 3-4 character codes ever reach Python.
  if (!/^[A-Z0-9]{3,4}$/.test(code)) {
    return res.status(400).json({
      error: "Invalid airport code",
      details: "Use a 3-letter IATA (JED) or 4-letter ICAO (OEJN) code."
    });
  }

  try {
    res.set("Cache-Control", "no-store");
    res.json(await getAirport(code));
  } catch (error) {
    if (error instanceof NotFoundError) {
      return res.status(404).json({
        error: "Airport not found",
        details: `No airport found for code "${code}".`
      });
    }
    sendUpstreamError(res, error, "airport data");
  }
});

// ------------------------------------------------------------------
// Scheduled flights
// ------------------------------------------------------------------

/** GET /api/schedule - every scheduled flight with its live status. */
app.get("/api/schedule", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ serverTime: Date.now(), flights: tracker.list() });
});

/** GET /api/schedule/:id - one scheduled flight (the map polls this). */
app.get("/api/schedule/:id", (req, res) => {
  const view = tracker.view(req.params.id);
  if (!view) return res.status(404).json({ error: "Scheduled flight not found" });
  res.set("Cache-Control", "no-store");
  res.json(view);
});

/**
 * POST /api/schedule
 * { name, flightCode, airport, departureAt }   departureAt = unix milliseconds
 *
 * The airport is looked up first: unknown codes are refused with 400, and
 * its name / time zone are stored for display. If FlightRadar24 cannot be
 * reached right now the flight is still saved (the airport is looked up again
 * when tracking starts).
 */
app.post("/api/schedule", express.json({ limit: "4kb" }), async (req, res) => {
  const checked = validateScheduleInput(req.body, Date.now());
  if (!checked.ok) return res.status(400).json({ error: checked.error });

  if (scheduleStore.all().length >= MAX_SCHEDULED) {
    return res.status(400).json({ error: `At most ${MAX_SCHEDULED} flights can be scheduled. Remove one first.` });
  }

  let airportInfo = null;
  try {
    airportInfo = await getAirport(checked.value.airport);
  } catch (error) {
    if (error instanceof NotFoundError) {
      return res.status(400).json({
        error: `Airport "${checked.value.airport}" was not found. Use a 3-letter IATA (JED) or 4-letter ICAO (OEJN) code.`
      });
    }
    console.warn(`Airport lookup for a new schedule failed, saving anyway: ${error.message}`);
  }

  const entry = tracker.add(checked.value, airportInfo);
  tracker.tick(); // starts at once if the departure is already inside the 30 minute window
  res.status(201).json(tracker.view(entry.id));
});

/** DELETE /api/schedule/:id */
app.delete("/api/schedule/:id", (req, res) => {
  if (!tracker.remove(req.params.id)) return res.status(404).json({ error: "Scheduled flight not found" });
  res.status(204).end();
});

// Bad JSON bodies etc. (must come after the routes that use express.json)
app.use((error, req, res, next) => {
  if (error && error.type === "entity.parse.failed") return res.status(400).json({ error: "The request body is not valid JSON." });
  if (error && error.type === "entity.too.large") return res.status(413).json({ error: "The request body is too large." });
  next(error);
});

app.listen(PORT, () => {
  console.log(`Tiny Airspace running at http://localhost:${PORT}`);
  console.log(`Using Python: ${PYTHON}`);
  console.log(`Upstream poll interval: ${POLL_INTERVAL_MS / 1000}s`);
  console.log(`Scheduled flights: ${scheduleStore.all().length} (saved in ${SCHEDULE_FILE})`);
  tracker.start();

  // Say so, in plain words, if something the app needs is missing (Python
  // package, converted models...) instead of failing later with a vague error.
  // Skipped by the tests: it would count as an extra upstream call.
  if (!process.env.TA_SKIP_PREFLIGHT) {
    checkEnvironment({ root: ROOT, python: PYTHON }).then((problems) => {
      for (const problem of problems) {
        console.warn(`\n! ${problem.message}\n  ${problem.fix}`);
      }
    });
  }
});
