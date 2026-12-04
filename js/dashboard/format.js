/**
 * format.js - pure helpers for the dashboard (no DOM, tested in Node):
 * durations, clock times in an airport's time zone, and the status chip of a
 * scheduled flight.
 */

const pad = (n) => String(n).padStart(2, "0");

/**
 * Time zone offset label: 10800 -> "UTC+3", 19800 -> "UTC+5:30", 0 -> "UTC".
 * @param {number|null|undefined} offsetSec
 */
export function utcLabel(offsetSec) {
  if (offsetSec === null || offsetSec === undefined || !Number.isFinite(offsetSec)) return "";
  if (offsetSec === 0) return "UTC";
  const sign = offsetSec > 0 ? "+" : "-";
  const abs = Math.abs(offsetSec);
  const hours = Math.floor(abs / 3600);
  const minutes = Math.floor((abs % 3600) / 60);
  return `UTC${sign}${hours}${minutes ? `:${pad(minutes)}` : ""}`;
}

/** "21:45" for a moment, written in the zone `offsetSec` (null = this device's zone). */
export function formatClock(ms, offsetSec = null) {
  if (!Number.isFinite(ms)) return "—";
  if (offsetSec === null || offsetSec === undefined) {
    const d = new Date(ms);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  const d = new Date(ms + offsetSec * 1000);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Sat 5 Dec" for a moment, in the zone `offsetSec` (null = this device's zone). */
export function formatDay(ms, offsetSec = null) {
  if (!Number.isFinite(ms)) return "—";
  if (offsetSec === null || offsetSec === undefined) {
    const d = new Date(ms);
    return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
  }
  const d = new Date(ms + offsetSec * 1000);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

/**
 * Length of time for people: 7500000 -> "2h 5m", 45000 -> "45s".
 * With `seconds` the seconds are shown while under an hour: "12m 05s".
 */
export function formatDuration(ms, { seconds = false } = {}) {
  if (!Number.isFinite(ms)) return "—";
  const total = Math.max(0, Math.round(ms / 1000));
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;

  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return seconds ? `${m}m ${pad(s)}s` : `${m}m`;
  return seconds ? `${s}s` : total === 0 ? "0m" : "<1m";
}

/** Nautical miles -> "412 nm (763 km)". */
export function formatDistance(nm) {
  if (nm === null || nm === undefined || !Number.isFinite(nm)) return "—";
  return `${Math.round(nm).toLocaleString("en-US")} nm (${Math.round(nm * 1.852).toLocaleString("en-US")} km)`;
}

/** Feet -> "FL350" at / above 18,000 ft, otherwise "12,400 ft". */
export function formatAltitude(feet) {
  if (feet === null || feet === undefined || !Number.isFinite(feet)) return "—";
  if (feet >= 18000) return `FL${String(Math.round(feet / 100)).padStart(3, "0")}`;
  return `${Math.round(feet).toLocaleString("en-US")} ft`;
}

/** Knots -> "452 kt (837 km/h)". */
export function formatSpeed(kt) {
  if (kt === null || kt === undefined || !Number.isFinite(kt)) return "—";
  return `${Math.round(kt)} kt (${Math.round(kt * 1.852)} km/h)`;
}

/** How a late / early arrival reads: "12 min late", "5 min early", "On time". */
export function formatDelay(minutes) {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes)) return "";
  if (Math.abs(minutes) < 5) return "On time";
  return minutes > 0 ? `${formatDuration(minutes * 60000)} late` : `${formatDuration(-minutes * 60000)} early`;
}

/** Colour family of each phase (the CSS class is `tone-<name>`). */
const PHASE_TONE = {
  scheduled: "neutral",
  at_gate: "amber",
  taxi_out: "amber",
  takeoff: "green",
  climbing: "green",
  en_route: "green",
  descending: "green",
  landed: "blue",
  taxi_in: "blue",
  arrived: "done",
  canceled: "red"
};

/**
 * The chip shown for a scheduled flight.
 *
 * @param {object} flight  one item of GET /api/schedule
 * @param {number} now     current time, ms
 * @returns {{label: string, detail: string, tone: string, active: boolean}}
 *          `active` = the flight is being tracked right now
 */
export function describeStatus(flight, now) {
  switch (flight.state) {
    case "scheduled":
      return {
        label: "Scheduled",
        detail: `Tracking starts in ${formatDuration(flight.trackFromAt - now)}`,
        tone: "neutral",
        active: false
      };

    case "watching":
      return flight.phase === "scheduled"
        ? { label: "Found", detail: "On the departure board, waiting for the aircraft", tone: "blue", active: true }
        : { label: "Looking for flight", detail: `Checking the ${flight.airport} departure board`, tone: "blue", active: true };

    case "tracking":
      return {
        label: flight.phaseLabel || "Tracking",
        detail: "",
        tone: PHASE_TONE[flight.phase] || "green",
        active: true
      };

    case "completed":
      return { label: "Arrived", detail: "Flight complete", tone: "done", active: false };
    case "canceled":
      return { label: "Canceled", detail: "The flight was canceled", tone: "red", active: false };
    case "missed":
      return { label: "Not found", detail: "The flight never showed up", tone: "red", active: false };
    default:
      return { label: flight.state, detail: "", tone: "neutral", active: false };
  }
}

/** Departure airport -> "ATL", arrival -> "MSP" (best available codes). */
export function routeCodes(flight) {
  const from = (flight.flight && flight.flight.origin && (flight.flight.origin.iata || flight.flight.origin.icao)) ||
    (flight.airportInfo && (flight.airportInfo.iata || flight.airportInfo.icao)) ||
    flight.airport;
  const to = flight.flight && flight.flight.destination &&
    (flight.flight.destination.iata || flight.flight.destination.icao);
  return { from, to: to || null };
}

/**
 * Turn a date + time typed in a time zone into unix milliseconds.
 * ("2026-12-05", "14:30", 10800) -> the moment 14:30 happens in UTC+3.
 * Returns null for anything that is not a real date / time.
 */
export function zonedToEpochMs(date, time, offsetSec) {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || "");
  const t = /^(\d{2}):(\d{2})$/.exec(time || "");
  if (!d || !t) return null;

  const [y, mo, day] = [Number(d[1]), Number(d[2]), Number(d[3])];
  const [h, mi] = [Number(t[1]), Number(t[2])];
  if (mo < 1 || mo > 12 || day < 1 || day > 31 || h > 23 || mi > 59) return null;

  const utc = Date.UTC(y, mo - 1, day, h, mi);
  const check = new Date(utc);
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== day) return null; // e.g. 31 Feb

  return utc - (offsetSec || 0) * 1000;
}
