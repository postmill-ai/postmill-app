import {
  IsInt,
  IsString,
  Length,
  Min,
  registerDecorator,
  ValidationArguments,
  ValidationOptions,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';

/**
 * Encoded import chunks are base64 text. An 8 MiB binary chunk is ~11.2M
 * characters, so 12 MiB characters keeps the wire bound while leaving room for
 * padding. The same bound is enforced by the constraint itself and by
 * `@Length`; see the decorator order note on `ImportChunkDto.data`.
 */
export const IMPORT_CHUNK_MAX_BASE64_LENGTH = 12 * 1024 * 1024;

const BASE64_ALPHABET = new Uint8Array(128);
for (const character of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/') {
  BASE64_ALPHABET[character.charCodeAt(0)] = 1;
}

/**
 * Linear-time base64 validation.
 *
 * `validator`'s `isBase64` is regex-backed. Its backtracking pattern overflows
 * the call stack on multi-megabyte import chunks on the production Node
 * runtime (`RangeError: Maximum call stack size exceeded`), which surfaced as a
 * 500 from the global validation pipe. Walk the string once instead: check the
 * bound and length, then the characters, then reject more than two trailing
 * `=`. Empty and padded payloads are accepted, matching `@IsBase64()`.
 */
export function isLinearBase64(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > IMPORT_CHUNK_MAX_BASE64_LENGTH) {
    return false;
  }
  if (value.length % 4 !== 0) return false;

  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x3d /* = */) {
    // A group of four carries at most two padding characters.
    if (value.length - end === 2) return false;
    end--;
  }

  for (let index = 0; index < end; index++) {
    const code = value.charCodeAt(index);
    if (code > 0x7f || BASE64_ALPHABET[code] !== 1) return false;
  }

  return true;
}

@ValidatorConstraint({ name: 'isLinearBase64', async: false })
export class IsLinearBase64Constraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    return isLinearBase64(value);
  }

  defaultMessage(args: ValidationArguments): string {
    return `${args.property} must be a base64-encoded string of at most ${IMPORT_CHUNK_MAX_BASE64_LENGTH} characters`;
  }
}

export function IsLinearBase64(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: IsLinearBase64Constraint,
    });
  };
}

export class ImportChunkDto {
  @IsInt()
  @Min(0)
  offset!: number;

  @IsLinearBase64()
  // `@Length` is deliberately the lowest decorator: class-validator registers
  // property decorators bottom-up, so the cheap length bound runs before the
  // content scan and an oversize chunk is rejected without walking it.
  @Length(0, IMPORT_CHUNK_MAX_BASE64_LENGTH)
  data!: string;
}

export class ImportPassphraseDto {
  @IsString()
  @Length(12, 256)
  passphrase!: string;
}
