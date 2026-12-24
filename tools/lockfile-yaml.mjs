// Vendored in postmill-app and postmill-templates: keep this file byte-identical in both
// repositories, port every change to both in the same change set, and run
// `node --test tools/check-lockfile-policy.test.mjs` in each (see AGENTS.md).
const flowParts = (value) => {
  const parts = [];
  let start = 0;
  let quote = null;
  let escaped = false;
  let depth = 0;
  for (let index = 0; index < value.length; index++) {
    const character = value[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === '\\' && quote === '"') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '[' || character === '{') depth++;
    if (character === ']' || character === '}') depth--;
    if (character === ',' && depth === 0) {
      parts.push(value.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
};

const stripComment = (value) => {
  let quote = null;
  let escaped = false;
  for (let index = 0; index < value.length; index++) {
    const character = value[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === '\\' && quote === '"') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '#' && (index === 0 || /\s/.test(value[index - 1]))) {
      return value.slice(0, index);
    }
  }
  return value;
};

const scalar = (value) => {
  const trimmed = stripComment(value).trim();
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return JSON.parse(trimmed);
  }
  if (trimmed === 'null' || trimmed === '~') return null;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === '[]') return [];
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return flowParts(trimmed.slice(1, -1)).filter((part) => part.trim()).map(scalar);
  }
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  return trimmed.replace(/\s+#.*$/, '').trim();
};

const flowMap = (value) => {
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    throw new Error(`Unsupported flow mapping: ${value}`);
  }
  return Object.fromEntries(
    flowParts(trimmed.slice(1, -1)).filter((part) => part.trim()).map((part) => {
      const separator = part.indexOf(':');
      if (separator === -1) throw new Error(`Unsupported flow mapping entry: ${part}`);
      const key = scalar(part.slice(0, separator));
      if (typeof key !== 'string' || !RESOLUTION_PROPERTIES.has(key)) {
        throw new Error(`Unsupported resolution property in pnpm lockfile: ${part.trim()}`);
      }
      return [key, scalar(part.slice(separator + 1))];
    }),
  );
};

const PACKAGE_PROPERTIES = new Set([
  'resolution',
  'peerDependencies',
  'peerDependenciesMeta',
  'dependencies',
  'optionalDependencies',
  'engines',
  'os',
  'cpu',
  'libc',
  'dev',
  'optional',
  'hasBin',
  'requiresBuild',
  'prepare',
  'deprecated',
  'bundledDependencies',
  'name',
  'version',
]);
const RESOLUTION_PROPERTIES = new Set([
  'integrity',
  'tarball',
  'type',
  'directory',
  'repo',
  'commit',
  'path',
  'lockfileVersion',
  'os',
  'cpu',
  'libc',
]);

export function parseLockfilePackages(lockfileText) {
  const packages = {};
  let inPackages = false;
  let currentPackage = null;
  let blockResolution = false;
  for (const line of lockfileText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const indent = line.match(/^ */)[0].length;
    if (indent === 0) {
      if (inPackages && !/^snapshots:(?:\s+.*)?$/.test(trimmed)) {
        throw new Error(`Unsupported top-level line in pnpm packages: ${trimmed}`);
      }
      inPackages = trimmed === 'packages:';
      currentPackage = null;
      blockResolution = false;
      continue;
    }
    if (!inPackages) continue;
    if (trimmed.startsWith('#') || stripComment(trimmed) !== trimmed || /^[?:&*!|>]/.test(trimmed)) {
      throw new Error(`Unsupported line in pnpm packages: ${trimmed}`);
    }
    if (indent === 2) {
      if (!trimmed.endsWith(':')) {
        throw new Error(`Unsupported package entry in pnpm lockfile: ${trimmed}`);
      }
      const key = scalar(trimmed.slice(0, -1));
      packages[key] = {};
      currentPackage = packages[key];
      blockResolution = false;
      continue;
    }
    if (!currentPackage) {
      throw new Error(`Package property before its entry: ${trimmed}`);
    }
    if (indent === 4) {
      const separator = trimmed.indexOf(':');
      const property = trimmed.slice(0, separator);
      if (separator === -1 || !PACKAGE_PROPERTIES.has(property)) {
        throw new Error(`Unsupported package property in pnpm lockfile: ${trimmed}`);
      }
      if (property === 'resolution') {
        const value = trimmed.slice('resolution:'.length).trim();
        currentPackage.resolution = value ? flowMap(value) : {};
        blockResolution = !value;
      } else {
        blockResolution = false;
      }
      continue;
    }
    if (indent === 6 && blockResolution) {
      const separator = trimmed.indexOf(':');
      const property = trimmed.slice(0, separator);
      if (separator === -1 || !RESOLUTION_PROPERTIES.has(property)) {
        throw new Error(`Unsupported resolution property in pnpm lockfile: ${trimmed}`);
      }
      currentPackage.resolution[property] = scalar(trimmed.slice(separator + 1));
      continue;
    }
    const separator = trimmed.indexOf(':');
    const property = separator === -1 ? null : trimmed.slice(0, separator);
    if (
      blockResolution ||
      indent < 6 ||
      property === 'resolution'
    ) {
      throw new Error(`Unsupported nesting in pnpm packages: ${trimmed}`);
    }
  }
  return packages;
}

export function parseWorkspacePolicy(workspaceText) {
  const workspace = {};
  let listName = null;
  for (const line of workspaceText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (listName && trimmed.startsWith('-')) {
      if (!workspace[listName]) workspace[listName] = [];
      if (!Array.isArray(workspace[listName])) {
        throw new Error(`${listName} must be an array`);
      }
      workspace[listName].push(scalar(trimmed.slice(1)));
      continue;
    }
    const indent = line.match(/^ */)[0].length;
    if (indent === 0) {
      const separator = trimmed.indexOf(':');
      if (separator === -1) {
        listName = null;
        continue;
      }
      const key = trimmed.slice(0, separator);
      const value = trimmed.slice(separator + 1).trim();
      if (['minimumReleaseAge', 'trustPolicy', 'minimumReleaseAgeExclude', 'trustPolicyExclude'].includes(key)) {
        workspace[key] = value ? scalar(value) : undefined;
      }
      listName = value ? null : key;
    }
  }
  return workspace;
}
