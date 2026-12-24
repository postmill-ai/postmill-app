// Vendored in postmill-app and postmill-templates: keep this file byte-identical in both
// repositories, port every change to both in the same change set, and run
// `node --test tools/check-lockfile-policy.test.mjs` in each (see AGENTS.md).
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLockfilePackages, parseWorkspacePolicy } from './lockfile-yaml.mjs';

const REQUIRED_MINIMUM_RELEASE_AGE = 1440;
const REQUIRED_TRUST_POLICY = 'no-downgrade';
const REGISTRY_URL = 'https://registry.npmjs.org';
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function parsePackageKey(key) {
  const peerStart = key.indexOf('(');
  const dependencyPath = peerStart === -1 ? key : key.slice(0, peerStart);
  const nameEnd = dependencyPath.startsWith('@')
    ? dependencyPath.indexOf('@', dependencyPath.indexOf('/') + 1)
    : dependencyPath.indexOf('@');
  if (nameEnd <= 0 || nameEnd === dependencyPath.length - 1) {
    throw new Error(`Invalid pnpm package key: ${key}`);
  }

  let name = dependencyPath.slice(0, nameEnd);
  let version = dependencyPath.slice(nameEnd + 1);
  if (version.startsWith('npm:')) {
    const alias = version.slice(4);
    const aliasVersionSeparator = alias.lastIndexOf('@');
    if (aliasVersionSeparator <= 0 || aliasVersionSeparator === alias.length - 1) {
      throw new Error(`Invalid npm alias in pnpm package key: ${key}`);
    }
    name = alias.slice(0, aliasVersionSeparator);
    version = alias.slice(aliasVersionSeparator + 1);
  }
  if (!/^(?:@[^/@\s]+\/[^/@\s]+|[^/@\s]+)$/.test(name)) {
    throw new Error(`Invalid package name in pnpm package key: ${key}`);
  }
  return { name, version, id: `${name}@${version}` };
}

function packageEntries(lockfileText, lockfilePath = 'pnpm-lock.yaml') {
  let packages;
  try {
    packages = parseLockfilePackages(lockfileText);
  } catch (error) {
    throw new Error(`${lockfilePath}: ${error.message}`, { cause: error });
  }
  if (!packages || Object.keys(packages).length === 0) {
    throw new Error(`${lockfilePath} has no packages object`);
  }
  return Object.entries(packages);
}

function resolutionSignature(entry) {
  return JSON.stringify({
    integrity: entry?.resolution?.integrity ?? null,
    tarball: entry?.resolution?.tarball ?? null,
    repo: entry?.resolution?.repo ?? null,
    commit: entry?.resolution?.commit ?? null,
    path: entry?.resolution?.path ?? null,
    type: entry?.resolution?.type ?? null,
  });
}

export function changedPackageVersions(baseLockfileText, currentLockfileText, lockfilePath = 'pnpm-lock.yaml') {
  const baseResolutions = new Map();
  for (const [key, entry] of packageEntries(baseLockfileText, lockfilePath)) {
    const { id } = parsePackageKey(key);
    if (!baseResolutions.has(id)) {
      baseResolutions.set(id, new Set());
    }
    baseResolutions.get(id).add(resolutionSignature(entry));
  }

  const changed = new Map();
  for (const [key, entry] of packageEntries(currentLockfileText, lockfilePath)) {
    const identity = parsePackageKey(key);
    if (
      entry?.resolution?.type === 'directory' ||
      identity.version.startsWith('link:')
    ) {
      continue;
    }
    const baseEntryResolutions = baseResolutions.get(identity.id);
    if (!baseEntryResolutions || !baseEntryResolutions.has(resolutionSignature(entry))) {
      changed.set(identity.id, {
        ...identity,
        resolution: entry?.resolution ?? {},
        nonRegistry: !SEMVER_PATTERN.test(identity.version),
      });
    }
  }
  return [...changed.values()].sort((left, right) => left.id.localeCompare(right.id));
}

function exactExclusions(value, settingName, workspacePath) {
  if (value === undefined || value === null) {
    return new Set();
  }
  if (!Array.isArray(value)) {
    throw new Error(`${workspacePath}: ${settingName} must be an array of exact name@version selectors`);
  }
  return new Set(value.map((selector) => {
    if (typeof selector === 'string' && !selector.includes('(')) {
      try {
        const parsed = parsePackageKey(selector);
        const isExactVersion = SEMVER_PATTERN.test(parsed.version);
        if (isExactVersion && parsed.id === selector) return selector;
      } catch {
        // Report the policy setting below rather than a generic package-key error.
      }
    }
    throw new Error(`${workspacePath}: ${settingName} entry is not an exact name@version selector: ${String(selector)}`);
  }));
}

