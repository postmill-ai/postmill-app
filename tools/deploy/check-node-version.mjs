#!/usr/bin/env node
/**
 * check-node-version.mjs
 *
 * Guards the Railway deploy config against drifting from the toolchain the
 * repository declares. `railway.toml` pins Node through nixpacks' `nixPkgs`;
 * the CI workflows and Dockerfiles use Node 24, and every workspace
 * `package.json` requires `>=24.0.0 <25.0.0`. If the nixpacks pin lags behind,
 * Railway deploys the app on an unsupported runtime (see KAN-1529 / KAN-1495).
 *
 * Checks:
 *   1. `railway.toml` has exactly one `nodejs_<major>` entry in `nixPkgs`.
 *   2. That major matches the lower bound of the root `engines.node`.
 *
 * Usage:
 *   node tools/deploy/check-node-version.mjs
 *
 * Exit codes:
 *   0  railway.toml matches engines.node
 *   1  mismatch or missing Node pin
 *   2  malformed config (cannot read/parse)
 *
 * No external dependencies (Node built-ins only).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

function fail(message) {
  console.error(`check-node-version: ${message}`);
  process.exit(1);
}

function readFile(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    console.error(`check-node-version: cannot read ${path}: ${error.message}`);
    process.exit(2);
  }
}

function readJson(path) {
  const contents = readFile(path);
  try {
    return JSON.parse(contents);
  } catch (error) {
    console.error(`check-node-version: cannot parse ${path}: ${error.message}`);
    process.exit(2);
  }
}

const packageJson = readJson(`${repoRoot}package.json`);
const range = packageJson.engines?.node;
const requiredMajor = /^\s*>=\s*(\d+)/.exec(range ?? '')?.[1];
if (!requiredMajor) {
  console.error(
    `check-node-version: package.json engines.node is missing or has no >= lower bound (got ${JSON.stringify(range)}).`,
  );
  process.exit(2);
}

const railway = readFile(`${repoRoot}railway.toml`);
const nixPkgs = /nixPkgs\s*=\s*\[([^\]]*)\]/.exec(railway)?.[1];
if (nixPkgs === undefined) {
  fail('railway.toml has no nixPkgs array; expected a nodejs_<major> pin.');
}

const pins = [...nixPkgs.matchAll(/['"]([^'"]+)['"]/g)]
  .map((match) => match[1])
  .filter((value) => /^nodejs[_-]/.test(value));

if (pins.length === 0) {
  fail(`railway.toml nixPkgs has no Node pin; add 'nodejs_${requiredMajor}'.`);
}
if (pins.length > 1) {
  fail(`railway.toml nixPkgs pins more than one Node package (${pins.join(', ')}).`);
}

const pinnedMajor = /^nodejs[_-](\d+)$/.exec(pins[0])?.[1];
if (!pinnedMajor) {
  fail(`railway.toml uses unrecognised Node package "${pins[0]}"; expected nodejs_${requiredMajor}.`);
}

if (pinnedMajor !== requiredMajor) {
  fail(
    `railway.toml pins ${pins[0]} but package.json engines.node is "${range}" (expected nodejs_${requiredMajor}).`,
  );
}

console.log(
  `check-node-version: railway.toml pins ${pins[0]}, matching package.json engines.node "${range}".`,
);
