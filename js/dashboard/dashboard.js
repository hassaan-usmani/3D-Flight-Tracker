/**
 * dashboard.js - the home page: schedule flights, watch them, open the map.
 *
 *   - the "Track a flight" form (with an airport lookup so the time you type
 *     is understood as the departure airport's local time),
 *   - the list of scheduled flights,
 *   - the detail view of the selected flight: status, route progress, live
 *     numbers (time to destination, ETA, distance...), the flight log and
 *     the button that opens the map already following the aircraft.
 *
 * The server does the tracking (lib/tracker.js); this page only polls
 * GET /api/schedule every few seconds and draws what it gets. Countdowns
 * tick every second without asking the server. Text from the server is only
 * ever inserted with textContent (the `el` helper), never innerHTML.
 */

import {
  describeStatus,
  formatAltitude,
  formatClock,
  formatDay,
  formatDelay,
  formatDistance,
  formatDuration,
  formatSpeed,
  routeCodes,
  utcLabel,
  zonedToEpochMs
} from "./format.js";

const POLL_MS = 4000;
const AIRPORT_RE = /^[A-Z0-9]{3,4}$/;
/** Same pattern as FLIGHT_CODE in lib/flight-logic.js (the server checks it again). */
const FLIGHT_CODE_RE = /^(?:(?:[A-Z]{2}|[A-Z]\d|\d[A-Z])|[A-Z]{3})\d{1,4}[A-Z]?$/;

const $ = (id) => document.getElementById(id);

// ----------------------------------------------------------------------
// Tiny DOM helper
// ----------------------------------------------------------------------

/**
 * el("div", { class: "x", text: "hi", onClick: fn, dataset: {a: 1} }, child, ...)
 * Strings become text nodes; null / false children are skipped.
 */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key.startsWith("on")) node.addEventListener(key.slice(2).toLowerCase(), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat()) {
    if (child !== null && child !== undefined && child !== false) node.append(child);
  }
  return node;
}

const PLANE_SVG =
  '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true">' +
  '<path d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z"/></svg>';

// ----------------------------------------------------------------------
// State
// ----------------------------------------------------------------------

const app = {
  /** Flights as last sent by the server. */
  flights: [],
  selectedId: null,
  /** server clock - browser clock, so countdowns match the server's times. */
  skewMs: 0,
  /** JSON of the last render, to skip identical ones. */
  lastRendered: "",
  firstLoad: true
};

const now = () => Date.now() + app.skewMs;

// ----------------------------------------------------------------------
// Server access
// ----------------------------------------------------------------------

