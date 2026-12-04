# Tiny Airspace

A live 3D flight tracker with a planner around it.

* **Dashboard** (`/`): schedule a flight you want to follow (for example a family
  member's). About 30 minutes before departure the server starts looking for it
  on the departure airport's board, and from then on shows its phase (taxiing,
  on route, landed...), a live log, time to destination, estimated arrival,
  distance and more.
* **Live map** (`/map.html`): real aircraft from FlightRadar24 drawn as 3D
  airliner models on a satellite map. Click a plane for its details and follow it.
* **Tracked map** (`/map.html?track=<id>`): the live map opened from a scheduled
  flight. It is already following that flight, cannot be unfollowed, and shows
  only the settings that make sense in that mode.

```
Browser                                          Server                                 FlightRadar24
 /           dashboard (js/dashboard/*)  <-HTTP->  server.js                          
 /map.html   map + three.js (js/*)                  |- lib/tracker.js (schedule loop) <-spawns-> flight_bridge.py -> FlightRadarAPI
                                                    |- cache, rate limit, 429 cool-down
                                                    '- data/schedule.json (saved flights)
```

## Quick start

You need **Node.js 18+** and **Python 3.8+** (with the `venv` module) and an
internet connection. Then:

```bash
git clone <this repository's URL>
cd <the folder>
npm run setup      # once: installs everything, converts the 3D models (about a minute)
npm start          # http://localhost:3000
```

`npm run setup` does it all: it installs the Node packages, creates a private
Python environment in `.venv` with the `FlightRadarAPI` package, and converts the
models. It is safe to run again, and it prints what to do if something is
missing (for example "install Python from ...").

Open **http://localhost:3000/** (not the HTML files directly: the pages need the
server's `/api/*` and `/models/*`). Keep the server running: the tracking script
lives in it, so a flight is only tracked while `npm start` is running.

| Command | What it does |
| --- | --- |
| `npm run setup` | One-time setup described above (`--skip-models` skips the model conversion) |
| `npm start` | Starts the server. It also warns at start-up if something is missing |
| `npm run doctor` | Checks Node, Python, the Python package and the models, and tells you the fix for anything wrong |
| `npm test` | The automated tests (107, no internet needed) |
| `npm run convert-models` | Converts the 3D models again (after adding one) |

**Moving to another machine:** clone and run `npm run setup`. Your scheduled
flights live in `data/schedule.json`, which is not in git; copy that file over if
you want to take them with you.

**Platforms:** macOS and Linux are what it was built and tested on. The app
itself should also run on Windows (setup and the server use no shell scripts),
but the automated tests use a small shell script as a stand-in for Python, so
run `npm test` in WSL or Git Bash there. If `python` is not on your PATH, set
`PYTHON` for setup (`PYTHON=C:\Python312\python.exe npm run setup`) and
`FR_PYTHON` for the server.

**Configuration** is by environment variables, all optional (port, poll
interval, tracker timing...): see the "Configuration cheat sheet" below.

Map URL options: `/map.html?lat=21.6796&lon=39.1505&dist=25&zoom=13&pitch=55&size=3`
(centre, search radius in nautical miles, camera, plane size multiplier; add
`&map=street` or `&map=satellite` to pick the base map).

> **No login.** Anyone who can reach the server can read, add and delete
> scheduled flights. It is meant for your own computer or home network: do not
> expose it to the internet as it is.

## The dashboard: scheduling a flight

Fill in the **Track a flight** form:

| Field | Notes |
| --- | --- |
| Passenger name | Free text (up to 60 characters). Shown on the card, the map and the log |
| Flight code | The number on the ticket, e.g. `SV705`, `BA 117`, `EK203` (spaces and case are ignored). See "PNRs" below |
| From airport | IATA (`JED`) or ICAO (`OEJN`) code. As you type, the page looks it up and shows the airport name and its time zone ("Jeddah King Abdulaziz International Airport · Jeddah · UTC+3"). An unknown code is refused |
| Departure date and time | **The time on the ticket, i.e. local time at the departure airport**, not the time on your computer. The page converts it using the airport's UTC offset (shown under the field) and sends the exact instant to the server |

The flight appears under **Your flights**. Click it to see its card: status chip,
route progress bar, the stats, and the flight log. **Open map & follow** opens
the tracked map; it is greyed out until the aircraft has been found. **Remove**
deletes the flight and its log. **Open live map** (top right) opens the normal
map without tracking anything.

### PNRs (booking references)

A PNR / booking reference **cannot be used**. Airlines keep it in their private
reservation systems and FlightRadar24 (a public tracker) has no access to it, so
there is nothing to look it up with. The flight number plus the departure
date, which are printed on every ticket and itinerary, identify the flight; the
form says so.

### What the tracker does

The tracking script (`lib/tracker.js`) runs inside the server and wakes every 5
seconds. Each scheduled flight goes through these states:

