import { IsIn, IsObject, IsOptional, IsString } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class VideoDto {
  @ApiProperty({ description: 'Video generator identifier.' })
  @IsString()
  type: string;

  @ApiProperty({
    enum: ['vertical', 'horizontal'],
    description:
      'Required output orientation. Honoured only when the selected provider/model has an aspect/size parameter. Source/avatar-driven providers (D-ID, Tavus, Higgsfield, Stability image-to-video, Reel.Farm) follow the source frame; MiniMax has no aspect control; image-to-video on Kling, fal, Wan and Qwen as well as Replicate/ElevenLabs/fal models without aspect_ratio cannot change the frame. In those cases the job response sets outputOrientationApplied=false.',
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
