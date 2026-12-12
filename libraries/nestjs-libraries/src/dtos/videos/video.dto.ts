import { IsIn, IsObject, IsOptional, IsString } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class VideoDto {
  @ApiProperty({ description: 'Video generator identifier.' })
  @IsString()
  type: string;

  @ApiProperty({
    enum: ['vertical', 'horizontal'],
    description:
      'Required output orientation. Honoured by providers with an aspect/size parameter. Source/avatar-driven providers (D-ID, Tavus, Higgsfield, Stability image-to-video, Reel.Farm) follow the source frame, and MiniMax has no aspect control; the job response then sets outputOrientationApplied=false.',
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
