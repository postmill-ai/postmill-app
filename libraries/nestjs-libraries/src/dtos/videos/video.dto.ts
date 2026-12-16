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
    description:
      'Required output orientation. Honoured only when the selected provider/model has an aspect/size parameter. Source/avatar-driven providers (D-ID, Tavus, Higgsfield, Stability image-to-video, Reel.Farm) follow the source frame; MiniMax has no aspect control; image-to-video on Kling, fal, Wan and Qwen as well as Replicate/ElevenLabs/fal models without aspect_ratio (or whose schema ignores it for a supplied image, such as Replicate Kling/Seedance image-to-video) cannot change the frame. In those cases the job response sets outputOrientationApplied=false.',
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
