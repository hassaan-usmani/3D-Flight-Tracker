/**
 * layer.js - draws the aircraft with three.js inside the MapLibre map.
 *
 * MapLibre lets you add a "custom layer": it hands us its WebGL context and
 * a matrix that converts Mercator coordinates to screen clip space, and calls
 * `render()` every frame. We use three.js to draw the planes with that.
 *
 * Mercator space used by MapLibre:  x = east, y = SOUTH, z = up, all in
 * 0..1 world units. `meterInMercatorCoordinateUnits()` converts metres.
 *
 * What happens every frame (see `render`):
 *   1. for every aircraft: drop it if it left the feed, hide it if the filter
 *      excludes it, make sure its 3D model is loaded,
 *   2. work out where it is *right now* (`sampleTrack`: interpolate between
 *      reports, or extrapolate from speed/heading after the newest one),
 *   3. place the model there at the right size and heading,
 *   4. remember where on screen it ended up (for clicking),
 *   5. let three.js draw the scene.
 */

import * as THREE from "three";
import { CONFIG, renderDelayMs } from "./config.js";
import { sampleTrack } from "./track.js";
import { aircraftStore, state } from "./state.js";
import { chooseModel } from "./aircraft-types.js";
import { availableModels, createInstance, getPrototype } from "./models.js";

const FEET_TO_METRES = 0.3048;

// Re-used objects so the per-frame loop does not allocate.
const ROTATE_X_90 = new THREE.Matrix4().makeRotationX(Math.PI / 2);
const scratchMatrix = new THREE.Matrix4();
const scratchRotation = new THREE.Matrix4();
const scratchScale = new THREE.Vector3();
const scratchOrigin = new THREE.Matrix4();
const projection = new THREE.Matrix4();
const clip = new THREE.Vector4();

// ----------------------------------------------------------------------
// Placing a model
// ----------------------------------------------------------------------

/**
 * Write the transform that puts a model at `merc` (relative to `origin`),
 * `scale` times its real size, with its nose pointing along `headingDeg`
 * (0 = north, 90 = east).
 *
 * Models have +Y up and the nose at -Z. Mercator space has y pointing south
 * and z up, so the matrix is  Translate * Scale(s,-s,s) * RotateX(90°) *
 * RotateY(-heading). The negative y scale mirrors the model; three.js
 * notices the negative determinant and flips face culling accordingly.
 */
function placeModel(holder, merc, origin, scale, headingDeg) {
  const heading = (headingDeg * Math.PI) / 180;

  scratchScale.set(scale, -scale, scale);

  // The position is written RELATIVE TO `origin` (see "Precision" in render).
  scratchMatrix
    .makeTranslation(merc.x - origin.x, merc.y - origin.y, merc.z)
    .scale(scratchScale)
    .multiply(ROTATE_X_90)
    .multiply(scratchRotation.makeRotationY(-heading));

  holder.matrix.copy(scratchMatrix);
  holder.matrixWorldNeedsUpdate = true;
}

/** True if the record passes the text filter. */
function matchesFilter(record) {
  return !state.filter || record.searchText.includes(state.filter);
}

// ----------------------------------------------------------------------
// Model assignment
// ----------------------------------------------------------------------

/**
 * Make sure `record` shows the model that fits its aircraft type. Loads the
 * model file on first use. Safe to call every frame: it only acts when the
 * wanted model differs from the one requested before.
 *
 * @param {import("./state.js").AircraftRecord} record
 * @param {THREE.Scene} scene
 */
function ensureModel(record, scene) {
  const choice = chooseModel(record.ac.type, availableModels());
  if (!choice || choice.key === record.modelKey) return;

  record.modelKey = choice.key;
  record.modelIsFallback = !choice.exact;

  getPrototype(choice.key)
    .then((prototype) => {
      // The aircraft may have left, or switched to another model, meanwhile.
      if (aircraftStore.get(record.id) !== record) return;
      if (record.modelKey !== choice.key) return;

      if (record.instance) scene.remove(record.instance);

      record.instance = createInstance(prototype);
      record.lengthM = prototype.lengthM;
      scene.add(record.instance);
    })
    .catch((error) => {
      console.error(`Could not load model "${choice.key}":`, error);
      record.modelKey = null; // try again later (maybe another model)
    });
}

// ----------------------------------------------------------------------
// The layer
// ----------------------------------------------------------------------

/**
 * Create the MapLibre custom layer. Add it with `map.addLayer(layer)`.
 *
 * @returns {maplibregl.CustomLayerInterface & {scene: THREE.Scene}}
 */
