/**
 * python.js - which Python runs flight_bridge.py.
 *
 * Used by server.js (to run the bridge) and by scripts/setup.js and
 * scripts/doctor.js (to create / check the environment), so all three agree.
 *
 * Order: $FR_PYTHON (explicit choice) > the project's own virtual
 * environment `.venv` > `python3` / `python` from the PATH.
 */

const fs = require("node:fs");
const path = require("node:path");

/** Where `python -m venv .venv` puts the interpreter on this platform. */
function venvPython(root) {
  return path.join(
    root,
    ".venv",
    process.platform === "win32" ? "Scripts/python.exe" : "bin/python"
  );
}

/** The interpreter the app should use. */
function resolvePython(root) {
  if (process.env.FR_PYTHON) return process.env.FR_PYTHON;

  const venv = venvPython(root);
  if (fs.existsSync(venv)) return venv;

  return process.platform === "win32" ? "python" : "python3";
}

module.exports = { resolvePython, venvPython };
