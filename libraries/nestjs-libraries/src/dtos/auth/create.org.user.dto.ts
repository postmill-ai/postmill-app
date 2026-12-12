import {
  IsDefined,
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { Provider } from '@prisma/client';
import { SUPPORTED_LANGUAGES } from '@postmill-ai/helpers/translation/languages';
import type { SupportedLanguage } from '@postmill-ai/helpers/translation/languages';

export class CreateOrgUserDto {
  @IsString()
  @MinLength(3)
  @MaxLength(64)
  @IsDefined()
  @ValidateIf((o) => !o.providerToken)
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
  // Required for local signups; optional-but-validated when a providerToken is
  // present — provider identities can lack an email (e.g. Apple with a hidden
  // relay address), and the re-prompted address arrives on this field.
  @ValidateIf((o) => !o.providerToken || o.email !== undefined)
  email: string;

  @IsString()
  @IsDefined()
  @MinLength(3)
  @MaxLength(128)
  company: string;

  @IsString()
  @MinLength(1)
  @MaxLength(128)
  @IsDefined()
  @ValidateIf((o) => !o.providerToken)
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  lastName: string;

  @IsOptional()
  @IsString()
  @IsIn([...SUPPORTED_LANGUAGES])
  preferredLanguage?: SupportedLanguage;

  // Optional analytics cookie sent by the frontend; must be declared so the global
  // forbidNonWhitelisted pipe (3Y) doesn't 400 the request.
  @IsOptional()
  @IsString()
  datafast_visitor_id: string;
}
