import {
  isURL,
  IsNumber,
  IsString,
  Validate,
  ValidateIf,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import { canonicalizeStorageObjectPath } from '@postmill-ai/nestjs-libraries/database/prisma/file/storage-object-path';

const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/**
 * A thumbnail is either an absolute URL or a provider-relative storage
 * reference persisted by a legacy publicUrl-less adapter (R2 stores `/<key>`,
 * MediaLocker stores a bare key). Media Settings resends the stored reference
 * verbatim when saving alt text, so rejecting those shapes here prevents the
 * unchanged-thumbnail path in FileService from ever running. FileService still
 * canonicalizes and refuses malformed paths.
 */
export function isMediaThumbnail(value: unknown): boolean {
  if (typeof value !== 'string' || !value) return false;
  // Local installs and self-hosted Compose services use bare hostnames such as
  // http://localhost:4200 (see .env.example FRONTEND_URL).
  if (isURL(value, { require_tld: false })) return true;
  if (URI_SCHEME.test(value) || value.startsWith('//')) return false;
  const canonical = canonicalizeStorageObjectPath(value);
  return (
    canonical !== null &&
    !URI_SCHEME.test(canonical) &&
    !canonical.startsWith('//')
  );
}

@ValidatorConstraint({ name: 'IsMediaThumbnail', async: false })
export class IsMediaThumbnailConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    return isMediaThumbnail(value);
  }

  defaultMessage(): string {
    return '$property must be a URL or a provider-relative storage path';
  }
}

export class SaveMediaInformationDto {
  @IsString()
  id: string;

  @IsString()
  alt: string;

  @Validate(IsMediaThumbnailConstraint)
  @ValidateIf((o) => !!o.thumbnail)
  thumbnail?: string;

  @IsNumber()
  @ValidateIf((o) => !!o.thumbnailTimestamp)
  thumbnailTimestamp: number;
}
