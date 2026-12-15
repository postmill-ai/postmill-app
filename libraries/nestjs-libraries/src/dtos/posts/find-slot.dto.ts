import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';

export class FindSlotDto {
  @ApiPropertyOptional({
    description:
      'Comma-separated channel IDs whose posting schedules should be used.',
  })
  @IsOptional()
  @IsString()
  integrations?: string;

  @ApiPropertyOptional({
    description: 'IANA time zone used for legacy daytime fallback slots.',
    example: 'Asia/Manila',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  tz?: string;
}
