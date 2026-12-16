import { ArrayMaxSize, ArrayNotEmpty, IsArray, IsString } from 'class-validator';

/**
 * The composer calls this after an upload finished but the editor it belonged
 * to is already gone. The File rows exist and consume quota, so the completed
 * media must be surfaced instead of remaining a passive Files row.
 */
export class SavedMediaNoticeDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  fileIds: string[];
}
