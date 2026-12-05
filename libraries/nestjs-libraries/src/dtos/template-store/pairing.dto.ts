import { IsOptional, IsString, MaxLength } from 'class-validator';

export class StartTemplateStorePairingDto {
  @IsOptional()
  @IsString()
  @MaxLength(512)
  returnTo?: string;
}

export class CompleteTemplateStorePairingDto {
  @IsString()
  @MaxLength(128)
  state: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  error?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  errorDescription?: string;
}
