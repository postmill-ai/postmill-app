import {
  IsDefined,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

/**
 * Body of POST /auth/native/v1/oauth/:provider/exists.
 *
 * Native clients exchange the provider callback's authorization code here
 * after starting the login with an S256 PKCE challenge. All fields are
 * validated so the OpenAPI operation documents the exchange request and the
 * global whitelist pipe rejects unknown or malformed input.
 */
export class NativeOAuthExchangeDto {
  /** Authorization code returned by the provider callback. */
  @IsDefined()
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  code: string;

  /** Redirect URI used when the login was started. */
  @IsString()
  @IsOptional()
  @MaxLength(2048)
  redirect_uri?: string;

  /** OAuth state echoed by the provider callback. */
  @IsString()
  @IsOptional()
  @MaxLength(512)
  state?: string;

  /** PKCE code verifier proving possession of the S256 challenge. */
  @IsString()
  @IsOptional()
  @MinLength(43)
  @MaxLength(128)
  @Matches(/^[A-Za-z0-9._~-]{43,128}$/)
  code_verifier?: string;
  // Keep the code_verifier pattern in sync with OAUTH_PKCE_VERIFIER_PATTERN
  // (`@postmill-ai/helpers/auth/oauth.state`); using a literal lets the
  // Swagger CLI plugin publish it in the OpenAPI schema.
}
