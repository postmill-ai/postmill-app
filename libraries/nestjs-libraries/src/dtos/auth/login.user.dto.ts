import {
  IsDefined,
  IsEmail,
  IsOptional,
  IsString,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { Provider } from '@prisma/client';

export class LoginUserDto {
  @IsString()
  @IsDefined()
  @ValidateIf((o) => !o.providerToken)
  @MinLength(3)
  password: string;

  @IsString()
  @IsDefined()
  provider: Provider;

  // Short-lived signed ticket from POST /auth/oauth/:provider/exists. It is
  // NOT a raw provider access token — the server exchanged the OAuth code
  // itself and never trusts a client-supplied provider token.
  @IsString()
  @IsDefined()
  @ValidateIf((o) => !o.password)
  providerToken: string;

  @IsEmail()
  @IsDefined()
  email: string;

  // Optional analytics cookie sent by the frontend; must be declared so the global
  // forbidNonWhitelisted pipe (3Y) doesn't 400 the request.
  @IsOptional()
  @IsString()
  datafast_visitor_id: string;
}