```
scheduled --(30 min before departure)--> watching --(aircraft found)--> tracking --> completed
                                              |                              |
                                              '--(4 h after departure)--> missed     '--> canceled
```

1. **scheduled**: nothing is requested from FlightRadar24 yet.
2. **watching** (from 30 minutes before the booked departure): every 60 seconds
   it reads the departure board of the airport (`get_airport_details`, up to 4
   pages) and picks the row with the booked flight number (also as a codeshare
   number or callsign) that is scheduled **closest to the booked time and within
   8 hours of it**, so yesterday's and tomorrow's flights of the same number are
   never mistaken for it. A row has no aircraft id until the plane is live: once
   it has one, tracking begins.
   * **Live fallback.** If the flight is not on the board any more (for example
     you add it after it took off, or the board has scrolled past it), every 20
     seconds the tracker also searches FlightRadar24's live flights for that
     number and accepts a hit only if it departs from the chosen airport.
3. **tracking**: the flight is polled every 20 seconds (`get_flight_details`:
   position, ground speed, altitude, recent trail, scheduled / estimated /
   real times, status). The log and the numbers update from it.
4. **completed**: the aircraft has parked (see below). It is kept for reference
   until you remove it. The map link keeps working.
5. **missed**: the flight never showed up within 4 hours of its booked
   departure. **canceled**: FlightRadar24 reports it as canceled.

If FlightRadar24 answers *HTTP 429* the flight's checks pause for 60 seconds
and the dashboard says so; other errors are logged on the flight and retried.
One failing flight never stops the others. Saved flights survive a server
restart: on start the tracker picks up where it was (a flight whose window
opened while the server was off is found as soon as it starts, and the live
fallback finds it if it is already flying).

### Phases and the log

| Phase | Meaning |
| --- | --- |
| Scheduled | Not live yet |
| At the gate | Aircraft found, standing still before departure |
| Taxiing to the runway | Moving on the ground (>= 3 kt) before take-off |
| Taking off | On the ground at >= 40 kt |
| Climbing / On route / Descending | In the air (more than 100 ft above the ground and >= 60 kt); climbing or descending when the vertical rate is beyond +/-500 ft/min |
| Landed | Touched down, still rolling |
| Taxiing to the gate | Slow on the ground after landing |
| Arrived | Standing still for 90 seconds or more after landing: parked |
| Canceled | Reported canceled |

The phase is worked out from the live position, speed, altitude and the recent
trail. "Above the ground" accounts for airport elevation: within 6 nm of the
departure or arrival airport the airport's elevation counts as ground level, so
a plane on the runway at Riyadh (2,049 ft) or Abha (6,858 ft) is not mistaken
for one in the air. A plane that is on the ground well below the highest point
of its trail counts as landed even if FlightRadar24 has not said "Landed" yet
(its details sometimes freeze for a few minutes at touchdown). The phase
**never goes backwards** (a late report after landing cannot turn
"Landed" back into "On route"). Changes between climbing / on route /
descending must be seen on two polls in a row before they count, so a single
odd reading does not make the log flip-flop. A descent is ragged (step-downs,
short level-offs on the approach), so once the flight is "Descending" it takes
nine level polls in a row (about 3 minutes) to go back to "On route". A "Landed" entry is always written
before "Taxiing to the gate" or "Arrived", even if the flight was first seen
already on the taxiway. Estimated-arrival changes of 10 minutes or more are also
written to the log, in the destination's local time.

The **numbers** next to the log are recomputed on every update: time to
destination (a ticking countdown in the browser), estimated and scheduled
arrival and the delay, departure (actual or expected), distance remaining and
flown, route progress, altitude, speed, vertical speed and aircraft type /
registration. Times on the dashboard are shown at their own airport's local
time (with `UTC+x`); the log's timestamps use the device's time zone (the page
says so).

### Landing, taxiing and parking

When a plane lands, its transponder usually keeps reporting on the taxiway but
FlightRadar24 often **drops it from the area feed** (the lat/lon search) once it
is on the ground or parked, and its details page eventually stops updating. The
tracker handles it so nothing disappears:

* the phase moves Landed -> Taxiing to the gate -> **Arrived** only after the
  aircraft has stood still for 90 seconds (a hold on the taxiway is not "parked");
* the **tracked map keeps the plane drawn and followed**. If the real aircraft
  feed has not mentioned the plane for more than 15 seconds, the map takes its
  last position from the tracker and puts it into the aircraft list itself (a
  "pinned" aircraft) with the same heading, so it stays on screen, parked at its
  stand, with the camera locked on it;
* a landed flight that never reads as parked is completed anyway 45 minutes
  after landing, so the dashboard never shows a flight as "in progress"
  forever.

### Time zones and daylight saving

