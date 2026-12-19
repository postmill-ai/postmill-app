import { IsString, IsUrl } from 'class-validator';
import { TimelineMediaContextDto } from '@postmill-ai/nestjs-libraries/dtos/ai/timeline-media-context.dto';

export class VideoToVideoDto extends TimelineMediaContextDto {
  @IsString()
  @IsUrl()
  videoUrl: string;

  @IsString()
  prompt: string;
}
