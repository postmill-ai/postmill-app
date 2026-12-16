import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

/**
 * One destination folder in a finished upload batch. The Files library and the
 * media picker both group saved rows by their folder so a batch that spans
 * folders produces one persistent notice per destination.
 */
export class UploadCompleteDestinationDto {
  /** Null/absent when the batch was filed at the library root (All Files). */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  folderId?: string;

  @IsInt()
  @Min(1)
  @Max(10000)
  fileCount!: number;
}

export class UploadCompleteNotificationDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => UploadCompleteDestinationDto)
  destinations!: UploadCompleteDestinationDto[];
}
