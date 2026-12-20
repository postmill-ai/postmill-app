import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsOptional,
  IsString,
  ValidateNested,
} from 'class-validator';

class PostMetadataTagDto {
  @ApiProperty({ description: 'Tag value/slug.' })
  @IsString()
  value: string;

  @ApiProperty({ description: 'Human-readable tag label.' })
  @IsString()
  label: string;
}

export class UpdatePostMetadataDto {
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Campaign id to apply to the whole post group, or null to clear it.',
  })
  @IsOptional()
  @IsString()
  campaignId?: string | null;

  @ApiPropertyOptional({
    type: [PostMetadataTagDto],
    description: 'Replacement tag list for every channel root in the post group.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(3)
  @Type(() => PostMetadataTagDto)
  @ValidateNested({ each: true })
  tags?: PostMetadataTagDto[];
}
