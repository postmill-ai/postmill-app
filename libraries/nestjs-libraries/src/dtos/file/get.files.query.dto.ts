import { IsIn, IsInt, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { Transform } from 'class-transformer';

export class GetFilesQueryDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1_000_000)
  @Transform(({ value }) =>
    value === undefined || value === '' ? undefined : Number(value)
  )
  page?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  @Transform(({ value }) =>
    value === undefined || value === '' ? undefined : Number(value)
  )
  limit?: number;

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsString()
  folderId?: string;

  @IsOptional()
  @IsString()
  type?: string;

  @IsOptional()
  @IsString()
  tag?: string;

  @IsOptional()
  @IsIn(['name', 'size', 'type', 'createdAt', 'lastUsedAt', 'usageCount'])
  sort?: string;

  @IsOptional()
  @IsIn(['asc', 'desc'])
  order?: string;

  /**
   * Comma-separated extensions a picker cannot render (e.g. `tif,tiff`). The
   * filter runs in SQL so page counts and empty states stay truthful.
   */
  @IsOptional()
  @IsString()
  @Matches(/^[a-z0-9]{1,10}(,[a-z0-9]{1,10})*$/i)
  excludeExtensions?: string;

  @IsOptional()
  @IsString()
  highlight?: string;
}

export class GetFilesByIdsQueryDto {
  @IsOptional()
  @IsString()
  ids?: string;
}
