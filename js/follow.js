/**
 * follow.js - make the camera follow one aircraft.
 *
 * While a plane is followed the camera is glued to it every frame, in one of
 * a few built-in camera angles:
 *
 *   free   only the position is locked; rotate / tilt however you like
 *   chase  behind the plane, looking where it is heading
 *   side   beside the plane, looking across its path
 *   nose   in front of the plane, looking back at it
 *   top    straight down, north up
 *   orbit  slowly circles around the plane
 *
 * Every angle except "free" locks bearing and tilt (dragging to rotate is
 * switched off). Zooming always works: mouse wheel, pinch and the +/- buttons
 * (they zoom around the screen centre, where the plane is).
 *
 * How the camera is kept on the plane
 * -----------------------------------
 * The plane is drawn ABOVE its ground position, but a MapLibre camera looks
 * at a point ON THE GROUND. To put the plane in the middle of the screen the
 * camera's ground target has to be moved FORWARD (in the viewing direction)
 * by  altitude * tan(pitch):  the centre ray of the screen then passes
 * exactly through the plane. See `followCenter`.
 *
 * The plane therefore sits on the camera's centre ray, `altitude / cos(pitch)`
 * metres from the point on the ground and the rest of the way to the camera.
 *
 * Zoom is the DISTANCE FROM THE CAMERA TO THE PLANE
 * -------------------------------------------------
 * MapLibre's zoom sets the camera's distance to its ground target. If that
 * were left alone, a climbing plane would slide along the ray towards the
 * camera (looking like a zoom in) and a descending one away from it (a zoom
 * out). So what the user controls (wheel, pinch, +/-) is kept as a distance
 * to the plane (`followDistanceM`), and every frame the map zoom is derived
 * from it:  groundTargetDistance = followDistance + altitude / cos(pitch).
 * Because the camera is then always `followDistance * cos(pitch)` above the
 * plane, it can never end up below it: no tilt limit or zoom floor is needed
 * for altitude.
 *
 * Why the camera is set through `map.transform` and not `map.jumpTo()`:
 * jumpTo() cancels running animations, including the wheel-zoom animation,
 * and it is called every frame here. Setting the transform directly leaves
 * those animations alone; we fire the "move" events ourselves because
 * MapLibre uses them to load tiles and rotate the compass icon.
 *
 * The maths helpers are pure functions (tested in Node); only
 * `createFollowController` touches the map.
 */

import { renderDelayMs } from "./config.js";
import { aircraftStore, state } from "./state.js";
import { sampleTrack } from "./track.js";

const FEET_TO_METRES = 0.3048;
const METRES_PER_DEGREE_LAT = 111320;

/** MapLibre's camera is `1.5 x viewport height` (px) away from its target. */
const CAMERA_DISTANCE_IN_HEIGHTS = 1.5;

/** Metres per pixel at zoom 0 on the equator (512 px tiles). */
const METRES_PER_PIXEL_ZOOM0 = 78271.517;

/** The camera cannot be zoomed closer to the plane than this (metres). */
export const MIN_FOLLOW_DISTANCE_M = 120;

/** When following a plane that is in the air starts, the camera is at least
 *  this far from it (metres), so that a tilted angle has room to look good. */
export const START_FOLLOW_DISTANCE_M = 1000;

/** Tilt beyond this is treated as this when working out distances (cos -> 0). */
const MAX_TILT_FOR_MATHS_DEG = 85;

const TRANSITION_MS = 1100;
const ORBIT_DEGREES_PER_SECOND = 8;

/**
 * The camera angles, in the order the buttons are shown.
 * `bearing(heading, secondsInMode, bearingAtStart)` gives the compass
 * direction the camera looks towards; `pitch` is the tilt (0 = straight down).
 */
