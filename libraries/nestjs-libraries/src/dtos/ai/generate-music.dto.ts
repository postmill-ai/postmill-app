import { IsString } from 'class-validator';
import { TimelineMediaContextDto } from '@postmill-ai/nestjs-libraries/dtos/ai/timeline-media-context.dto';

export class GenerateMusicDto extends TimelineMediaContextDto {
  @IsString()
  prompt: string;
}
