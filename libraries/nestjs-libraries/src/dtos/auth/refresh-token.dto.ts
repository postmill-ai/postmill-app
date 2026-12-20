import { IsOptional, IsString } from 'class-validator';

export class RefreshTokenDto {
  // Optional: browsers keep the refresh token in an HttpOnly cookie, so the
  // cookie-only flow sends an empty JSON body. The controller falls back to
  // req.cookies.refresh_token when this property is absent.
  @IsString()
  @IsOptional()
  refreshToken?: string;
}
