import { IsOptional, IsString, IsUrl } from 'class-validator';
import { TimelineMediaContextDto } from '@postmill-ai/nestjs-libraries/dtos/ai/timeline-media-context.dto';

export class GenerateAvatarDto extends TimelineMediaContextDto {
  @IsString()
  script: string;

  @IsOptional()
  @IsString()
  @IsUrl()
  imageUrl?: string;
}
