/**
 * Escape LIKE/ILIKE metacharacters so a user-supplied value is matched literally.
 *
 * Prisma renders `equals`/`contains`/`startsWith` with `mode: 'insensitive'` as
 * `ILIKE`, where `%` and `_` are wildcards and `\` is the default escape
 * character. Without this, a value like `%@example.com` matches the first
 * account on that domain instead of a literal address.
 */
export const escapeLikePattern = (value: string): string =>
  value.replace(/[\\%_]/g, '\\$&');
