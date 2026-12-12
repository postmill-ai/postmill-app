import { IsOptional, IsString } from 'class-validator';
import { TimelineMediaContextDto } from '@postmill-ai/nestjs-libraries/dtos/ai/timeline-media-context.dto';

export class GenerateVideoDto extends TimelineMediaContextDto {
  @IsOptional()
  @IsString()
  prompt?: string;

  @IsOptional()
  @IsString()
  imageUrl?: string;

  @IsOptional()
  @IsString()
  type?: string;

  @IsOptional()
  @IsString()
  output?: string;
}
