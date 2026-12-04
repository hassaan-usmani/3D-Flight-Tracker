#!/usr/bin/env node
/**
 * One-off model converter.
 *
 * The aircraft models in `models/` are glTF **1.0** files (written by
 * collada2gltf). Three.js' GLTFLoader only understands glTF **2.0**, so this
 * script upgrades every model with Cesium's `gltf-pipeline` and writes the
 * result as a binary .glb into `models/gltf2/`.
 *
 * The original files are never modified. Re-run it whenever you add models:
 *
 *     npm run convert-models
 *
 * Files that are already up to date (output newer than input) are skipped.
 * `millennium_falcon.gltf` is skipped on purpose: it is a 31 MB novelty model
 * and not an aircraft the app can ever pick.
 */

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const SRC_DIR = path.join(__dirname, "..", "models");
const OUT_DIR = path.join(SRC_DIR, "gltf2");
const SKIP = new Set(["millennium_falcon.gltf"]);

// Run gltf-pipeline's script with this very Node: no .bin shims, which cannot
// be started directly on Windows.
const pipelineScript = path.join(
  __dirname, "..", "node_modules", "gltf-pipeline", "bin", "gltf-pipeline.js"
);

if (!fs.existsSync(pipelineScript)) {
  console.error("gltf-pipeline is not installed. Run `npm install` (or `npm run setup`) first.");
  process.exit(1);
}

fs.mkdirSync(OUT_DIR, { recursive: true });

const inputs = fs
  .readdirSync(SRC_DIR)
  .filter((name) => /\.(glb|gltf)$/i.test(name) && !SKIP.has(name))
  .sort();

let converted = 0;
let skipped = 0;
const failures = [];

for (const name of inputs) {
  const input = path.join(SRC_DIR, name);
  const output = path.join(OUT_DIR, name.replace(/\.(glb|gltf)$/i, ".glb"));

  if (
    fs.existsSync(output) &&
    fs.statSync(output).mtimeMs >= fs.statSync(input).mtimeMs
  ) {
    skipped++;
    continue;
  }

  try {
    // -b/--binary makes sure a .gltf input still comes out as a single .glb
    execFileSync(process.execPath, [pipelineScript, "-i", input, "-o", output, "-b"], {
      stdio: ["ignore", "ignore", "pipe"]
    });
    converted++;
    console.log(`converted ${name}`);
  } catch (error) {
    failures.push(name);
    console.error(`FAILED    ${name}: ${error.message}`);
  }
}

console.log(
  `\n${converted} converted, ${skipped} up to date, ${failures.length} failed`
);
process.exit(failures.length ? 1 : 0);
