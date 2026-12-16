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
 * Client-reported /files/save-media failures. The server cannot observe a 402
 * raised by the billing guard or a dropped connection, so the uploader names
 * the exports it knows were not added to the library.
 */
export class ReportSaveMediaFailureDto {
  @ApiProperty({
    type: [String],
    description: 'Names of the uploaded files that were not saved.',
    maxItems: 50,
  })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(255, { each: true })
  files: string[];

  @ApiPropertyOptional({
    description: 'Total failed files when the client sent only the first 50.',
    minimum: 1,
    maximum: 10_000,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10_000)
  total?: number;

  @ApiPropertyOptional({
    description: 'HTTP status of the refused save (200 when the body had no saved row).',
    minimum: 0,
    maximum: 599,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(599)
  status?: number;
}
