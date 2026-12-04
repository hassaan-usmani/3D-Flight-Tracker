/**
 * state.js - the small amount of state shared between modules.
 *
 * Keeping it here (instead of in each module) avoids circular imports:
 * feed.js writes aircraft, layer.js draws them, ui.js shows/edits the rest.
 */

/**
 * Every aircraft currently known, keyed by FlightRadar24 flight id.
 *
 * @typedef {Object} Snapshot   one position report
 * @property {number} ts        when the report was valid, in browser time (ms)
 * @property {number} lat
 * @property {number} lng
 * @property {number} alt       feet
 * @property {number} track     degrees, 0 = north
 * @property {number} gs        ground speed, knots
 * @property {number} vs        vertical speed, feet per minute
 *
 * @typedef {Object} AircraftRecord
 * @property {string}   id          FlightRadar24 flight id
 * @property {Object}   ac          latest raw aircraft object from /api/aircraft
 * @property {string}   callsign    upper-case display name
 * @property {string}   searchText  what the filter box matches against
 * @property {Snapshot[]} history   recent reports, oldest first
 * @property {number}   lastSeen    browser time of the last response containing it
 * @property {string|null} modelKey model currently requested/shown (e.g. "a320")
 * @property {boolean}  modelIsFallback true if the default model stands in
 * @property {Object|null} instance THREE.Object3D shown for this aircraft
 * @property {Object|null} screen   last on-screen position {x, y, r, depth}
 *
 * @type {Map<string, AircraftRecord>}
 */
export const aircraftStore = new Map();

/** UI-driven state read by the renderer. */
export const state = {
  /** Upper-case text typed in the filter box ("" = show everything). */
  filter: "",

  /** Id of the clicked aircraft, or null. */
  selectedId: null,

  /** Id under the mouse pointer, or null (drives the pointer cursor). */
  hoveredId: null,

  /** Id of the aircraft the camera is following, or null. While set, the
   *  aircraft search is centred on that plane (see feed.js). */
  followId: null,

  /** Active camera angle while following: "free", "chase", ... (follow.js). */
  cameraMode: "free",

  /**
   * Set when the map was opened from a scheduled flight (map.html?track=ID):
   * { scheduleId, view } where `view` is the latest GET /api/schedule/:id.
   * In that mode the plane is followed for good: there is no "stop
   * following", no location / range / filter settings (see tracked.js).
   * null in the normal map.
   */
  tracked: null
};
