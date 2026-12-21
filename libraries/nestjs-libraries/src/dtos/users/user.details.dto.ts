import { MediaDto } from '@postmill-ai/nestjs-libraries/dtos/file/media.dto';
import {
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class UserDetailDto {
  @IsString()
  @MinLength(3)
  fullname: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  lastName: string;

  @IsString()
  @IsOptional()
  bio: string;

  // @Type is what lets @ValidateNested check a plain JSON object; without it
  // every picture failed with "an unknown value was passed to the validate function".
  @IsOptional()
  @ValidateNested()
  @Type(() => MediaDto)
  picture: MediaDto;

  @IsOptional()
  @IsString()
  timezone: string;
}
