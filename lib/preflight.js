/**
 * preflight.js - is this machine ready to run the app?
 *
 * One list of checks, shared by:
 *   - `npm run doctor` (scripts/doctor.js)  prints the result,
 *   - `npm run setup`  (scripts/setup.js)   prints it at the end,
 *   - `npm start`      (server.js)          logs the problems at start-up.
 *
 * Every check returns a problem as `{ id, message, fix }` or nothing at all.
 * Nothing here throws: a missing Python is a *finding*, not a crash.
 */

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const MIN_NODE_MAJOR = 18;

/** Run a command, never reject. Resolves { code, stdout, stderr, error }. */
function run(command, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve({ stdout, stderr, ...result });
    };

    let child;
    try {
      child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      return done({ code: null, error });
    }

    const timer = setTimeout(() => {
      child.kill();
      done({ code: null, error: new Error("timed out") });
    }, timeoutMs);

    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => { clearTimeout(timer); done({ code: null, error }); });
    child.on("close", (code) => { clearTimeout(timer); done({ code }); });
  });
}

function checkNode() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major >= MIN_NODE_MAJOR) return null;
  return {
    id: "node",
    message: `Node.js ${process.versions.node} is too old (version ${MIN_NODE_MAJOR} or newer is needed).`,
    fix: "Install a current Node.js LTS from https://nodejs.org"
  };
}

function checkNodePackages(root) {
  if (fs.existsSync(path.join(root, "node_modules", "express"))) return null;
  return {
    id: "node-packages",
    message: "The Node packages are not installed.",
    fix: "Run: npm run setup"
  };
}

async function checkPython(python) {
  const result = await run(python, ["-c", "import FlightRadarAPI"]);

  if (result.error && result.error.code === "ENOENT") {
    return {
      id: "python",
      message: `Python was not found (tried "${python}").`,
      fix: "Install Python 3.8 or newer from https://www.python.org, then run: npm run setup"
    };
  }
  if (result.code !== 0) {
    return {
      id: "python-package",
      message: `Python is there ("${python}") but the FlightRadarAPI package is not installed in it.`,
      fix: "Run: npm run setup   (it creates .venv and installs requirements.txt)"
    };
  }
  return null;
}

function checkModels(root) {
  const dir = path.join(root, "models", "gltf2");
  let count = 0;
  try {
    count = fs.readdirSync(dir).filter((name) => name.endsWith(".glb")).length;
  } catch (_) {
    count = 0;
  }
  if (count > 0) return null;
  return {
    id: "models",
    message: "The 3D models have not been converted yet, so no aircraft can be drawn.",
    fix: "Run: npm run convert-models   (or npm run setup)"
  };
}

/**
 * Run all checks.
 *
 * @param {{root: string, python: string}} options
 * @returns {Promise<Array<{id: string, message: string, fix: string}>>}
 */
async function checkEnvironment({ root, python }) {
  const problems = [];
  const add = (problem) => { if (problem) problems.push(problem); };

  add(checkNode());
  add(checkNodePackages(root));
  add(await checkPython(python));
  add(checkModels(root));

  return problems;
}

module.exports = { checkEnvironment, run, MIN_NODE_MAJOR };
