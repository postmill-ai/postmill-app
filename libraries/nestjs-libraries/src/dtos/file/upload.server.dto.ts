import { IsIn, IsInt, IsOptional, IsString, Matches, MaxLength, Min } from 'class-validator';
import { Transform } from 'class-transformer';

export class UploadServerBodyDto {
  @IsOptional()
  @IsString()
  // Multipart bodies carry strings only, so a client with no folder selected can
  // send the literal "undefined"/"null"/"". Normalize to undefined so it resolves
  // to the root folder deliberately instead of silently missing the folder lookup
  // (which also defeats per-folder storage-provider routing).
  @Transform(({ value }) =>
    value === '' || value === 'undefined' || value === 'null' ? undefined : value
  )
  folderId?: string;

  @IsOptional()
  @IsIn(['design-preview', 'design-asset'])
  internal?: 'design-preview' | 'design-asset';

  @IsOptional()
  @IsString()
  @MaxLength(128)
  designId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  outputId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  formatId?: string;

  @IsOptional()
  @Transform(({ value }) => value === '' || value == null ? undefined : Number(value))
  @IsInt()
  @Min(0)
  pageNumber?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  sourceDesignName?: string;

  // Client-generated identity for this upload attempt. A retried request with
  // the same key returns the committed File row without storing a second
  // object, matching `/files/save-media`.
  @IsOptional()
  @IsString()
  @MaxLength(128)
  @Matches(/^[A-Za-z0-9._:-]+$/, {
    message: 'saveAttemptKey must be a stable identifier',
  })
  saveAttemptKey?: string;
}