async function api(path, options) {
  const response = await fetch(path, options);
  if (response.status === 204) return null;
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || body.details || `HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return body;
}

async function refresh() {
  try {
    const data = await api("/api/schedule");
    app.skewMs = data.serverTime - Date.now();
    app.flights = data.flights;
    $("connection").hidden = true;
    render();
  } catch (error) {
    $("connection").textContent = "Cannot reach the server";
    $("connection").hidden = false;
  }
}

// ----------------------------------------------------------------------
// The form
// ----------------------------------------------------------------------

/** The airport the form currently refers to: { code, info|null, offsetSec|null } */
const airport = { code: "", info: null, offsetSec: null, pending: null };
let lookupTimer = null;

function setNote(id, text, kind = "") {
  const node = $(id);
  node.textContent = text;
  node.classList.toggle("ok", kind === "ok");
  node.classList.toggle("error", kind === "error");
}

/** Today as YYYY-MM-DD on this device (default of the date box). */
function todayLocal() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function describeZone() {
  if (airport.info && airport.offsetSec !== null) {
    const place = airport.info.city || airport.info.name || airport.code;
    return `Time of day in ${place} (${utcLabel(airport.offsetSec)}).`;
  }
  return "Time of day at the departure airport.";
}

/**
 * Look the typed airport up (name + time zone). Resolves to
 * { ok: true } | { ok: false, notFound: boolean, message }.
 */
async function lookupAirport(code) {
  airport.code = code;
  airport.info = null;
  airport.offsetSec = null;
  setNote("airport-note", `Looking up ${code}…`);

  const asked = code;
  try {
    const info = await api(`/api/airport/${encodeURIComponent(code)}`);
    if (airport.code !== asked) return { ok: false, stale: true };
    airport.info = info;
    airport.offsetSec = Number.isFinite(info.tzOffsetSec) ? info.tzOffsetSec : null;
    setNote(
      "airport-note",
      `${info.name || code}${info.city ? ` · ${info.city}` : ""}${airport.offsetSec !== null ? ` · ${utcLabel(airport.offsetSec)}` : ""}`,
      "ok"
    );
    $("zone-note").textContent = describeZone();
    return { ok: true };
  } catch (error) {
    if (airport.code !== asked) return { ok: false, stale: true };
    const notFound = error.status === 404;
    setNote("airport-note", notFound ? `No airport found for "${code}".` : "Could not check this airport right now.", notFound ? "error" : "");
    $("zone-note").textContent = describeZone();
    return { ok: false, notFound, message: error.message };
  }
}

function initForm() {
  $("f-date").value = todayLocal();

  $("f-airport").addEventListener("input", () => {
    clearTimeout(lookupTimer);
    const code = $("f-airport").value.trim().toUpperCase();
    airport.code = code;
    airport.info = null;
    airport.offsetSec = null;
    $("zone-note").textContent = describeZone();

    if (!AIRPORT_RE.test(code)) return setNote("airport-note", "");
    lookupTimer = setTimeout(() => airport.pending = lookupAirport(code), 450);
  });

  $("add-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    setNote("form-error", "");

    const name = $("f-name").value.trim();
    const flightCode = $("f-code").value.trim().toUpperCase().replace(/[\s-]/g, "");
    const code = $("f-airport").value.trim().toUpperCase();
    const date = $("f-date").value;
    const time = $("f-time").value;

    if (!name) return fail("Enter the passenger's name.", "f-name");
    if (!FLIGHT_CODE_RE.test(flightCode)) return fail("Enter a flight code such as DL2981.", "f-code");
    if (!AIRPORT_RE.test(code)) return fail("Enter the departure airport code, e.g. ATL.", "f-airport");
    if (!date) return fail("Choose the departure date.", "f-date");
    if (!time) return fail("Enter the departure time.", "f-time");

    const button = $("add-button");
    button.disabled = true;
    try {
      // Make sure we know the airport's time zone (the box may still be waiting to look it up).
      if (airport.code !== code || (!airport.info && airport.offsetSec === null)) {
        clearTimeout(lookupTimer);
        const result = await lookupAirport(code);
        if (!result.ok && result.notFound) return fail(`No airport found for "${code}".`, "f-airport");
      }

      // Unknown zone (lookup failed): fall back to this device's time zone.
      const offsetSec = airport.offsetSec !== null ? airport.offsetSec : -new Date().getTimezoneOffset() * 60;
      const departureAt = zonedToEpochMs(date, time, offsetSec);
      if (departureAt === null) return fail("That date or time is not valid.", "f-date");

      const created = await api("/api/schedule", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, flightCode, airport: code, departureAt })
      });

      app.selectedId = created.id;
      $("f-name").value = "";
      $("f-code").value = "";
      $("f-time").value = "";
      await refresh();
    } catch (error) {
      setNote("form-error", error.message, "error");
    } finally {
      button.disabled = false;
    }
  });

  function fail(message, focusId) {
    setNote("form-error", message, "error");
    $(focusId).focus();
  }
}

// ----------------------------------------------------------------------
// Rendering: list
// ----------------------------------------------------------------------

function originOffset(f) {
  const o = f.flight && f.flight.origin;
  if (o && Number.isFinite(o.tzOffsetSec)) return o.tzOffsetSec;
  return f.airportInfo && Number.isFinite(f.airportInfo.tzOffsetSec) ? f.airportInfo.tzOffsetSec : null;
}

function destinationOffset(f) {
  const d = f.flight && f.flight.destination;
  return d && Number.isFinite(d.tzOffsetSec) ? d.tzOffsetSec : null;
}

function chip(status, big = false) {
  return el("span", {
    class: `chip tone-${status.tone}${big ? " big" : ""}${status.active ? " live" : ""}`,
    text: status.label
  });
}

function renderList() {
  const list = $("flight-list");
  list.replaceChildren();

  $("flight-count").textContent = app.flights.length ? String(app.flights.length) : "";
  $("list-empty").hidden = app.flights.length > 0;

  for (const f of app.flights) {
    const status = describeStatus(f, now());
    const { from, to } = routeCodes(f);
    const offset = originOffset(f);

    const item = el(
      "li",
      {
        class: "flight-item",
        tabindex: "0",
        role: "button",
        "aria-current": f.id === app.selectedId ? "true" : "false",
        dataset: { id: f.id },
        onClick: () => select(f.id),
        onKeydown: (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            select(f.id);
          }
        }
      },
      el("span", { class: "who", text: f.name }),
      chip(status),
      el("span", { class: "meta", text: `${f.flight ? f.flight.number : f.flightCode} · ${from}${to ? ` → ${to}` : ""}` }),
      el("span", {
        class: "when",
        text: `${formatDay(f.departureAt, offset)} · ${formatClock(f.departureAt, offset)}${offset !== null ? ` ${utcLabel(offset)}` : ""}`
      }),
      el("button", {
        class: "remove",
        type: "button",
        title: `Remove ${f.name}'s flight`,
        "aria-label": `Remove ${f.name}'s flight`,
        text: "Remove",
        onClick: (event) => {
          event.stopPropagation();
          removeFlight(f);
        }
      })
    );
    list.append(item);
  }
}

