#!/usr/bin/env node
/**
 * setup.js - one command that makes a fresh checkout ready to run.
 *
 *     npm run setup
 *
 * It uses only what ships with Node, so it works before `npm install`.
 * Steps (each one is skipped if it is already done, so it is safe to re-run):
 *
 *   1. check the Node.js version
 *   2. npm install                         (Express, the model converter)
 *   3. create .venv and install the Python package FlightRadarAPI
 *   4. convert the 3D models (glTF 1.0 -> 2.0) into models/gltf2/
 *   5. run the same checks as `npm run doctor`
 *
 * Options:   --skip-models   do not convert the models (CI / quick tests)
 */

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { venvPython } = require("../lib/python");
const { checkEnvironment, MIN_NODE_MAJOR } = require("../lib/preflight");

const ROOT = path.join(__dirname, "..");
const SKIP_MODELS = process.argv.includes("--skip-models");
const IS_WINDOWS = process.platform === "win32";

const STEPS = SKIP_MODELS ? 4 : 5;
let step = 0;
const heading = (text) => console.log(`\n[${++step}/${STEPS}] ${text}`);

function fail(message, hint) {
  console.error(`\n  ✗ ${message}`);
  if (hint) console.error(`    ${hint}`);
  console.error("\nSetup stopped. Fix the problem above and run `npm run setup` again.");
  process.exit(1);
}

/** Run a command with its output shown. Returns true on success. */
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    stdio: "inherit",
    // npm is npm.cmd on Windows, which only a shell can start.
    shell: IS_WINDOWS && command === "npm",
    ...options
  });
  return result.status === 0;
}

/** Run quietly and return { ok, stdout }. */
function probe(command, args) {
  const result = spawnSync(command, args, { cwd: ROOT, encoding: "utf8" });
  return { ok: result.status === 0, stdout: (result.stdout || "").trim() };
}

// ---- 1. Node ------------------------------------------------------------

function checkNode() {
  heading("Checking Node.js");
  const major = Number(process.versions.node.split(".")[0]);
  if (major < MIN_NODE_MAJOR) {
    fail(
      `Node.js ${process.versions.node} is too old (need ${MIN_NODE_MAJOR} or newer).`,
      "Install the current LTS from https://nodejs.org"
    );
  }
  console.log(`  ✓ Node.js ${process.versions.node}`);
}

// ---- 2. npm packages ----------------------------------------------------

function installNodePackages() {
  heading("Installing the Node packages");
  const present = fs.existsSync(path.join(ROOT, "node_modules", "express")) &&
    fs.existsSync(path.join(ROOT, "node_modules", "gltf-pipeline"));
  if (present) {
    console.log("  ✓ already installed");
    return;
  }
  // `npm ci` follows package-lock.json exactly; fall back to `npm install`.
  const hasLock = fs.existsSync(path.join(ROOT, "package-lock.json"));
  if (!run("npm", [hasLock ? "ci" : "install"]) && !run("npm", ["install"])) {
    fail("npm could not install the packages.", "Check your internet connection and that npm works (`npm -v`).");
  }
}

// ---- 3. Python ----------------------------------------------------------

/** Find a Python 3.8+ on the PATH. Returns [command, ...leadingArgs] or null. */
function findPython() {
  const candidates = [];
  if (process.env.PYTHON) candidates.push([process.env.PYTHON]);
  candidates.push(["python3"], ["python"]);
  if (IS_WINDOWS) candidates.push(["py", "-3"]);

  for (const [command, ...lead] of candidates) {
    const result = probe(command, [...lead, "-c", "import sys; print('%d.%d' % sys.version_info[:2])"]);
    if (!result.ok) continue;
    const [major, minor] = result.stdout.split(".").map(Number);
    if (major === 3 && minor >= 8) return { command, lead, version: result.stdout };
  }
  return null;
}

function setUpPython() {
  heading("Setting up Python (a private environment in .venv)");
  const venv = venvPython(ROOT);

  if (!fs.existsSync(venv)) {
    const python = findPython();
    if (!python) {
      fail(
        "Python 3.8 or newer was not found.",
        IS_WINDOWS
          ? "Install it from https://www.python.org (tick \"Add python.exe to PATH\")."
          : "Install it (macOS: `brew install python`; Ubuntu/Debian: `sudo apt install python3 python3-venv`)."
      );
    }
    console.log(`  Using Python ${python.version}`);
    if (!run(python.command, [...python.lead, "-m", "venv", ".venv"])) {
      fail(
        "Could not create the virtual environment.",
        "On Ubuntu/Debian install the venv module: `sudo apt install python3-venv`, then run setup again."
      );
    }
  } else {
    console.log("  ✓ .venv already exists");
  }

  const ok = run(venv, [
    "-m", "pip", "install", "--disable-pip-version-check", "--quiet", "-r", "requirements.txt"
  ]);
  if (!ok) fail("pip could not install requirements.txt.", "Check your internet connection and try again.");
  console.log("  ✓ FlightRadarAPI installed");
}

// ---- 4. Models ----------------------------------------------------------

function convertModels() {
  heading("Converting the 3D models (first time only, about a minute)");
  if (!run(process.execPath, [path.join("tools", "convert-models.js")])) {
    fail("The model conversion failed.", "Run `npm run convert-models` to see the error.");
  }
}

// ---- 5. Final check -----------------------------------------------------

async function finalCheck() {
  heading("Checking everything");
  const problems = await checkEnvironment({ root: ROOT, python: venvPython(ROOT) });
  const relevant = SKIP_MODELS ? problems.filter((p) => p.id !== "models") : problems;

  if (relevant.length) {
    for (const problem of relevant) console.error(`  ✗ ${problem.message}\n    ${problem.fix}`);
    process.exit(1);
  }
  console.log("  ✓ all good");
  console.log("\nDone. Start the app with:\n\n    npm start\n\nthen open http://localhost:3000");
}

(async () => {
  checkNode();
  installNodePackages();
  setUpPython();
  if (!SKIP_MODELS) convertModels();
  await finalCheck();
})().catch((error) => fail(error.message));
