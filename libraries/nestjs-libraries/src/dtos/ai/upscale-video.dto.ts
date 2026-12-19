import { IsNumber, IsOptional, IsString, IsUrl, Max, Min } from 'class-validator';
import { TimelineMediaContextDto } from '@postmill-ai/nestjs-libraries/dtos/ai/timeline-media-context.dto';

export class UpscaleVideoDto extends TimelineMediaContextDto {
  @IsString()
  @IsUrl()
  videoUrl: string;

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(8)
  scale?: number;
}
