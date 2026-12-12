import { IsIn, IsObject, IsOptional } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

// The public contract's complete set of video operations. `AiDefaultsService`
// has a distinct entry point for each one, so a value outside this list must be
// rejected by validation rather than falling through to text-to-video.
export const VIDEO_GENERATION_TYPES = [
  'text-to-video',
  'image-to-video',
  'video-to-video',
] as const;

export type VideoGenerationType = (typeof VIDEO_GENERATION_TYPES)[number];

export class VideoDto {
  @ApiProperty({
    enum: VIDEO_GENERATION_TYPES,
    description: 'Video generator identifier.',
  })
  @IsIn(VIDEO_GENERATION_TYPES)
  type: VideoGenerationType;

  @ApiProperty({
    enum: ['vertical', 'horizontal'],
    description: 'Output orientation.',
  })
  @IsIn(['vertical', 'horizontal'])
  output: 'vertical' | 'horizontal';

  @ApiProperty({
    description: 'Generator-specific parameters.',
    required: false,
    type: Object,
  })
  @IsOptional()
  @IsObject()
  customParams?: Record<string, any>;
}
