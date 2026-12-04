/**
 * config.js - every tunable number of the frontend in one place.
 *
 * `CONFIG` is a plain mutable object: other modules read it every frame, so
 * changing a value here (or from the browser console through
 * `window.__tinyAirspace.CONFIG`) takes effect immediately.
 */

export const CONFIG = {
  // ---- where to look ---------------------------------------------------

  /** Map centre AND the centre of the aircraft search, as [longitude, latitude].
   *  Default: London Heathrow. Jeddah would be [39.1505, 21.6796]. */
  // center: [-0.45, 51.47],
  center: [39.1505, 21.6796],
  // center: [-84.4279, 33.6367],

  /** Aircraft search radius in nautical miles (the server caps it at 250).
   *  Positions are exact (~10 m) within 60 nm of the centre; planes further
   *  out are rounded to ~100 m by FlightRadar24 (see README, "Position precision"). */
  radiusNm: 60,

  // ---- initial camera --------------------------------------------------

  zoom: 14,
  pitch: 60,
  bearing: -28,

  // ---- live data timing ------------------------------------------------

  /** Milliseconds between aircraft requests. The real value is read from the
   *  server (`/api/config`, env POLL_SECONDS) so server and browser agree;
   *  this is only the fallback if that request fails. */
  pollIntervalMs: 10000,

  /** Extra buffer on top of the poll interval, see `renderDelayMs()`. */
  renderDelayPaddingMs: 6000,

  /** Longest we keep guessing a plane's position (from its speed and heading)
   *  after its newest report, before simply letting it hover in place. */
  maxExtrapolateMs: 25000,

  /** A plane that disappeared from the feed is removed after this long. */
  staleTimeoutMs: 30000,

  // ---- appearance ------------------------------------------------------

  /** Models are real size (metres). At typical zoom levels a true-size plane
   *  is only a few pixels wide, so everything is multiplied by this factor.
   *  The "Plane size" slider changes it live; 1 = true scale. */
  sizeScale: 1,

  /** Model used when no model matches an aircraft type. */
  defaultModel: "a320",

  /** Which base map is shown at start: "satellite" or "street". The user's
   *  last choice (saved in localStorage) and `?map=` in the URL override it. */
  mapType: "satellite",

  /** Street map: standard OpenStreetMap tiles (no API key). Fine for personal
   *  use; for heavy traffic OSM asks you to use your own tile provider. */
  streetTiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],

  /** Satellite imagery (Esri World Imagery, no API key needed). */
  satelliteTiles:
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",

  /** Optional place-name / border overlay for the satellite imagery. */
  labelTiles:
    "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}"
};

/**
 * How far in the past planes are drawn, in ms.
 *
 * Reports arrive in batches every `pollIntervalMs` and are a few seconds old
 * when we get them. Drawing slightly in the past means we nearly always have
 * a report on both sides of "now" and can interpolate smoothly instead of
 * guessing.
 */
export function renderDelayMs() {
  return CONFIG.pollIntervalMs + CONFIG.renderDelayPaddingMs;
}

/**
 * Let the URL override the view, e.g.
 *   http://localhost:3000/?lat=21.6796&lon=39.1505&dist=25&zoom=13&map=street
 */
export function applyUrlOverrides(search = location.search) {
  const params = new URLSearchParams(search);
  const num = (name) => {
    const value = parseFloat(params.get(name));
    return Number.isFinite(value) ? value : null;
  };

  const lat = num("lat");
  const lon = num("lon");
  const dist = num("dist");
  const zoom = num("zoom");
  const pitch = num("pitch");
  const size = num("size");

  if (lat !== null && lon !== null) CONFIG.center = [lon, lat];
  if (dist !== null && dist > 0) CONFIG.radiusNm = dist;
  if (zoom !== null) CONFIG.zoom = zoom;
  if (pitch !== null) CONFIG.pitch = pitch;
  if (size !== null && size > 0) CONFIG.sizeScale = size;

  // Base map: ?map= beats the saved choice, which beats the default.
  let saved = null;
  try {
    saved = localStorage.getItem("mapType");
  } catch {
    // storage unavailable (private mode / Node tests): ignore
  }
  const mapType = params.get("map") || saved;
  if (MAP_TYPES.includes(mapType)) CONFIG.mapType = mapType;
}

/** The base maps the switcher offers. */
export const MAP_TYPES = ["satellite", "street"];