You type the time at the departure airport; the page asks the server for the
airport's current UTC offset and converts to an exact instant. If the airport
lookup fails the page falls back to your device's time zone and says so.
FlightRadar24 provides only the *current* offset, so if the airport's country
changes its clock (daylight saving) between now and the flight, the conversion
can be an hour off. The tracking window (30 minutes before) and the
matching tolerance (8 hours) are generous enough that the flight is still found.

## The live map

| Action | What happens |
| --- | --- |
| Click a plane | Orange ring + info card: callsign, flight number, airline, **from -> to** (code, airport, city), status, **altitude**, ground speed, vertical speed, heading, **aircraft type** (full name + code), registration, departure/arrival time, squawk, ICAO hex, position, age of the last report, which 3D model is used, and a photo of the aircraft when available |
| Click empty map / `Esc` / x | Closes the card (and ends following) |
| Info card `-` button, or the **i** button in the top-right column | Minimises / restores the info card. The **i** button is greyed out while no plane is selected |
| *Follow* (info card) | The camera locks onto the plane and the **aircraft search is made from the plane's last known position** (radius = *Range*, at least 15 nm) instead of the settings location. Zooming still works (wheel, pinch, +/-), panning is off |
| **Camera** buttons (in *Settings*, only while following) | **Free** (rotate / tilt yourself), **Chase** (behind), **Side**, **Nose** (in front), **Top** (straight down), **Orbit** (slow circle). Every angle except Free locks bearing and tilt. **Zoom is the distance from the camera to the plane**: it stays the same while the plane climbs or descends (the map zooms itself to make room), each zoom step halves or doubles that distance, and you cannot zoom closer than 120 m |
| **Flight bar** (bottom, only while following) | Callsign / flight number and phase on the left, then **Speed**, **Departure**, **Arrival** (scheduled), **Est. arrival**, and a **Stop following** button. `Esc` or clicking the empty map also stop following; the search stays where the plane was |
| *Settings* panel `-` button, or the gear button in the top-right column | Minimises / restores the Settings panel |
| *Location: airport code* | Type an IATA (`JED`, `ATL`) or ICAO (`OEJN`) code and press *Go*: the server looks it up, then the map flies there and `CONFIG.center` is updated, so the next aircraft request is made from the airport |
| *Location: Lat / Lon* | Same, from raw coordinates |
| *Location: Range* slider | Search radius in nautical miles (5-250), written to `CONFIG.radiusNm`. Above 60 nm the server makes an extra, coarser request for the outer ring (see "Position precision") |
| Location while following | The airport / coordinate boxes and the range slider are disabled (the search is made from the plane) |
| Filter box | Shows only planes whose callsign, flight number, registration, airline code, type or origin/destination code contains the text (`BAW`, `A320`, `LHR`...) |
| *Plane size* slider | Multiplies the model size. **x1 = true scale**; the default x4 keeps planes visible when zoomed out |
| *Map: Street / Satellite* | Switches the base map instantly. The choice is remembered in the browser (`localStorage`); `?map=street` or `?map=satellite` overrides it |
| *Show place names* | Overlay of place names / borders on the satellite imagery (only shown for Satellite) |
| Exit button (top of the right-hand column) | Back to the dashboard |
| Mouse | Drag = pan, right-drag / ctrl-drag = rotate and tilt, wheel = zoom |

### Tracked map (`/map.html?track=<id>`)

Opened with **Open map & follow** on a scheduled flight. It is the normal map
with these differences:

| | Normal map | Tracked map |
| --- | --- | --- |
| Following | Start / stop yourself | Starts by itself as soon as the aircraft is on the feed (in the **Chase** camera) and **cannot be stopped**: no *Stop following* button, no *Follow* / close buttons on the card, `Esc` and clicking the map do nothing |
| Settings card and info card | Open | **Closed** at the start (open them with the gear and **i** buttons) |
| Location (airport / lat / lon), range, filter | Available | **Hidden** |
| Camera angles | While following | Always (it is always following) |
| Plane size, map type, place names, zoom, rotate | Available | Available |
| Other planes | Clickable | Not clickable; only the tracked plane opens its card |
| Flight bar | Speed, times, *Stop following* | Same numbers, taken from the tracker (so they include its delay estimate), with the passenger name and phase, and **no** stop button |
| Exit | Button -> dashboard | Button -> dashboard |

For a finished flight the dashboard button reads **Open map at the airport**
and the map shows the parked aircraft. The map polls `/api/schedule/<id>` every
6 seconds. Before the aircraft has been
found it sits at the departure airport, and starts following when the plane
appears. For the "pinned" aircraft (after landing) see "Landing, taxiing and
parking" above. An unknown or deleted id shows a message with a link back to the
dashboard instead of a map.

## Project layout

