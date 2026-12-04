#!/usr/bin/env node
/**
 * doctor.js - "why does it not work on this machine?"
 *
 *     npm run doctor
 *
 * Runs the same checks the server runs at start-up (lib/preflight.js) and
 * prints what is wrong together with the command that fixes it. Exit code 0
 * means everything is fine.
 */

const path = require("node:path");
const { resolvePython } = require("../lib/python");
const { checkEnvironment, run } = require("../lib/preflight");

const ROOT = path.join(__dirname, "..");

(async () => {
  const python = resolvePython(ROOT);
  const version = await run(python, ["--version"]);

  console.log(`Node.js  ${process.versions.node}`);
  console.log(`Python   ${version.code === 0 ? (version.stdout || version.stderr).trim() : "not found"}  (${python})`);

  const problems = await checkEnvironment({ root: ROOT, python });
  if (problems.length === 0) {
    console.log("\nEverything looks good. Start the app with: npm start");
    return;
  }

  console.log("");
  for (const problem of problems) console.log(`✗ ${problem.message}\n  ${problem.fix}\n`);
  process.exitCode = 1;
})();
