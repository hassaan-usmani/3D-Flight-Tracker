/**
 * models.js - loading and preparing the 3D aircraft models.
 *
 * Source files live in models/ (glTF 1.0). `npm run convert-models` converts
 * them to glTF 2.0 in models/gltf2/, which the server exposes as /models/*.glb
 * and which this module loads with three.js' GLTFLoader.
 *
 * Every model is loaded lazily the first time an aircraft of that type shows
 * up, then "baked" once into a lightweight prototype:
 *
 *   - all node transforms are applied to the vertices,
 *   - the ~30-100 original meshes are merged by material/texture into a
 *     handful of meshes (an A320 goes from 31 draw calls to ~3), which keeps
 *     90+ planes on screen fast,
 *   - the model is centred horizontally and its lowest point (wheels) is put
 *     on y = 0, so an aircraft at altitude 0 stands on the ground,
 *   - nothing is rescaled: the files are modelled in metres, so an A320 is
 *     really ~37 m long (checked with tools/analyse-models.html).
 *
 * Model convention (verified for all 40 models): +Y is up, the nose points to
 * -Z, the wings extend along X. layer.js relies on this.
 *
 * Each plane on screen is a cheap clone of its prototype that shares
 * geometry and materials, so adding/removing planes never allocates GPU data.
 */

import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

const loader = new GLTFLoader();

/** @type {Set<string>} model keys the server says exist */
let available = new Set();

/** key -> Promise<Prototype>; makes sure each file is only loaded once */
const prototypes = new Map();

/**
 * @typedef {Object} Prototype
 * @property {string} key
 * @property {THREE.Group} object  baked, ready to clone
 * @property {number} lengthM      nose-to-tail length in metres
 * @property {number} spanM        wing span in metres
 * @property {number} heightM
 */

/** Ask the server which model files exist. Call once at start-up. */
export async function loadModelIndex() {
  const response = await fetch("/api/models");
  if (!response.ok) throw new Error(`/api/models -> HTTP ${response.status}`);
  available = new Set(await response.json());
  return available;
}

/** @returns {Set<string>} keys of the models that exist */
export function availableModels() {
  return available;
}

/**
 * Get (loading it if necessary) the prototype for a model key.
 * @param {string} key  e.g. "a320"
 * @returns {Promise<Prototype>}
 */
export function getPrototype(key) {
  let promise = prototypes.get(key);

  if (!promise) {
    promise = loader
      .loadAsync(`/models/${key}.glb`)
      .then((gltf) => bake(key, gltf.scene));

    // If loading fails, forget it so a later aircraft can retry.
    promise.catch(() => prototypes.delete(key));
    prototypes.set(key, promise);
  }

  return promise;
}

/**
 * Create a new on-screen instance of a prototype.
 * Cheap: geometry and materials are shared with the prototype.
 *
 * @param {Prototype} prototype
 * @returns {THREE.Group}
 */
export function createInstance(prototype) {
  const holder = new THREE.Group();
  holder.add(prototype.object.clone(true));

  // layer.js writes the transform by hand every frame.
  holder.matrixAutoUpdate = false;

  return holder;
}

// ----------------------------------------------------------------------
// Baking
// ----------------------------------------------------------------------

const ROUGHNESS = 0.7;
const METALNESS = 0.05;

/**
 * Turn a freshly loaded glTF scene into a compact Prototype (see top of file).
 *
 * @param {string} key
 * @param {THREE.Object3D} root  `gltf.scene`
 * @returns {Prototype}
 */