```
index.html            the dashboard (schedule form, flights list, flight card + log)
dashboard.css         dashboard styling
map.html              the live map page (markup only) + import map for three.js
style.css             map styling
server.js             web server, FlightRadar24 proxy with caching / rate limiting, schedule API
flight_bridge.py      the only code that talks to FlightRadar24 (FlightRadarAPI package)
requirements.txt      Python dependency (FlightRadarAPI)
package.json          npm scripts and dependencies
LICENSE               MIT (covers the code, not the models)
.gitignore, .gitattributes   what git leaves out / how it treats line endings and models
.github/workflows/    CI: runs the tests on every push

scripts/
  setup.js            `npm run setup`: one-command install on a fresh machine
  doctor.js           `npm run doctor`: checks the environment, prints the fixes

lib/                  server-side logic (CommonJS, no framework)
  python.js           which Python to run (FR_PYTHON, .venv, or the system one)
  preflight.js        the environment checks used by the server and `doctor`
  tracker.js          the tracking script: state machine per scheduled flight, polling, log
  flight-logic.js     pure functions: validation, matching the flight on the board, phases, metrics
  schedule-store.js   the saved schedule (JSON file, atomic writes)
  ttl-cache.js        small time-based cache with in-flight de-duplication

js/                   frontend, ES modules
  main.js             map entry point: builds the map, starts everything (normal or tracked)
  config.js           every tunable number + URL overrides
  state.js            shared state (aircraft store, filter, selection, tracked mode)
  feed.js             polling the server (also from a followed plane), merging responses, lookups
  follow.js           follow-a-plane camera and its camera angles
  tracked.js          tracked mode: poll the tracker, follow its plane, pin it after landing
  track.js            position of a plane at a moment (interpolate / dead reckon)
  aircraft-types.js   aircraft type code -> 3D model table + default model
  models.js           loading, baking and cloning the .glb models
  layer.js            three.js drawing inside MapLibre, click picking
  controls.js         exit / gear / info buttons in the top-right control column
  ui.js               settings panel, location, selection ring, info card, flight bar
  dashboard/
    dashboard.js      dashboard page: form, polling, flight card
    format.js         pure formatting + time-zone helpers
  package.json        marks the folder as ES modules (so Node tests can import it)

data/                 created at run time: schedule.json (git-ignored)
models/               the original models (glTF 1.0, never modified; see models/README.md)
  gltf2/              generated glTF 2.0 copies that the browser loads (git-ignored)
tools/
  convert-models.js   glTF 1.0 -> 2.0 converter (npm run convert-models)
  analyse-models.html developer page: orientation analysis + contact sheet
test/                 automated tests (node:test)
experiments/          flight_track.py, flight_track_alt.py, results.txt: standalone
                      experiments from before the app, not used by it
```

## How it works

### 1. Getting flights (`flight_bridge.py` + `server.js`)

`flight_bridge.py` uses the `FlightRadarAPI` Python package. Every call is one
process that prints one JSON document:

| Mode | Returns |
| --- | --- |
| `--lat --lon --radius-nm` | every aircraft in a square around the point (airport vehicles, gliders and estimated positions excluded, targets older than 5 minutes dropped) |
| `--details FLIGHT_ID` | airline, aircraft model, origin / destination, scheduled / estimated / real times and status, a photo; plus the **position** and a summary of the **trail** (max altitude and speed, vertical speed, how long it has stood still, distance flown) that the tracker uses to decide the phase |
| `--airport CODE` | name, city, coordinates, elevation and **UTC offset / time zone** of an airport |
| `--departures CODE [--page N] [--limit N]` | the airport's departure board (flight number, callsign, scheduled / estimated departure, destination, aircraft id when live) |
| `--find-live NUMBER` | live flights with that number (spaces ignored), with their origin |

Errors go to stderr as `{"error": "...", "rateLimited": true|false}`. HTTP 429 and
Cloudflare blocks (what FlightRadar24 answers when called too often) are flagged
`rateLimited`; an unknown airport code is reported as not found.

`server.js` runs the bridge as a child process and adds the protection that
stops the **HTTP 429** errors:

1. **10 second poll interval.** The server tells the browser how often to poll
   (`GET /api/config`, set with `POLL_SECONDS`), so the value lives in one place.
2. **Response cache** of 9 s per search area: any number of tabs share one
   upstream request per interval.
3. **In-flight de-duplication**: simultaneous identical requests share one run.
4. **Cool-down after a 429**: for 60 s (`RATE_LIMIT_COOLDOWN_SECONDS`) no upstream
   call is made at all; the last good data is served marked `stale: true`, and
   places with no data yet get a `429` + `Retry-After` response.
5. **Stale fallback**: if FlightRadar24 simply fails, the last good data is
   served for up to 2 minutes.
6. The browser also waits an extra 10 s after any failed poll.

The tracker goes through the same path (`callUpstream` and the TTL cache), so the
scheduled flights and the map share the cool-down and never double up requests.