async function removeFlight(f) {
  if (!window.confirm(`Remove ${f.name}'s flight ${f.flightCode}? Its log will be deleted.`)) return;
  try {
    await api(`/api/schedule/${encodeURIComponent(f.id)}`, { method: "DELETE" });
  } catch (error) {
    if (error.status !== 404) window.alert(error.message);
  }
  if (app.selectedId === f.id) app.selectedId = null;
  await refresh();
}

function select(id) {
  app.selectedId = id;
  app.lastRendered = "";
  render();
}

// ----------------------------------------------------------------------
// Rendering: detail
// ----------------------------------------------------------------------

function stat(label, value, { small = null, highlight = false, smallClass = "", counter = null } = {}) {
  const dd = el("dd", {}, el("span", { class: "value", text: value, dataset: counter || {} }));
  if (small !== null && small !== "") dd.append(el("small", { class: smallClass, text: small }));
  return el("div", { class: `stat${highlight ? " highlight" : ""}` }, el("dt", { text: label }), dd);
}

function renderDetail() {
  const f = app.flights.find((x) => x.id === app.selectedId);
  $("detail-empty").hidden = Boolean(f);
  const box = $("detail-content");
  box.hidden = !f;
  if (!f) return;

  const status = describeStatus(f, now());
  const { from, to } = routeCodes(f);
  const flight = f.flight || {};
  const oOff = originOffset(f);
  const dOff = destinationOffset(f);
  const live = f.live;
  const metrics = f.metrics || {};
  const times = f.times || {};
  const over = f.state === "completed" || f.state === "canceled" || f.state === "missed";

  // ---- header ---------------------------------------------------------
  const aircraft = flight.aircraft || {};
  const subtitle = [
    flight.number || f.flightCode,
    flight.airline,
    aircraft.model || aircraft.code,
    aircraft.registration
  ].filter(Boolean).join(" · ");

  const mapLink = f.mapAvailable
    ? el("a", {
        class: "button primary",
        href: `/map.html?track=${encodeURIComponent(f.id)}`,
        text: over ? "Open map at the airport" : "Open map & follow"
      })
    : el("a", {
        class: "button primary",
        "aria-disabled": "true",
        tabindex: "-1",
        title: "Available once the aircraft is live",
        text: "Open map & follow"
      });

  const header = el(
    "div",
    { class: "detail-head" },
    el(
      "div",
      { class: "title" },
      el("h2", { text: f.name }),
      el("div", { class: "sub", text: subtitle }),
      chip(status, true),
      status.detail ? el("div", { class: "status-detail", text: status.detail, dataset: f.state === "scheduled" ? { until: String(f.trackFromAt), prefix: "Tracking starts in " } : {} }) : null
    ),
    el(
      "div",
      { class: "actions" },
      mapLink,
      f.mapAvailable ? null : el("span", { class: "reason", text: "The map opens as soon as the aircraft is live." })
    )
  );

  const errorBanner = f.lastError && !over
    ? el("div", { class: "error-banner", text: `Last check failed: ${f.lastError.message}. Trying again.` })
    : null;

  // ---- route + progress -----------------------------------------------
  const originInfo = flight.origin || f.airportInfo || {};
  const destInfo = flight.destination || {};
  const progress = metrics.progress;
  const percent = progress === null || progress === undefined ? null : Math.round(progress * 100);

  const route = el(
    "div",
    { class: "route" },
    el(
      "div",
      { class: "route-ends" },
      el("div", { class: "route-end" }, el("b", { text: from || "—" }), el("span", { text: [originInfo.city, originInfo.name].filter(Boolean)[0] || "" })),
      el("div", { class: "route-end to" }, el("b", { text: to || "—" }), el("span", { text: [destInfo.city, destInfo.name].filter(Boolean)[0] || "Destination not known yet" }))
    ),
    el(
      "div",
      { class: "progress", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(percent ?? 0) },
      el("div", { class: "progress-fill", style: `width:${percent ?? 0}%` }),
      (() => {
        const plane = el("span", { class: "progress-plane", style: `left:${percent ?? 0}%` });
        plane.innerHTML = PLANE_SVG; // fixed constant, no server text
        return plane;
      })()
    ),
    el(
      "div",
      { class: "progress-caption" },
      el("span", { text: percent === null ? "Distance not known yet" : `${percent}% of the way` }),
      el("span", { text: metrics.distanceRemainingNm === null || metrics.distanceRemainingNm === undefined ? "" : `${formatDistance(metrics.distanceRemainingNm)} to go` })
    )
  );

  // ---- numbers ----------------------------------------------------------
  const stats = [];
  const delayText = formatDelay(metrics.delayMinutes);
  const delayClass = metrics.delayMinutes >= 5 ? "late" : metrics.delayMinutes <= -5 ? "early" : "";
  const etaMs = metrics.etaMs;

  if (f.phase === "arrived" || metrics.etaSource === "actual") {
    stats.push(stat("Time to destination", "Arrived", { small: etaMs ? `at ${formatClock(etaMs, dOff)}${dOff !== null ? ` ${utcLabel(dOff)}` : ""}` : "", highlight: true }));
  } else if (f.state === "canceled" || f.state === "missed") {
    stats.push(stat("Time to destination", "—", { highlight: true }));
  } else if (etaMs && live) {
    stats.push(stat("Time to destination", formatDuration(etaMs - now(), { seconds: true }), { highlight: true, counter: { until: String(etaMs), seconds: "1" } }));
  } else {
    const departs = times.estimatedDeparture ? times.estimatedDeparture * 1000 : f.departureAt;
    stats.push(stat("Departs in", formatDuration(departs - now(), { seconds: true }), { highlight: true, counter: { until: String(departs), seconds: "1" } }));
  }

  stats.push(
    stat("Estimated arrival", etaMs ? formatClock(etaMs, dOff) : "—", {
      small: etaMs ? [formatDay(etaMs, dOff), dOff !== null ? `${to || ""} ${utcLabel(dOff)}`.trim() : "", delayText].filter(Boolean).join(" · ") : "Not known yet",
      smallClass: delayClass
    }),
    stat("Scheduled arrival", times.scheduledArrival ? formatClock(times.scheduledArrival * 1000, dOff) : "—", {
      small: times.scheduledArrival ? formatDay(times.scheduledArrival * 1000, dOff) : ""
    }),
    stat("Departure", formatClock(times.realDeparture ? times.realDeparture * 1000 : f.departureAt, oOff), {
      small: times.realDeparture
        ? `Departed · booked ${formatClock(f.departureAt, oOff)} ${oOff !== null ? utcLabel(oOff) : ""}`.trim()
        : `${formatDay(f.departureAt, oOff)}${oOff !== null ? ` · ${utcLabel(oOff)}` : ""}`
    }),
    stat("Distance remaining", metrics.distanceRemainingNm === null || metrics.distanceRemainingNm === undefined ? "—" : `${Math.round(metrics.distanceRemainingNm).toLocaleString("en-US")} nm`, {
      small: metrics.distanceRemainingNm ? `${Math.round(metrics.distanceRemainingNm * 1.852).toLocaleString("en-US")} km` : ""
    }),
    stat("Distance flown", metrics.distanceFlownNm === null || metrics.distanceFlownNm === undefined ? "—" : `${Math.round(metrics.distanceFlownNm).toLocaleString("en-US")} nm`, {
      small: metrics.distanceTotalNm ? `of ${Math.round(metrics.distanceTotalNm).toLocaleString("en-US")} nm direct` : ""
    }),
    stat("Altitude", live ? (f.phase === "at_gate" || f.phase === "taxi_out" || f.phase === "taxi_in" || f.phase === "arrived" ? "On the ground" : formatAltitude(live.altFt)) : "—"),
    stat("Ground speed", live ? formatSpeed(live.speedKt).split(" (")[0] : "—", { small: live ? `${Math.round(live.speedKt * 1.852)} km/h` : "" }),
    stat("Aircraft", aircraft.code || "—", { small: [aircraft.model, aircraft.registration].filter(Boolean).join(" · ") }),
    stat("Last position", live && live.reportedAt ? formatDuration(now() - live.reportedAt) + " ago" : "—", {
      counter: live && live.reportedAt ? { since: String(live.reportedAt) } : null
    })
  );

  // ---- log (newest first) ---------------------------------------------------
  const today = formatDay(now());
  const log = el(
    "ul",
    { class: "log", "aria-label": "Flight log" },
    [...f.events].reverse().map((ev) => {
      const day = formatDay(ev.ts);
      const stamp = day === today ? formatClock(ev.ts) : `${day.split(" ").slice(1).join(" ")} ${formatClock(ev.ts)}`;
      return el(
        "li",
        { class: ev.phase ? "phase" : "" },
        el("time", { text: stamp, title: new Date(ev.ts).toLocaleString() }),
        el("span", { class: "text", text: ev.text })
      );
    })
  );

  box.replaceChildren(
    el("div", { class: "card" }, header, errorBanner, route, el("dl", { class: "stats" }, stats)),
    el(
      "div",
      { class: "card log-card" },
      el("h3", { text: "Flight log" }),
      log,
      el("p", { class: "log-note", text: "Log times are in this device's time zone." })
    )
  );
}

