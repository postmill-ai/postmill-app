import { IsOptional, IsString, IsUrl } from 'class-validator';
import { TimelineMediaContextDto } from '@postmill-ai/nestjs-libraries/dtos/ai/timeline-media-context.dto';

export class RemoveVideoBackgroundDto extends TimelineMediaContextDto {
  @IsString()
  @IsUrl()
  videoUrl: string;

  /**
   * Optional explicit removal model (e.g. `lucataco/rembg-video` for white
   * backgrounds, `arielreplicate/robust_video_matting` for green screens).
   * Must be on the 'video-background' allowlist — anything else is a 400.
   * Omitted = the org's configured default (Auto).
   */
  @IsOptional()
  @IsString()
  model?: string;
}