**Position precision (why planes can look shifted).** FlightRadar24 *reduces the
precision of every position when the requested area is large*: up to about 65 nm
radius a position has 4 decimals (~10 m), from about 80 nm it is rounded to
3 decimals (~100 m), further out to 2. `server.js` therefore always requests the
inner 60 nm around the map centre on its own (exact positions) and, if a bigger
radius is configured, adds a second, wide request for the outer ring (coarse
positions, refreshed every other poll). Where a plane is in both answers the
exact position wins. If you want exact positions everywhere, keep `radiusNm`
at 60 or below.

### 2. HTTP API

| Endpoint | Returns |
| --- | --- |
| `GET /api/config` | `{ pollIntervalMs }` |
| `GET /api/models` | model keys that exist, e.g. `["a318","a319",...]` |
| `GET /api/aircraft?lat=&lon=&dist=` | `{ fetchedAt, bounds, aircraft: [...], stale, source }`; `dist` = radius in nautical miles, max 250 |
| `GET /api/flight/:id` | details of one flight (cached 60 s) |
| `GET /api/airport/:code` | coordinates, name and UTC offset (`tzOffsetSec`, `tzName`) of an airport from its IATA / ICAO code (cached 24 h, 404 if unknown) |
| `GET /api/schedule` | `{ serverTime, flights: [...] }`: every scheduled flight with its live status |
| `GET /api/schedule/:id` | one scheduled flight (404 if unknown) |
| `POST /api/schedule` | add a flight: JSON `{ name, flightCode, airport, departureAt }`, `departureAt` in **unix milliseconds**. `201` + the new flight, or `400` with `{ error }` for bad input, an unknown airport, a time more than 12 h in the past or 366 days ahead, or more than 50 flights. `413` for bodies over 4 kB |
| `DELETE /api/schedule/:id` | remove it (`204`, or `404`) |
| `GET /`, `/map.html`, `/style.css`, `/dashboard.css`, `/js/*`, `/models/*`, `/tools/*` | the app. Nothing else in the project folder is served (`lib/`, `data/`, `test/`, `server.js`... answer 404) |

A scheduled flight in the API (`/api/schedule*`):
`id, name, flightCode, airport, airportInfo, departureAt, trackFromAt, state, phase,
phaseLabel, flight` (ids, route, airline, aircraft, status text), `times`
(scheduled / estimated / real departure and arrival), `live` (last position:
`lat, lon, altFt, speedKt, heading, verticalSpeedFpm, reportedAt`), `metrics`
(distance remaining / flown / total, progress, ETA and its source, scheduled
arrival, delay), `events` (the log: `{ ts, phase, text }`, newest last, at most
200), `lastCheckAt`, `lastError` (`{ message, at }`, e.g. when FlightRadar24 is
rate limiting) and `mapAvailable` (true once the aircraft has an id). Internal
bookkeeping is not sent.

Each aircraft (`/api/aircraft`): `id, hex, callsign, flightNumber, registration,
type, airline, origin, destination, lat, lon, track, altFt, groundSpeedKt,
verticalSpeedFpm, onGround, squawk, time`.

### 3. Smooth movement (`feed.js`, `track.js`, `layer.js`)

FlightRadar24 reports arrive in batches every 10 s, each a few seconds old.
To look smooth:

* each report is timestamped with the time it was **valid** (not when it arrived),
* planes are drawn `poll interval + 6 s` (16 s) in the past, so there are almost
  always two reports to **interpolate** between (heading along the shortest arc),
* if a report is missing the plane is **dead-reckoned** from its speed, heading
  and vertical speed for up to 25 s, then it hovers.

### 4. Drawing (`layer.js`)

MapLibre exposes a *custom layer*: it gives us its WebGL context and a matrix
that converts Mercator coordinates (x east, y south, z up) to screen space.
three.js draws the planes into the same canvas using that matrix. Every frame,
for each aircraft: remove it if it left the feed, hide it if the filter
excludes it, make sure its model is loaded, compute its position, place the model
(`translate * scale(s,-s,s) * rotateX(90 deg) * rotateY(-heading)`), and record
its on-screen position for clicking.

**Precision (why planes are drawn relative to the map centre).** Mercator
coordinates run from 0 to 1, so one metre is only about 0.00000003, while the
GPU computes with 32-bit floats (about 7 significant digits). A plane placed at
its absolute position would have every vertex rounded to a grid of 2-3 metres:
at plane size x1 a 70 m airliner turned into a lumpy mess with missing wings
and flickering fragments, and it jittered as it moved (x4 hid this because the
vertices are four times further apart). So `render()` does the large-number
maths in JavaScript (64-bit): each model is placed relative to the map centre
and the same shift is folded into the camera matrix (`projection * translate
(centre)`), which keeps every number sent to the GPU small. Click picking keeps
using the absolute matrix, which is fine in 64-bit.

**Clicking** does not use 3D ray casting. Each frame every plane's centre is
projected to the screen and given a click radius from its apparent size
(min 14 px). `pickAircraft(x, y)` picks the closest. This is instant even with
hundreds of planes.