export function createAircraftLayer() {
  return {
    id: "aircraft-3d",
    type: "custom",
    renderingMode: "3d",

    /** Called once by MapLibre when the layer is added. */
    onAdd(map, gl) {
      this.map = map;
      this.camera = new THREE.Camera();
      this.scene = new THREE.Scene();

      // Bright, neutral daylight. Mercator z is up, so the sun sits high above
      // and slightly south-west. (Intensities look high because three.js
      // lights are physical: an intensity of pi lights a white surface to 1.0,
      // and the models' own colours are fairly dark.)
      // (HemisphereLight's "sky" direction defaults to +Y, which would be
      // *south* here, so it has to be pointed at +Z explicitly.)
      const sky = new THREE.HemisphereLight(0xffffff, 0xb0b6c0, 3.6);
      sky.position.set(0, 0, 1);
      this.scene.add(sky);

      const sun = new THREE.DirectionalLight(0xfff4e0, 4.2);
      sun.position.set(-30, 40, 100);
      this.scene.add(sun);

      // Draw into MapLibre's own canvas / context.
      this.renderer = new THREE.WebGLRenderer({
        canvas: map.getCanvas(),
        context: gl,
        antialias: true
      });
      this.renderer.autoClear = false;
    },

    /** Called by MapLibre every frame. `matrix` is Mercator -> clip space. */
    render(gl, matrix) {
      const now = Date.now();
      const renderTime = now - renderDelayMs();

      const canvas = this.map.getCanvas();
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;

      projection.fromArray(matrix);

      // Precision: Mercator coordinates are 0..1 and one metre is only ~1e-8,
      // but the GPU works in 32-bit floats (about 7 digits). Put a plane at
      // its absolute position and every vertex snaps to a grid of 2-3 metres:
      // a 70 m plane turns into a lumpy, flickering mess (worse the smaller
      // the plane size multiplier). So the big numbers are handled here, in
      // 64-bit: models are placed relative to the map centre, and the same
      // shift is folded into the camera matrix (projection * translate(origin)),
      // which keeps every number that reaches the GPU small.
      const centre = this.map.transform.center;
      const origin = maplibregl.MercatorCoordinate.fromLngLat([centre.lng, centre.lat], 0);
      let visible = 0;

      aircraftStore.forEach((record, id) => {
        // 1. housekeeping ---------------------------------------------------
        if (now - record.lastSeen > CONFIG.staleTimeoutMs) {
          if (record.instance) this.scene.remove(record.instance);
          aircraftStore.delete(id);
          if (state.selectedId === id) state.selectedId = null;
          return;
        }

        record.screen = null;

        ensureModel(record, this.scene);

        if (!record.instance) return; // model still loading

        if (!matchesFilter(record)) {
          record.instance.visible = false;
          return;
        }

        // 2. where is it now? -----------------------------------------------
        const pos = sampleTrack(record.history, renderTime);

        const merc = maplibregl.MercatorCoordinate.fromLngLat(
          [pos.lng, pos.lat],
          pos.altFt * FEET_TO_METRES
        );

        // 3. place the model ------------------------------------------------
        const metre = merc.meterInMercatorCoordinateUnits();
        const scale = metre * CONFIG.sizeScale;

        placeModel(record.instance, merc, origin, scale, pos.heading);
        record.instance.visible = true;
        visible++;

        // 4. screen position for picking ------------------------------------
        record.screen = projectToScreen(merc, metre * CONFIG.sizeScale * (record.lengthM || 40), width, height);
        record.lngLat = [pos.lng, pos.lat];
      });

      this.visibleCount = visible;

      // 5. draw ---------------------------------------------------------------
      // (picking above used the absolute `projection`: JavaScript numbers are 64-bit)
      this.camera.projectionMatrix.copy(projection).multiply(scratchOrigin.makeTranslation(origin.x, origin.y, 0));

      this.renderer.resetState();
      this.renderer.render(this.scene, this.camera);

      this.map.triggerRepaint();
    }
  };
}

/**
 * Where on the canvas (CSS pixels) is a Mercator point, and how big does a
 * length of `lengthMerc` Mercator units look there?
 *
 * @returns {{x:number, y:number, r:number, depth:number}|null}
 *          r = suggested click radius; null if the point is behind the camera
 */
function projectToScreen(merc, lengthMerc, width, height) {
  clip.set(merc.x, merc.y, merc.z, 1).applyMatrix4(projection);
  if (clip.w <= 0) return null;

  const x = (clip.x / clip.w * 0.5 + 0.5) * width;
  const y = (0.5 - clip.y / clip.w * 0.5) * height;

  // Project a second point one plane-length to the east for the apparent size.
  clip.set(merc.x + lengthMerc, merc.y, merc.z, 1).applyMatrix4(projection);
  const x2 = (clip.x / clip.w * 0.5 + 0.5) * width;
  const y2 = (0.5 - clip.y / clip.w * 0.5) * height;
  const apparent = Math.hypot(x2 - x, y2 - y);

  return {
    x,
    y,
    r: Math.min(60, Math.max(14, apparent * 0.6)),
    depth: clip.z / clip.w
  };
}

/**
 * Which aircraft is at screen position (px, py)?
 * Uses the positions computed during the last frame, so it is instant.
 *
 * @returns {import("./state.js").AircraftRecord|null}
 */
export function pickAircraft(px, py) {
  let best = null;
  let bestScore = Infinity;

  aircraftStore.forEach((record) => {
    const s = record.screen;
    if (!s || !record.instance || !record.instance.visible) return;

    const distance = Math.hypot(s.x - px, s.y - py);
    if (distance > s.r) return;

    // Closest to the pointer wins; nearer-to-camera planes win ties.
    const score = distance / s.r + s.depth * 0.001;
    if (score < bestScore) {
      bestScore = score;
      best = record;
    }
  });

  return best;
}
