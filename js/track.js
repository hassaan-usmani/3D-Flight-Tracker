/**
 * track.js - where is an aircraft at a given moment?
 *
 * Pure maths with no browser or three.js dependency, so it can be unit
 * tested in Node (see test/client.test.js).
 */

import { CONFIG } from "./config.js";

const KNOTS_TO_MPS = 0.514444;
const METRES_PER_DEGREE_LAT = 111320;

/**
 * Where is this aircraft at `renderTime` (browser ms)?
 *
 *  - before its oldest report:  hold the oldest position,
 *  - between two reports:       linear interpolation (heading along the
 *                               shortest arc),
 *  - after the newest report:   dead reckoning from its ground speed, heading
 *                               and vertical speed, for at most
 *                               `CONFIG.maxExtrapolateMs`, then it hovers.
 *
 * @param {import("./state.js").Snapshot[]} history  oldest first, non-empty
 * @param {number} renderTime
 * @returns {{lat:number, lng:number, altFt:number, heading:number}}
 */
export function sampleTrack(history, renderTime) {
  const first = history[0];
  const last = history[history.length - 1];

  // Before the first report: nothing better than the first position.
  if (renderTime <= first.ts) {
    return { lat: first.lat, lng: first.lng, altFt: first.alt, heading: first.track };
  }

  // After the newest report: dead reckoning.
  if (renderTime >= last.ts) {
    const dt = Math.min(renderTime - last.ts, CONFIG.maxExtrapolateMs) / 1000;
    const distance = last.gs * KNOTS_TO_MPS * dt;
    const rad = (last.track * Math.PI) / 180;
    const cosLat = Math.max(0.01, Math.cos((last.lat * Math.PI) / 180));

    return {
      lat: last.lat + (distance * Math.cos(rad)) / METRES_PER_DEGREE_LAT,
      lng: last.lng + (distance * Math.sin(rad)) / (METRES_PER_DEGREE_LAT * cosLat),
      altFt: Math.max(0, last.alt + (last.vs * dt) / 60),
      heading: last.track
    };
  }

  // Strictly inside the history: find the surrounding pair of reports.
  let i = history.length - 2;
  while (i > 0 && history[i].ts > renderTime) i--;

  const p0 = history[i];
  const p1 = history[i + 1];
  const alpha = (renderTime - p0.ts) / (p1.ts - p0.ts);

  // Signed shortest turn from p0.track to p1.track, in (-180, 180]
  const turn = ((p1.track - p0.track + 540) % 360) - 180;

  return {
    lat: p0.lat + (p1.lat - p0.lat) * alpha,
    lng: p0.lng + (p1.lng - p0.lng) * alpha,
    altFt: p0.alt + (p1.alt - p0.alt) * alpha,
    heading: (p0.track + turn * alpha + 360) % 360
  };
}