### 5. 3D models (`aircraft-types.js`, `models.js`)

* Your models are **glTF 1.0**, which three.js cannot load. `npm run convert-models`
  upgrades them with Cesium's `gltf-pipeline` into `models/gltf2/*.glb`
  (originals untouched; unchanged files are skipped on re-runs;
  `millennium_falcon.gltf` is skipped on purpose).
* All 40 models share one convention (checked with `tools/analyse-models.html`):
  **+Y up, nose towards -Z, wings along X, units = metres at real size**. An A320
  is ~37 m long, a 747-400 ~69 m, an A380 ~70 m, a PA-28 ~7 m. So relative sizes
  are correct, and the *Plane size* multiplier scales everything equally.
* Models are loaded **lazily** the first time that type appears, then *baked*:
  node transforms applied, ~30-100 meshes merged by material into 2-8, centred,
  wheels on the ground. Planes are cheap clones that share geometry/materials.
* **Choosing a model** (`chooseModel`): (1) a file named like the type
  (`A320` -> `a320.glb`), (2) a related type from the `TYPE_TO_MODEL` table
  (`A20N` -> a320, `B38M` -> b738, `B77W` -> b773, `E75L` -> e170, `EC35` -> heli,
  `C172` -> pa28, `GLF6` -> citation...), (3) otherwise the **default model**
  (`CONFIG.defaultModel`, `a320`; if that file is missing, the first model that
  exists). The info card says "(default stand-in)" when that happened.
* **Adding a model:** put the file in `models/`, run `npm run convert-models`, and
  list the type codes it should represent in `TYPE_TO_MODEL`. Check
  `tools/analyse-models.html` that its orientation matches the others.

### 6. Base maps (`main.js`, `ui.js`)

`buildMapStyle()` puts both base maps into the map style as raster layers and
only one is visible at a time:

* **Satellite**: Esri *World Imagery* (no API key), optionally with Esri's
  *World Boundaries and Places* overlay on top.
* **Street**: standard OpenStreetMap tiles (no API key; fine for personal use).

`applyMapType()` in `ui.js` shows/hides the layers, highlights the active button
and hides the "place names" checkbox on the street map. The tile URLs are in
`config.js` (`satelliteTiles`, `labelTiles`, `streetTiles`) and the default in
`CONFIG.mapType`. MapLibre shows each provider's attribution as their terms require.

### 7. The saved schedule (`lib/schedule-store.js`)

Flights and their logs are kept in `data/schedule.json` (change the path with
`SCHEDULE_FILE`). Every change is written to a temporary file and then renamed
over the real one, so a crash in the middle cannot leave a half-written file. If
the file cannot be parsed at start-up it is renamed `schedule.json.corrupt-<time>`
and the server starts with an empty list instead of crashing. Delete the file
to forget every flight.

## Code reference

### `server.js`
`resolvePython` (finds `.venv` python) - `runBridge` (spawn + parse) -
`callUpstream` (applies the 429 cool-down) - `getAircraft` / `getFlightDetails` /
`getAirport` (cache + dedupe + stale fallback) - `trackerBridge` (what the tracker
may ask: departures, find-live, details, airport) - route handlers (map API and
schedule API) - `sendUpstreamError`. Settings (env vars) are at the top of the file.

### `lib/tracker.js`
`Tracker` class: `start` / `stop` / `add` / `remove` / `view` / `list` / `tick`.
Internals: `_process` (one flight, one step), `_watch` (departure board / live
fallback), `_adoptRow`, `_track` + `_applyDetails` (poll and update), `_setPhase`
(logs), `_logEtaChange`, `_view` (what the API shows). It gets its bridge, clock
and store injected, which is how the tests drive a whole flight in milliseconds.

### `lib/flight-logic.js`
Pure functions: `normalizeFlightCode`, `normalizeAirportCode`,
`validateScheduleInput`, `matchDeparture`, `liveHitDepartsFrom`, `derivePhase`,
`acceptPhase`, `computeMetrics`, `haversineNm`, `zonedToEpochMs`, `clockText`;
constants `PHASES`, `PHASE_LABELS`, `RANK`, `PARKED_AFTER_SEC`.

### `lib/schedule-store.js`, `lib/ttl-cache.js`
`ScheduleStore` (`all / get / add / remove / save`); `createTtlCache` (`cached(key, ttlMs, load)`).

### `flight_bridge.py`
`build_api` (tracker config) - `serialise` (Flight -> JSON) - `fetch_traffic` -
`fetch_details` (+ `dig`, `airport_summary`, `summarise_trail`) - `fetch_airport` -
`fetch_departures` (+ `departure_row`) - `find_live` - `haversine_nm` -
`is_rate_limited` - `main` (argument parsing, error JSON on stderr).

### `js/config.js`
`CONFIG` (centre, radius, camera, timing, plane size, default model, tile URLs),
`renderDelayMs()`, `applyUrlOverrides()`.