function bake(key, root) {
  root.updateMatrixWorld(true);

  /** merge bucket id -> { material, geometries[] } */
  const buckets = new Map();
  const box = new THREE.Box3();

  root.traverse((node) => {
    if (!node.isMesh || !node.geometry.attributes.position) return;

    const geometry = bakeGeometry(node);
    const material = node.material;

    // Opaque materials that only differ in colour share one bucket (the
    // colour is stored per vertex). Textured and see-through materials keep
    // their own bucket so they still look right.
    const transparent = material.transparent || material.opacity < 1;
    const bucketId = transparent
      ? `t:${material.uuid}`
      : `o:${material.map ? material.map.uuid : "plain"}:${material.side}:${material.alphaTest}`;

    let bucket = buckets.get(bucketId);
    if (!bucket) {
      bucket = { material, geometries: [] };
      buckets.set(bucketId, bucket);
    }
    bucket.geometries.push(geometry);

    geometry.computeBoundingBox();
    box.union(geometry.boundingBox);
  });

  if (buckets.size === 0) {
    throw new Error(`Model "${key}" contains no meshes`);
  }

  // Centre on x/z and put the lowest point on the ground.
  const centre = box.getCenter(new THREE.Vector3());
  const shift = new THREE.Matrix4().makeTranslation(-centre.x, -box.min.y, -centre.z);

  const object = new THREE.Group();
  object.name = key;

  for (const { material, geometries } of buckets.values()) {
    geometries.forEach((g) => g.applyMatrix4(shift));

    const merged =
      geometries.length === 1 ? geometries[0] : mergeGeometries(geometries, false);

    const mesh = new THREE.Mesh(merged, makeMaterial(material));
    mesh.name = `${key}-part`;
    object.add(mesh);
  }

  const size = box.getSize(new THREE.Vector3());

  // The original scene (cloned geometries, original materials) is not needed
  // any more. Textures stay alive: the new materials reference them.
  root.traverse((node) => {
    if (node.isMesh) {
      node.geometry.dispose();
      [].concat(node.material).forEach((m) => m.dispose());
    }
  });

  return {
    key,
    object,
    lengthM: size.z,
    spanM: size.x,
    heightM: size.y
  };
}

/**
 * Copy of a mesh's geometry with its world transform applied and with the
 * attributes normalised so different meshes can be merged:
 * position, normal, uv (zeros if missing) and a per-vertex colour taken from
 * the material colour. Always indexed.
 *
 * @param {THREE.Mesh} mesh
 * @returns {THREE.BufferGeometry}
 */
function bakeGeometry(mesh) {
  const source = mesh.geometry;
  const geometry = new THREE.BufferGeometry();
  const count = source.attributes.position.count;

  geometry.setAttribute("position", source.attributes.position.clone());

  geometry.setAttribute(
    "uv",
    source.attributes.uv
      ? source.attributes.uv.clone()
      : new THREE.BufferAttribute(new Float32Array(count * 2), 2)
  );

  // Index (create a trivial one for non-indexed geometry)
  if (source.index) {
    geometry.setIndex(source.index.clone());
  } else {
    geometry.setIndex([...Array(count).keys()]);
  }

  if (source.attributes.normal) {
    geometry.setAttribute("normal", source.attributes.normal.clone());
  }

  // Mirrored node transforms (negative determinant) flip triangle winding.
  // three.js compensates at draw time for meshes, but not once the transform
  // is baked into vertices, so flip the winding ourselves.
  const mirrored = mesh.matrixWorld.determinant() < 0;

  geometry.applyMatrix4(mesh.matrixWorld);

  if (mirrored) flipWinding(geometry);
  if (!geometry.attributes.normal) geometry.computeVertexNormals();

  // Per-vertex colour = material colour (linear space)
  const colour = mesh.material.color || new THREE.Color(1, 1, 1);
  const colours = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    colours[i * 3] = colour.r;
    colours[i * 3 + 1] = colour.g;
    colours[i * 3 + 2] = colour.b;
  }
  geometry.setAttribute("color", new THREE.BufferAttribute(colours, 3));

  return geometry;
}

/** Swap two vertices of every triangle so front faces become back faces. */
function flipWinding(geometry) {
  const index = geometry.index;
  for (let i = 0; i < index.count; i += 3) {
    const b = index.getX(i + 1);
    const c = index.getX(i + 2);
    index.setX(i + 1, c);
    index.setX(i + 2, b);
  }
  index.needsUpdate = true;
}

/**
 * Shared material for a merged bucket: keeps the original texture and
 * transparency, takes the colour from the vertices (see bakeGeometry).
 */
function makeMaterial(original) {
  const material = new THREE.MeshStandardMaterial({
    map: original.map || null,
    vertexColors: true,
    side: original.side,
    roughness: ROUGHNESS,
    metalness: METALNESS,
    transparent: original.transparent || original.opacity < 1,
    opacity: original.opacity,
    alphaTest: original.alphaTest
  });

  // Glass must not hide what is behind it from the depth buffer.
  if (material.transparent) material.depthWrite = false;

  return material;
}
