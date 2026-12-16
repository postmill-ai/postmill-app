let nextLockOwnerSequence = 0;

const randomSuffix = () => {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    /* fall through to the non-crypto fallback */
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
};

/**
 * Creates an owner token for one mounted lock-holding operation. The sequence
 * keeps tokens unique within this module even if two calls land in the same
 * millisecond (or `randomUUID` is unavailable), so remounting an uploader or
 * modal at the same tree position cannot reuse a stale operation's owner.
 */
export const createLockOwner = (prefix: string): string =>
  `${prefix}:${++nextLockOwnerSequence}-${randomSuffix()}`;
