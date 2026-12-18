import {
  PipeTransform,
  Injectable,
  BadRequestException,
} from '@nestjs/common';

/**
 * UUID validator for route `:id` params whose Prisma model uses `@default(uuid())`
 * (comments, saved replies). Nest's `ParseUUIDPipe` is otherwise a good fit, but
 * it rejects the in-repo demo seeder's readable `demo-*` ids, which broke the
 * seeded dev inbox (reply, like, status, assign, saved-reply use/edit/delete all
 * 400'd with "Validation failed (uuid is expected)").
 *
 * Mirrors `ParseCuidPipe`'s R2 policy: real UUIDs are accepted everywhere;
 * `demo-*` ids are accepted ONLY when NODE_ENV === 'development', so production
 * never accepts non-UUID ids.
 */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const isUuid = (value: unknown): value is string =>
  typeof value === 'string' && UUID_RE.test(value);

export const isUuidOrDemo = (value: unknown): value is string =>
  typeof value === 'string' &&
  (isUuid(value) ||
    (process.env.NODE_ENV === 'development' &&
      /^demo-[a-z0-9-]{4,80}$/.test(value)));

@Injectable()
export class ParseUuidPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (!isUuidOrDemo(value)) {
      throw new BadRequestException('Validation failed (uuid is expected)');
    }
    return value;
  }
}