### `js/state.js`
`aircraftStore` (Map id -> record) and `state` (`filter`, `selectedId`,
`hoveredId`, `followId`, `cameraMode`, `tracked`).

### `js/feed.js`
`loadServerConfig` - `applyAircraftUpdate` (merge a response into the store,
de-duplicate reports, keep 12 per plane) - `currentSearchArea` (where to search:
the config, or the followed plane's last known position) - `startFeed` (poll loop
with backoff) - `refreshFeed` - `fetchDetails` (browser cache of 5 min, `force`
to bypass) - `lookupAirport`.

### `js/follow.js`
`createFollowController` (start / stop / setMode / per-frame `update`),
`CAMERA_MODES`, and the pure maths: `followCenter`, `planeOffsetM`,
`groundDistanceForFollow`, `followDistanceFor`, `followDistanceAfterZoom`,
`cameraDistanceM`, `zoomForCameraDistance`, `lerpAngle`.

### `js/tracked.js`
`fetchTrackedView` - `enterTrackedMode` (sets `state.tracked`, centres the map on
the airport) - `runTrackedMode` (6 s poll, starts following, pins the aircraft) -
pure helpers `trackedCenter`, `needsPin`, `pinnedAircraft`.

### `js/ui.js`
`initUi`; top-right buttons (`initControls`); panel (`initPanel`); location
(`initLocation`, `moveTo`); following (`initFollowControls`, `startFollowing`,
`stopFollowing`, `renderFlightBar`); selection (`initSelection`, `select`,
`updateRing`); info card (`renderCard`, `renderRows`, `renderPhoto`); formatting
helpers. All server text is set with `textContent`. Tracked mode is a handful of
`if (state.tracked)` checks plus the `body.tracked` CSS class.

### `js/dashboard/`
`dashboard.js` (form, airport look-up, polling every 4 s, one-second countdowns,
rendering with a small `el()` helper that only uses `textContent`);
`format.js` (clock, duration, distance, status wording, time-zone conversion).

### `js/track.js`, `js/aircraft-types.js`, `js/models.js`, `js/layer.js`, `js/main.js`
`sampleTrack` (hold / interpolate / dead-reckon); `TYPE_TO_MODEL` and
`chooseModel`; `loadModelIndex`, `getPrototype`, `createInstance`;
`createAircraftLayer`, `pickAircraft`; `main.js` builds the map style, reads
`?track=`, adds the layer on `load` and starts the feed (and `runTrackedMode`).

### `tools/`
`convert-models.js` (batch converter); `analyse-models.html` (loads every model,
guesses up/nose axes from geometry, draws a top/side contact sheet; `?view=side`,
`?only=a320,b738`).

## Tests

`npm test` runs 107 tests with Node's built-in runner (no extra packages), all
offline: nothing talks to FlightRadar24.

| File | Tests | Covers |
| --- | --- | --- |
| `test/flight-logic.test.js` | 38 | flight-code and airport-code normalising, input validation limits, matching the right day's flight on a board (and codeshares / callsigns), phase detection for every phase, phase ordering and the two-reading rule, distance / ETA / delay maths, time-zone conversion |
| `test/tracker.test.js` | 27 | the tracker with a fake clock and fake FlightRadar24: not starting before the 30 minute window, finding the flight, the live fallback and its airport check, a **whole flight** (gate -> taxi -> take-off -> climb -> cruise -> descent -> landing -> taxi -> parked), a flight first seen already taxiing in, stale reports after landing, completion after the grace period, give-up after 4 h, cancellation, ETA-change logging, rate-limit pause and recovery, errors on one flight not stopping others, persistence across a restart, a corrupt schedule file, the public view hiding internals |
| `test/server.test.js` | 15 | the real server with a fake Python (`fixtures/fake-python.sh`): validation, caching, de-duplication, stale fallback, the 429 cool-down, private files not served (`/lib`, `/data`, `/test` -> 404), the dashboard and map pages, the schedule API (add / list / get / delete / bad input / unknown airport / oversize body), a scenario that runs a flight from the board to landing, and that the schedule survives a restart |
| `test/client.test.js` | 27 | interpolation, dead reckoning, model choice (every table entry points to a real file), feed merging, dashboard formatting (durations, times in another time zone, status wording), follow-camera maths (the camera stays the same distance from the plane at any altitude and tilt, zoom steps scale that distance), tracked-mode helpers (where to centre, when to pin, when to reselect, a pinned aircraft merging into the store like a real one) |

`test/fixtures/fake-python.sh` is a shell script standing in for the Python
bridge; the `FAKE_SCENARIO_FILE` it reads selects what "FlightRadar24" says
(`none`, `board`, `gate`, `enroute`, `parked`, `canceled`).

The browser side (tracked-mode look and behaviour, the flight bar, the Settings
camera section) is checked by hand rather than by automated tests; see the
checklist below.

