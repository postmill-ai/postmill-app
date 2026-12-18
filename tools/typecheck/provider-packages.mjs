#!/usr/bin/env node
/**
 * Type-check every provider workspace that ships its own tsconfig.
 *
 * Provider packages are built as part of the backend/frontend programs, which
 * never include their specs, so a spec type error can pass CI unnoticed. This
 * gate runs `tsc --noEmit` against each package's own tsconfig (specs included)
 * and fails if any package does not compile.
 *
 * `--incremental false` keeps the gate deterministic on a warm checkout: a
 * cached `.tsbuildinfo` must not let a newly-broken spec report success.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const providersDir = join(repoRoot, 'libraries', 'providers');
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

const packages = readdirSync(providersDir, { withFileTypes: true })
  .filter(
    (entry) =>
      entry.isDirectory() &&
      existsSync(join(providersDir, entry.name, 'tsconfig.json')),
  )
  .map((entry) => entry.name)
  .sort();

if (packages.length === 0) {
  console.error('No provider packages with a tsconfig.json were found.');
  process.exit(1);
}

console.log(
  `Type-checking ${packages.length} provider package(s): ${packages.join(', ')}`,
);

const failed = [];

for (const name of packages) {
  const config = join('libraries', 'providers', name, 'tsconfig.json');
  console.log(`\n> tsc -p ${config} --noEmit`);

  const result = spawnSync(
    pnpm,
    ['exec', 'tsc', '-p', config, '--noEmit', '--incremental', 'false'],
    { cwd: repoRoot, stdio: 'inherit' },
  );

  if (result.error) {
    console.error(`Failed to run tsc for ${name}:`, result.error);
    failed.push(name);
  } else if (result.status !== 0) {
    failed.push(name);
  }
}

if (failed.length > 0) {
  console.error(
    `\nProvider type-check failed for: ${failed.join(', ')}`,
  );
  process.exit(1);
}

console.log('\nAll provider packages type-check cleanly.');