// ----------------------------------------------------------------------
// Rendering: everything
// ----------------------------------------------------------------------

function render() {
  // Choose a flight to show when none is selected (or it was removed).
  if (!app.flights.some((f) => f.id === app.selectedId)) {
    const active = app.flights.find((f) => describeStatus(f, now()).active) ||
      app.flights.find((f) => f.state === "scheduled") ||
      app.flights[0];
    app.selectedId = active ? active.id : null;
  }

  // Skip identical data (keeps scroll position and focus).
  const snapshot = JSON.stringify([app.selectedId, app.flights.map((f) => [f.id, f.state, f.phase, f.lastCheckAt, f.events.length, f.live && f.live.updatedAt, f.lastError && f.lastError.at, f.metrics && f.metrics.etaMs])]);
  if (snapshot === app.lastRendered) return;
  app.lastRendered = snapshot;

  const logBox = document.querySelector(".log");
  const logScroll = logBox ? logBox.scrollTop : 0;

  renderList();
  renderDetail();
  tickCounters();

  const newLog = document.querySelector(".log");
  if (newLog) newLog.scrollTop = logScroll;
}

/** Every second: update the countdowns (no server request). */
function tickCounters() {
  for (const node of document.querySelectorAll("[data-until]")) {
    const target = Number(node.dataset.until);
    const text = formatDuration(target - now(), { seconds: node.dataset.seconds === "1" });
    node.textContent = (node.dataset.prefix || "") + (target - now() <= 0 ? "now" : text);
  }
  for (const node of document.querySelectorAll("[data-since]")) {
    node.textContent = `${formatDuration(now() - Number(node.dataset.since))} ago`;
  }
}

// ----------------------------------------------------------------------
// Start
// ----------------------------------------------------------------------

initForm();
refresh();
setInterval(refresh, POLL_MS);
setInterval(tickCounters, 1000);
