// Fails when a Tauri npm package and its Rust crate are on different major.minor
// versions. `tauri build` and `tauri dev` refuse to run then, but the other checks pass,
// so a dependency update could otherwise only break at release time.
//
// Compares the installed npm packages (node_modules) with src-tauri/Cargo.lock:
// @tauri-apps/api with tauri, and @tauri-apps/plugin-<name> with tauri-plugin-<name>.

import { readFileSync } from "node:fs";

const readJson = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const pkg = readJson("../package.json");
const lock = readFileSync(new URL("../src-tauri/Cargo.lock", import.meta.url), "utf8");

// Every version of each crate in the lock file.
const crates = new Map();
for (const block of lock.split("[[package]]")) {
  const name = block.match(/^name = "([^"]+)"$/m)?.[1];
  const version = block.match(/^version = "([^"]+)"$/m)?.[1];
  if (!name || !version) continue;
  crates.set(name, [...(crates.get(name) ?? []), version]);
}

const majorMinor = (version) => version.split(".").slice(0, 2).join(".");

function crateFor(npmName) {
  if (npmName === "@tauri-apps/api") return "tauri";
  const plugin = npmName.match(/^@tauri-apps\/plugin-(.+)$/)?.[1];
  return plugin ? `tauri-plugin-${plugin}` : null;
}

const problems = [];
for (const npmName of Object.keys(pkg.dependencies ?? {})) {
  const crate = crateFor(npmName);
  if (!crate) continue;
  // Read from node_modules directly: a package's "exports" can hide its package.json.
  const npmVersion = readJson(`../node_modules/${npmName}/package.json`).version;
  const rustVersions = crates.get(crate) ?? [];
  if (rustVersions.length === 0) {
    problems.push(`${npmName} ${npmVersion}: no ${crate} crate in Cargo.lock`);
  } else if (!rustVersions.some((v) => majorMinor(v) === majorMinor(npmVersion))) {
    problems.push(`${npmName} ${npmVersion} : ${crate} ${rustVersions.join(", ")}`);
  } else {
    console.log(`ok  ${npmName} ${npmVersion} : ${crate} ${rustVersions.join(", ")}`);
  }
}

if (problems.length > 0) {
  console.error("\nTauri npm packages and Rust crates must be on the same major.minor version:");
  for (const p of problems) console.error(`  ${p}`);
  console.error("\nUpdate the crate in src-tauri/Cargo.toml (and cargo update) or the npm package to match.");
  process.exit(1);
}
