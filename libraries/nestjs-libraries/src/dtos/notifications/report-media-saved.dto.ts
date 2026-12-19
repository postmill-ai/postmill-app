import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * Client report for a Transloadit batch that persisted some of its artifacts
 * but failed to save the rest. The client is the only place that knows which
 * sibling requests succeeded, so it names the rows that reached the library.
 */
export class ReportMediaSavedDto {
  @ApiProperty({
    type: [String],
    description: 'Names of the uploaded files that were saved to Files.',
    maxItems: 50,
  })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(255, { each: true })
  files: string[];

  @ApiPropertyOptional({
    description: 'Total saved files when the client only sent the first 50.',
    minimum: 1,
    maximum: 10_000,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10_000)
  total?: number;
}