export function readPolicy(workspaceText, workspacePath = 'pnpm-workspace.yaml') {
  const workspace = parseWorkspacePolicy(workspaceText);
  if (
    !workspace ||
    typeof workspace !== 'object' ||
    Object.keys(workspace).length === 0
  ) {
    throw new Error(`${workspacePath} is empty`);
  }
  if (!Number.isFinite(workspace.minimumReleaseAge) || workspace.minimumReleaseAge < REQUIRED_MINIMUM_RELEASE_AGE) {
    throw new Error(`${workspacePath}: minimumReleaseAge must be at least ${REQUIRED_MINIMUM_RELEASE_AGE} minutes`);
  }
  if (workspace.trustPolicy !== REQUIRED_TRUST_POLICY) {
    throw new Error(`${workspacePath}: trustPolicy must be ${REQUIRED_TRUST_POLICY}`);
  }
  return {
    workspacePath,
    minimumReleaseAge: workspace.minimumReleaseAge,
    minimumReleaseAgeExclude: exactExclusions(workspace.minimumReleaseAgeExclude, 'minimumReleaseAgeExclude', workspacePath),
    trustPolicyExclude: exactExclusions(workspace.trustPolicyExclude, 'trustPolicyExclude', workspacePath),
  };
}

function isPrerelease(version) {
  return version.slice(0, version.indexOf('+') === -1 ? version.length : version.indexOf('+')).includes('-');
}

export function trustLevel(manifest) {
  if (manifest?._npmUser && typeof manifest._npmUser === 'object' && manifest._npmUser.trustedPublisher) {
    return 2;
  }
  if (manifest?.dist?.attestations?.provenance) {
    return 1;
  }
  return 0;
}

function trustLabel(level) {
  return ['no trust evidence', 'provenance attestation', 'trusted publisher'][level];
}

function publicationTime(packument, name, version) {
  const value = packument?.time?.[version];
  const timestamp = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(timestamp)) {
    throw new Error(`Registry metadata has no valid publication time for ${name}@${version}`);
  }
  return timestamp;
}

function manifestIntegrity(manifest) {
  if (typeof manifest?.dist?.integrity === 'string' && manifest.dist.integrity) {
    return manifest.dist.integrity;
  }
  const shasum = manifest?.dist?.shasum;
  if (typeof shasum === 'string' && /^[a-f0-9]{40}$/i.test(shasum)) {
    return `sha1-${Buffer.from(shasum, 'hex').toString('base64')}`;
  }
  return undefined;
}

export function checkPackagePolicy(pkg, packument, policy, now) {
  const failures = [];
  if (!SEMVER_PATTERN.test(pkg.version)) {
    return [`${pkg.id} has a non-registry version or resolution; changed packages must use an exact npm version from ${REGISTRY_URL}.`];
  }
  const currentManifest = packument?.versions?.[pkg.version];
  if (!currentManifest || typeof currentManifest !== 'object') {
    throw new Error(`Registry metadata has no version manifest for ${pkg.id}`);
  }

  const tarball = pkg.resolution?.tarball;
  let registryTarball = false;
  if (typeof tarball === 'string') {
    try {
      registryTarball = new URL(tarball).origin === REGISTRY_URL;
    } catch {
      registryTarball = false;
    }
  }
  if (pkg.resolution?.repo || (tarball !== undefined && !registryTarball)) {
    failures.push(`${pkg.id} has a non-registry resolution; changed packages must resolve from ${REGISTRY_URL}.`);
  }
  if (pkg.resolution?.integrity !== manifestIntegrity(currentManifest)) {
    failures.push(`${pkg.id} lockfile integrity does not match the npm dist.integrity.`);
  }

  const publishedAt = publicationTime(packument, pkg.name, pkg.version);
  if (!policy.minimumReleaseAgeExclude.has(pkg.id)) {
    const ageMinutes = (now - publishedAt) / 60000;
    if (ageMinutes < policy.minimumReleaseAge) {
      failures.push(`${pkg.id} was published ${ageMinutes.toFixed(1)} minutes ago; minimumReleaseAge is ${policy.minimumReleaseAge} minutes. Add an exact minimumReleaseAgeExclude entry in ${policy.workspacePath} only for a reviewed urgent bump.`);
    }
  }

  if (policy.trustPolicyExclude.has(pkg.id)) {
    return failures;
  }
  const currentTrust = trustLevel(currentManifest);
  let strongestEarlierTrust = 0;
  let strongestEarlierVersion;
  for (const [earlierVersion, earlierManifest] of Object.entries(packument.versions)) {
    if (earlierVersion === pkg.version || (!isPrerelease(pkg.version) && isPrerelease(earlierVersion))) {
      continue;
    }
    const earlierTime = packument?.time?.[earlierVersion];
    const earlierTimestamp = typeof earlierTime === 'string' ? Date.parse(earlierTime) : Number.NaN;
    if (!Number.isFinite(earlierTimestamp) || earlierTimestamp >= publishedAt) {
      continue;
    }
    const earlierTrust = trustLevel(earlierManifest);
    if (earlierTrust > strongestEarlierTrust) {
      strongestEarlierTrust = earlierTrust;
      strongestEarlierVersion = earlierVersion;
    }
  }
  if (currentTrust < strongestEarlierTrust) {
    failures.push(`${pkg.id} has ${trustLabel(currentTrust)}, but earlier ${pkg.name}@${strongestEarlierVersion} has ${trustLabel(strongestEarlierTrust)}. Add an exact trustPolicyExclude entry in ${policy.workspacePath} only after reviewing the downgrade.`);
  }
  return failures;
}

