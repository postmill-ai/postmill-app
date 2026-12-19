import {
  IsDefined,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

/**
 * Body of POST /auth/oauth/:provider/exists.
 *
 * Browser and legacy native clients exchange the provider callback's
 * authorization code here. Every supported field is validated so the OpenAPI
 * operation documents the exchange request and the global whitelist pipe
 * rejects unknown or malformed input.
 */
export class OAuthExchangeDto {
  /** Authorization code returned by the provider callback. */
  @IsDefined()
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  code: string;

  /** Redirect URI used when the login or channel connect was started. */
  @IsString()
  @IsOptional()
  @MaxLength(2048)
  redirect_uri?: string;

  /** OAuth state echoed by the provider callback. */
  @IsString()
  @IsOptional()
  @MaxLength(512)
  state?: string;
}
