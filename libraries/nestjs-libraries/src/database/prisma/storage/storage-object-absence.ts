/**
 * True only when the provider has told us the object is already absent, so
 * dropping a database row cannot strand stored bytes. S3/R2 `DeleteObject` is
 * idempotent and reports success for a missing key; local storage rejects with
 * ENOENT, and MediaLocker reports a missing key with a typed message. Any other
 * failure (outage, auth, unknown) is NOT absence and must stay retryable.
 *
 * Shared by permanent File deletion (KAN-1170) and organization-erasure storage
 * cleanup (KAN-1168) so both paths agree on what "already gone" means.
 */
export function isStorageObjectAlreadyAbsent(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    code?: unknown;
    Code?: unknown;
    name?: unknown;
    message?: unknown;
  };
  return (
    e.code === 'ENOENT' ||
    e.code === 'NoSuchKey' ||
    e.Code === 'NoSuchKey' ||
    e.name === 'NoSuchKey' ||
    (typeof e.message === 'string' &&
      e.message.startsWith('MediaLocker object not found for key '))
  );
}
