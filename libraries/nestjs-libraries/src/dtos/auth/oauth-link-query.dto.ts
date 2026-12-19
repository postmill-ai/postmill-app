import {
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';

/**
 * Validated query parameters for GET /auth/oauth/:provider.
 *
 * These values are passed through to the provider's `generateLink` implementation.
 * Only known, bounded string parameters are allowed; anything else is rejected
 * by the global whitelist pipe.
 */
export class OAuthLinkQueryDto {
  @IsString()
  @IsOptional()
  @MaxLength(2048)
  redirect_uri?: string;

  @IsString()
  @IsOptional()
  @MaxLength(512)
  state?: string;

  @IsString()
  @IsOptional()
  @MaxLength(512)
  publicKey?: string;

  @IsString()
  @IsOptional()
  @MaxLength(256)
  login_hint?: string;

  @IsString()
  @IsOptional()
  @MaxLength(512)
  scope?: string;

  @IsString()
  @IsOptional()
  @MaxLength(2048)
  callback?: string;

  /**
   * Native/mobile PKCE binding: the client supplies an S256 challenge when it
   * requests the authorize link, then proves possession of the verifier at the
   * versioned native exchange endpoint.
   */
  @IsString()
  @IsOptional()
  @MaxLength(128)
  @Matches(/^[A-Za-z0-9_-]{43,128}$/)
  code_challenge?: string;

  @IsString()
  @IsOptional()
  @IsIn(['S256'])
  code_challenge_method?: string;
}
