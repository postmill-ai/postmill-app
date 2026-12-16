import { ArrayNotEmpty, IsArray, IsString } from 'class-validator';

/**
 * The composer calls this after an upload finished but the editor it belonged
 * to is already gone. The File rows exist and consume quota, so the completed
 * media must be surfaced instead of remaining a passive Files row.
 *
 * No array-size cap: the composer sends the complete completed batch so every
 * saved row is covered by one persistent notice. The HTTP JSON body limit is
 * the outer bound.
 */
export class SavedMediaNoticeDto {
  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  fileIds: string[];
}