**Manual checklist for the map** (run `npm start`, add a flight that is already in
the air, e.g. one that departed an hour ago):

1. `/` shows the dashboard; "Open live map" opens `/map.html` with no flight bar.
2. Click a plane -> *Follow*: the Camera buttons appear in Settings, the bar at the
   bottom shows Speed / Departure / Arrival / Est. arrival and *Stop following*,
   Location is greyed out. *Stop following* removes all of that.
3. On the dashboard, **Open map & follow**: the map opens already following in
   Chase, both cards closed, no *Stop following*, `Esc` / clicking the map does
   nothing, Location / filter / range are not in Settings, the exit button returns
   to the dashboard.
4. `/map.html?track=nope` shows the "no longer exists" message.

## Configuration cheat sheet

| What | Where |
| --- | --- |
| Poll interval (seconds) | `POLL_SECONDS` env var (default 10) |
| 429 cool-down (seconds) | `RATE_LIMIT_COOLDOWN_SECONDS` (default 60) |
| Port / Python | `PORT`, `FR_PYTHON` (default: `.venv`, else `python3`) |
| Python used by `npm run setup` | `PYTHON` (default: the first Python 3.8+ it finds) |
| Skip the start-up environment check | `TA_SKIP_PREFLIGHT=1` |
| Saved schedule file | `SCHEDULE_FILE` (default `data/schedule.json`) |
| Start tracking this long before departure (minutes) | `TRACK_LEAD_MINUTES` (default 30) |
| Departure board check every (seconds) | `TRACK_WATCH_SECONDS` (default 60) |
| Live-flights fallback / details refresh every (seconds) | `TRACK_LIVE_SECONDS` (default 20) |
| Tracker loop (seconds) | `TRACK_TICK_SECONDS` (default 5) |
| Give up on a flight that never appears after (minutes) | `TRACK_GIVE_UP_MINUTES` (default 240) |
| Start location, radius, camera | `js/config.js`, URL (`?lat=&lon=&dist=&zoom=&pitch=`), or the Settings panel at runtime |
| Plane size | slider, `?size=`, or `CONFIG.sizeScale` |
| Default model | `CONFIG.defaultModel` |
| Map imagery | `CONFIG.satelliteTiles` / `labelTiles` |

Lower `TRACK_*` values mean more requests to FlightRadar24 and a higher chance of
429s; the defaults are conservative on purpose.

## Troubleshooting

* **The flight is never found** - check the flight number and the airport (the
  departure airport, not the arrival) and that the booked time is the local time
  at that airport. The flight card shows what the tracker is doing and the last
  error. FlightRadar24 may not list the flight (some charters, private jets) or
  the airline may use another number for it than the ticket (codeshares are
  matched, but not every case is).
* **Nothing happens at the scheduled time** - the server must be running; it only
  tracks while it is up. A flight whose window opened while it was off is picked
  up when it starts again.
* **A PNR does not work** - see "PNRs"; use the flight number.
* **Still getting 429s** - raise `POLL_SECONDS` / the `TRACK_*` intervals, and
  avoid keeping many tabs open on different areas (each area is its own upstream
  request). The server pauses for a minute after a 429.
* **Something does not work on a new machine** - run `npm run doctor`; it names
  what is missing and the command that fixes it. `npm run setup` is safe to repeat.
* **"python3 not found" / "No module named FlightRadar..."** - run `npm run setup`
  (it creates `.venv`), or point `FR_PYTHON` at a Python that has the package.
* **"No 3D models found" / nothing drawn** - run `npm run convert-models`.
* **Planes dark or white** - lighting is in `layer.js` (`onAdd`).
* **A plane shows the wrong model** - add its type code to `TYPE_TO_MODEL`.
* **Sat tiles grey at high zoom** - Esri has no higher-resolution imagery there.
* **Server dies when the terminal closes** - run it in its own terminal tab.

## Licence and third-party material

The code is under the [MIT licence](LICENSE).

That does not cover everything the app uses:

* **3D models** (`models/`): their authors and licences are not recorded yet; see
  [`models/README.md`](models/README.md) and fill it in before you publish or
  redistribute them. `millennium_falcon.gltf` is a fan model of a Lucasfilm design
  and is not used by the app.
* **Flight data** comes from FlightRadar24 through the unofficial
  [`FlightRadarAPI`](https://pypi.org/project/FlightRadarAPI/) package. FlightRadar24's
  terms limit it to personal, non-commercial use; keep the request rate low (the
  defaults do) and do not run this as a public service.
* **Map imagery and labels** are loaded in the browser from Esri and other tile
  servers (see `CONFIG` in `js/config.js`); follow their attribution and usage rules.
* **Libraries**: MapLibre GL (BSD-3-Clause), three.js (MIT), Express (MIT),
  gltf-pipeline (Apache-2.0).
