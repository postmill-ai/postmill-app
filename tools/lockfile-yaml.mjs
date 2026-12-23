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

const scalar = (value) => {
  const trimmed = value.trim();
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
      return [part.slice(0, separator).trim(), scalar(part.slice(separator + 1))];
    }),
  );
};

export function parseLockfilePackages(lockfileText) {
  const packages = {};
  let inPackages = false;
  let currentPackage = null;
  let blockResolution = false;
  for (const line of lockfileText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.match(/^ */)[0].length;
    if (indent === 0) {
      inPackages = trimmed === 'packages:';
      currentPackage = null;
      blockResolution = false;
      continue;
    }
    if (!inPackages) continue;
    if (indent === 2 && trimmed.endsWith(':')) {
      const key = scalar(trimmed.slice(0, -1));
      packages[key] = {};
      currentPackage = packages[key];
      blockResolution = false;
      continue;
    }
    if (!currentPackage) continue;
    if (indent === 4 && !trimmed.startsWith('resolution:')) blockResolution = false;
    if (indent === 4 && trimmed.startsWith('resolution:')) {
      const value = trimmed.slice('resolution:'.length).trim();
      currentPackage.resolution = value ? flowMap(value) : {};
      blockResolution = !value;
      continue;
    }
    if (indent === 6 && blockResolution) {
      const separator = trimmed.indexOf(':');
      if (separator !== -1) {
        currentPackage.resolution[trimmed.slice(0, separator)] = scalar(trimmed.slice(separator + 1));
      }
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
      continue;
    }
    if (indent === 2 && listName && trimmed.startsWith('-')) {
      if (!workspace[listName]) workspace[listName] = [];
      if (!Array.isArray(workspace[listName])) {
        throw new Error(`${listName} must be an array`);
      }
      workspace[listName].push(scalar(trimmed.slice(1)));
    }
  }
  return workspace;
}