export const CAMERA_MODES = [
  { key: "free", label: "Free", title: "Follow the plane, rotate and tilt freely" },
  { key: "chase", label: "Chase", pitch: 70, bearing: (heading) => heading, title: "Behind the plane" },
  { key: "side", label: "Side", pitch: 68, bearing: (heading) => heading + 90, title: "Beside the plane" },
  { key: "nose", label: "Nose", pitch: 70, bearing: (heading) => heading + 180, title: "In front of the plane" },
  { key: "top", label: "Top", pitch: 0, bearing: () => 0, title: "Straight down, north up" },
  {
    key: "orbit",
    label: "Orbit",
    pitch: 60,
    bearing: (heading, seconds, startBearing) => startBearing + seconds * ORBIT_DEGREES_PER_SECOND,
    title: "Circle slowly around the plane"
  }
];

// ----------------------------------------------------------------------
// Pure maths
// ----------------------------------------------------------------------

const toRad = (deg) => (deg * Math.PI) / 180;
const clamp01 = (x) => Math.min(1, Math.max(0, x));
const lerp = (a, b, t) => a + (b - a) * t;
const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

/** Interpolate between two compass angles along the shortest arc. */
export function lerpAngle(from, to, t) {
  const turn = ((to - from + 540) % 360) - 180;
  return from + turn * t;
}

function groundResolution(zoom, lat) {
  return (METRES_PER_PIXEL_ZOOM0 * Math.max(0.01, Math.cos(toRad(lat)))) / 2 ** zoom;
}

/** Distance in metres between the camera and the point it looks at. */
export function cameraDistanceM(zoom, lat, viewportHeightPx) {
  return CAMERA_DISTANCE_IN_HEIGHTS * viewportHeightPx * groundResolution(zoom, lat);
}

/** Inverse of `cameraDistanceM`. */
export function zoomForCameraDistance(distanceM, lat, viewportHeightPx) {
  const atZoom0 = groundResolution(0, lat) * CAMERA_DISTANCE_IN_HEIGHTS * viewportHeightPx;
  return Math.log2(atZoom0 / distanceM);
}

/**
 * How far along the camera's centre ray, measured from the ground point it
 * looks at, a plane `altM` metres up is: altitude / cos(pitch).
 */
export function planeOffsetM(altM, pitchDeg) {
  const pitch = Math.min(Math.max(pitchDeg, 0), MAX_TILT_FOR_MATHS_DEG);
  return Math.max(0, altM) / Math.cos(toRad(pitch));
}

/** Distance from the camera to its ground target that puts it `followM` from the plane. */
export function groundDistanceForFollow(followM, altM, pitchDeg) {
  return followM + planeOffsetM(altM, pitchDeg);
}

/** Inverse: how far the camera is from the plane, given its distance to the ground target. */
export function followDistanceFor(groundDistanceM, altM, pitchDeg) {
  return Math.max(MIN_FOLLOW_DISTANCE_M, groundDistanceM - planeOffsetM(altM, pitchDeg));
}

/**
 * The user zoomed the map by `zoomDelta` levels (positive = in): scale the
 * distance to the plane the same way, so one zoom step halves it at any
 * altitude. (The map's own zoom only scales the distance to the ground
 * target, which at altitude is mostly the plane's offset: zooming that
 * directly would feel uneven and slam into the minimum.)
 */
export function followDistanceAfterZoom(followM, zoomDelta) {
  return Math.max(MIN_FOLLOW_DISTANCE_M, followM * 2 ** -zoomDelta);
}

/**
 * Ground point the camera must look at so that a plane at `plane` (lat/lng)
 * and `altM` metres altitude appears in the middle of the screen.
 *
 * @param {{lat:number, lng:number}} plane
 * @param {number} altM
 * @param {number} bearing  compass direction the camera looks towards
 * @param {number} pitch    tilt in degrees (0 = straight down)
 */
export function followCenter(plane, altM, bearing, pitch) {
  const forwardM = altM * Math.tan(toRad(pitch));
  const b = toRad(bearing);
  const cosLat = Math.max(0.01, Math.cos(toRad(plane.lat)));

  return {
    lat: plane.lat + (forwardM * Math.cos(b)) / METRES_PER_DEGREE_LAT,
    lng: plane.lng + (forwardM * Math.sin(b)) / (METRES_PER_DEGREE_LAT * cosLat)
  };
}