async function mapLimit(values, limit, callback) {
  const results = new Array(values.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (nextIndex < values.length) {
      const index = nextIndex++;
      results[index] = await callback(values[index]);
    }
  }));
  return results;
}

export async function evaluateLockfilePolicy({
  baseLockfileText,
  currentLockfileText,
  workspaceText,
  lockfilePath = 'pnpm-lock.yaml',
  workspacePath = 'pnpm-workspace.yaml',
  now = Date.now(),
  fetchPackument,
}) {
  const policy = readPolicy(workspaceText, workspacePath);
  const changed = changedPackageVersions(baseLockfileText, currentLockfileText, lockfilePath);
  const packuments = new Map();
  const failures = await mapLimit(changed, 4, async (pkg) => {
    if (pkg.nonRegistry) {
      return [`${pkg.id} has a non-semver, non-registry resolution; changed packages must use an exact npm release from ${REGISTRY_URL}.`];
    }
    if (!packuments.has(pkg.name)) {
      packuments.set(pkg.name, Promise.resolve(fetchPackument(pkg.name)));
    }
    return checkPackagePolicy(pkg, await packuments.get(pkg.name), policy, now);
  });
  return { changed, failures: failures.flat() };
}

function registryPackageUrl(name) {
  const encoded = name.startsWith('@')
    ? `@${name.slice(1).split('/').map(encodeURIComponent).join('%2F')}`
    : encodeURIComponent(name);
  return `${REGISTRY_URL}/${encoded}`;
}

export async function fetchNpmPackument(
  name,
  fetchImpl = fetch,
  { attempts = 4, timeoutMs = 60000, backoffMs = 250 } = {},
) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    let response;
    try {
      response = await fetchImpl(registryPackageUrl(name), {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (attempt === attempts - 1) {
        throw new Error(`Registry metadata request failed for ${name}: ${error.message}`, { cause: error });
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, backoffMs * 2 ** attempt));
      continue;
    }
    if (response.ok) return response.json();
    const retryable = response.status === 429 || response.status >= 500;
    if (!retryable || attempt === attempts - 1) {
      throw new Error(`Registry metadata request failed for ${name}: HTTP ${response.status}`);
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, backoffMs * 2 ** attempt));
  }
  throw new Error(`Registry metadata request failed for ${name}`);
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim();
}

function argumentValue(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index === -1) return fallback;
  if (!process.argv[index + 1]) {
    throw new Error(`${name} requires a value`);
  }
  return process.argv[index + 1];
}

async function main() {
  const baseRef = argumentValue('--base');
  if (!baseRef) {
    throw new Error('Usage: node tools/check-lockfile-policy.mjs --base <base-ref> [--lockfile <path> --workspace <path>]');
  }
  const lockfilePath = argumentValue('--lockfile', 'pnpm-lock.yaml');
  const workspacePath = argumentValue('--workspace', 'pnpm-workspace.yaml');
  const mergeBase = git(['merge-base', baseRef, 'HEAD']);
  const [baseLockfileText, currentLockfileText, workspaceText] = await Promise.all([
    Promise.resolve(git(['show', `${mergeBase}:${lockfilePath}`])),
    readFile(lockfilePath, 'utf8'),
    readFile(workspacePath, 'utf8'),
  ]);
  const result = await evaluateLockfilePolicy({
    baseLockfileText,
    currentLockfileText,
    workspaceText,
    lockfilePath,
    workspacePath,
    fetchPackument: fetchNpmPackument,
  });
  if (result.failures.length > 0) {
    for (const failure of result.failures) {
      console.error(`::error::${failure}`);
    }
    throw new Error(`${result.failures.length} changed lockfile ${result.failures.length === 1 ? 'entry fails' : 'entries fail'} the release policy in ${lockfilePath}`);
  }
  console.log(`Lockfile release policy passed for ${lockfilePath}: ${result.changed.length} new or changed package ${result.changed.length === 1 ? 'entry' : 'entries'}.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error) => {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
