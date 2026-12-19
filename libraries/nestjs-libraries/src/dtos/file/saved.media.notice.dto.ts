import { ArrayNotEmpty, IsArray, IsString } from 'class-validator';

/**
 * The composer calls this after an upload completed but the field it was
 * dropped into cannot attach media (the thread finisher stores text only), or
 * after the editor that owned it is gone. The files are already persisted, so
 * the only safe recovery is to tell the user where they went.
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
