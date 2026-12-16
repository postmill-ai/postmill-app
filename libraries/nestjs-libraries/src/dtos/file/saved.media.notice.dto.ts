import { ArrayMaxSize, ArrayNotEmpty, IsArray, IsString } from 'class-validator';

/**
 * The composer calls this after an upload completed but the field it was
 * dropped into cannot attach media (the thread finisher stores text only), or
 * after the editor that owned it is gone. The files are already persisted, so
 * the only safe recovery is to tell the user where they went.
 */
export class SavedMediaNoticeDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  fileIds: string[];
}
