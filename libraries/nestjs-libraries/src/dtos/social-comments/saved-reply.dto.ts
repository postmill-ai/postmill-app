import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class CreateSavedReplyDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(10000)
  content: string;

  // Optional brand scope. Null/absent = available to every brand in the org.
  @IsOptional()
  @IsString()
  brandId?: string | null;
}

export class UpdateSavedReplyDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(10000)
  content?: string;

  @IsOptional()
  @IsString()
  brandId?: string | null;
}
