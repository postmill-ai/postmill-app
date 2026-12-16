const stripQueryAndFragment = (value: string) => value.split(/[?#]/, 1)[0];

/**
 * A path remainder is safe only when every segment is a real object name.
 * Percent-encoded traversal (`%2e%2e`, `%2f`, `%5c`) is decoded before the
 * check so it cannot slip past the adapter's key parsing.
 */
const isSafeStorageKey = (remainder: string): boolean => {
  if (!remainder) return false;
  for (const segment of remainder.split('/')) {
    if (!segment) return false;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return false;
    }
    if (
      !decoded ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0')
    ) {
      return false;
    }
  }
  return true;
};

/**
 * True when `filePath` is an object inside one of the org's own storage
 * prefixes. The prefix is a directory boundary (always compared with a
 * trailing slash), and the remainder must not contain traversal segments.
 */
export const isStoragePathWithinPrefixes = (
  filePath: string,
  prefixes: readonly string[],
): boolean => {
  const target = stripQueryAndFragment(filePath || '');
  if (!target) return false;

  for (const prefix of prefixes) {
    if (!prefix) continue;
    const boundary = prefix.endsWith('/') ? prefix : `${prefix}/`;
    if (!target.startsWith(boundary)) continue;
    if (isSafeStorageKey(target.slice(boundary.length))) {
      return true;
    }
  }
  return false;
};