// ----------------------------------------------------------------------
// Controller
// ----------------------------------------------------------------------

/**
 * @param {maplibregl.Map} map
 * @returns {{
 *   start: (id: string, mode?: string) => void,
 *   stop: () => void,
 *   setMode: (key: string) => void,
 *   update: (now: number) => boolean,
 *   isFollowing: () => boolean
 * }}
 */
export function createFollowController(map) {
  let transition = null; // { t0, from: {lng,lat,zoom,bearing,pitch} }
  let modeStartedAt = 0;
  let modeStartBearing = 0;

  /** Metres from the camera to the plane: what the user's zooming changes. */
  let followDistanceM = START_FOLLOW_DISTANCE_M;
  /** The zoom we set last frame; if the map's zoom differs, the user zoomed. */
  let lastAppliedZoom = null;
  /** While the user's zoom is moving: { zoom, followM } at the moment it began. */
  let zoomGesture = null;

  const modeSpec = () => CAMERA_MODES.find((m) => m.key === state.cameraMode) || CAMERA_MODES[0];

  /** Enable / disable map gestures for the current follow state. */
  function applyGestures() {
    const following = Boolean(state.followId);
    const angleLocked = following && state.cameraMode !== "free";

    if (!following) {
      map.scrollZoom.enable();
      map.touchZoomRotate.enable();
      map.touchZoomRotate.enableRotation();
      map.dragPan.enable();
      map.dragRotate.enable();
      map.touchPitch.enable();
      map.keyboard.enable();
      map.doubleClickZoom.enable();
      return;
    }

    // Zoom around the screen centre (= the plane), never around the pointer.
    map.scrollZoom.enable({ around: "center" });
    map.touchZoomRotate.enable({ around: "center" });

    map.dragPan.disable();
    map.keyboard.disable();
    map.doubleClickZoom.disable();

    if (angleLocked) {
      map.dragRotate.disable();
      map.touchPitch.disable();
      map.touchZoomRotate.disableRotation();
    } else {
      map.dragRotate.enable();
      map.touchPitch.enable();
      map.touchZoomRotate.enableRotation();
    }
  }

  function beginTransition() {
    const tr = map.transform;
    transition = {
      t0: performance.now(),
      from: {
        lng: tr.center.lng,
        lat: tr.center.lat,
        zoom: tr.zoom,
        bearing: tr.bearing,
        pitch: tr.pitch
      }
    };
  }

  function start(id, mode = "free") {
    state.followId = id;
    state.cameraMode = CAMERA_MODES.some((m) => m.key === mode) ? mode : "free";
    modeStartedAt = performance.now();
    modeStartBearing = map.transform.bearing;

    // Keep the zoom the user has now, as a distance to the plane. A plane in
    // the air is never started closer than START_FOLLOW_DISTANCE_M, so the
    // chosen angle has room to look good (the transition zooms out if needed).
    const record = aircraftStore.get(id);
    const last = record && record.history[record.history.length - 1];
    const altM = last && !record.ac.onGround ? last.alt * FEET_TO_METRES : 0;
    const lat = last ? last.lat : map.transform.center.lat;
    const height = map.getCanvas().clientHeight;
    const tr = map.transform;

    followDistanceM = followDistanceFor(cameraDistanceM(tr.zoom, lat, height), altM, tr.pitch);
    if (altM > 100) followDistanceM = Math.max(followDistanceM, START_FOLLOW_DISTANCE_M);

    lastAppliedZoom = null;
    zoomGesture = null;
    beginTransition();
    applyGestures();
  }

  function stop() {
    state.followId = null;
    state.cameraMode = "free";
    transition = null;
    applyGestures();
  }

  function setMode(key) {
    if (!state.followId || !CAMERA_MODES.some((m) => m.key === key)) return;
    state.cameraMode = key;
    modeStartedAt = performance.now();
    modeStartBearing = map.transform.bearing;
    beginTransition();
    applyGestures();
  }

  /**
   * Move the camera for this frame. Call once per animation frame.
   * @param {number} now  performance.now()-style time (requestAnimationFrame's argument)
   * @returns {boolean} false if there is nothing (valid) to follow
   */
  function update(now) {
    const record = aircraftStore.get(state.followId);
    if (!record || record.history.length === 0) return false;

    const tr = map.transform;
    const pos = sampleTrack(record.history, Date.now() - renderDelayMs());
    const altM = pos.altFt * FEET_TO_METRES;
    const viewportHeight = map.getCanvas().clientHeight;

    // Progress of the current transition (1 = finished / none running).
    const active = transition;
    const progress = active ? clamp01((now - active.t0) / TRANSITION_MS) : 1;
    const e = easeInOut(progress);
    if (progress >= 1) transition = null;

    // ---- bearing and tilt -------------------------------------------------
    const spec = modeSpec();
    let bearing = tr.bearing;
    let pitch = tr.pitch;

    if (spec.bearing) {
      const targetBearing = spec.bearing(pos.heading, (now - modeStartedAt) / 1000, modeStartBearing);
      const fromBearing = active ? active.from.bearing : targetBearing;
      const fromPitch = active ? active.from.pitch : spec.pitch;
      bearing = active ? lerpAngle(fromBearing, targetBearing, e) : targetBearing;
      pitch = active ? lerp(fromPitch, spec.pitch, e) : spec.pitch;
    }

    // ---- zoom: the user's zoom is a distance to the plane (see top of file) ----
    // If the map's zoom is not what we set last frame, the user zoomed (wheel,
    // pinch, +/-): scale the distance to the plane by the same number of zoom
    // levels. Not while a transition runs: that is us moving the zoom.
    //
    // MapLibre's zoom animations (wheel, +/-) compute every frame from their OWN
    // start value, not from what we wrote last frame. So the whole gesture is
    // measured from where it began (`zoomGesture`): comparing with last frame's
    // value would count the same zoom step again and again.
    if (active) {
      zoomGesture = null;
    } else if (lastAppliedZoom !== null) {
      if (Math.abs(tr.zoom - lastAppliedZoom) > 1e-6) {
        if (!zoomGesture) zoomGesture = { zoom: lastAppliedZoom, followM: followDistanceM };
        followDistanceM = followDistanceAfterZoom(zoomGesture.followM, tr.zoom - zoomGesture.zoom);
      } else {
        zoomGesture = null;
      }
    }

    const wantedZoom = zoomForCameraDistance(
      groundDistanceForFollow(followDistanceM, altM, pitch), pos.lat, viewportHeight
    );
    const zoom = active ? lerp(active.from.zoom, wantedZoom, e) : wantedZoom;

    // ---- centre: put the plane itself in the middle of the screen --------------
    const target = followCenter(pos, altM, bearing, pitch);
    const lng = active ? lerp(active.from.lng, target.lng, e) : target.lng;
    const lat = active ? lerp(active.from.lat, target.lat, e) : target.lat;

    // ---- apply --------------------------------------------------------------
    const zoomChanged = Math.abs(zoom - tr.zoom) > 1e-9;
    const bearingChanged = Math.abs(bearing - tr.bearing) > 1e-9;
    const pitchChanged = Math.abs(pitch - tr.pitch) > 1e-9;

    tr.center = new maplibregl.LngLat(lng, lat);
    if (zoomChanged) tr.zoom = zoom;
    if (bearingChanged) tr.bearing = bearing;
    if (pitchChanged) tr.pitch = pitch;

    lastAppliedZoom = tr.zoom; // read back: MapLibre may have clamped it

    map.fire("move");
    if (zoomChanged) map.fire("zoom");
    if (bearingChanged) map.fire("rotate");
    if (pitchChanged) map.fire("pitch");

    return true;
  }

  return { start, stop, setMode, update, isFollowing: () => Boolean(state.followId) };
}
