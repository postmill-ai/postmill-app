import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';

export class SaveMediaDto {
  @IsString()
  @MaxLength(255)
  name: string;

  @IsString()
  @MaxLength(2048)
  @Matches(/^https?:\/\/.+|^\/[^\x00\r\n]*$/, {
    message: 'path must be a URL or an absolute upload path',
  })
  path: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  originalName?: string;

  @IsOptional()
  @IsString()
  folderId?: string;

  // Client-generated identity for this save attempt. Retries with the same
  // key return the committed File row, and reconciliation can look the exact
  // row up even when the committed path differs from the requested one.
  @IsOptional()
  @IsString()
  @MaxLength(128)
  @Matches(/^[A-Za-z0-9._:-]+$/, {
    message: 'saveAttemptKey must be a stable identifier',
  })
  saveAttemptKey?: string;
}
