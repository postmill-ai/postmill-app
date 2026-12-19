import { ApiProperty } from '@nestjs/swagger';
import { IsArray, IsString, IsOptional } from 'class-validator';

export class BulkMoveMediaDto {
  @IsArray()
  @IsString({ each: true })
  ids: string[];

  @IsOptional()
  @IsString()
  folderId?: string;
}

/** Result of `POST /files/bulk/move`, including files that stayed in the old folder. */
export class BulkMoveMediaResponseDto {
  @ApiProperty({ description: 'Number of files moved into the destination folder.' })
  count: number;

  @ApiProperty({
    type: [String],
    description: 'Ids of selected files that could not be moved.',
  })
  failedIds: string[];
}
