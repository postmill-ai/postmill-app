import { IsDefined, IsOptional, IsString, IsUrl, ValidateIf } from 'class-validator';

export class TokenExchangeDto {
  @IsString()
  @IsDefined()
  grant_type: string;

  @ValidateIf((body: TokenExchangeDto) => body.grant_type === 'authorization_code')
  @IsString()
  @IsDefined()
  code?: string;

  @ValidateIf((body: TokenExchangeDto) => body.grant_type === 'refresh_token')
  @IsString()
  @IsDefined()
  refresh_token?: string;

  @IsString()
  @IsDefined()
  client_id: string;

  @IsString()
  @IsDefined()
  client_secret: string;

  @IsString()
  @IsOptional()
  @IsUrl({ require_tld: false })
  redirect_uri?: string;

  @IsString()
  @IsOptional()
  code_verifier?: string;

  @IsString()
  @IsOptional()
  scope?: string;
}
