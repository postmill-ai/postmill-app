import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

/**
 * Sent by the Designer after a static-export batch settles once the dialog has
 * already closed: the uploads are in Files, but the dialog can no longer show
 * its results list, so the client records a persistent in-app notification.
 */
export class DesignerExportCompleteDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  count!: number;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  folderId?: string;
}
