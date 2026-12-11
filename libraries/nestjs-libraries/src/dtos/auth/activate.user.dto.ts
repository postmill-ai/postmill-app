import {
  IsDefined,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { MatchesProperty } from '@postmill-ai/nestjs-libraries/dtos/auth/matches.property.validator';

export class ActivateUserDto {
  @IsString()
  @IsDefined()
  @MinLength(5)
  code: string;

  // Activation replaces whatever password was stored at registration: a
  // pending account can be created by someone who does not own the mailbox, so
  // only the person clicking the emailed link may choose the real password.
  @IsString()
  @IsDefined()
  @MinLength(3)
  @MaxLength(64)
  password: string;

  @IsString()
  @IsDefined()
  @MatchesProperty('password', {
    message: 'Passwords do not match',
  })
  repeatPassword: string;

  // Optional analytics cookie sent by the frontend; must be declared so the
  // global forbidNonWhitelisted pipe does not 400 the request.
  @IsOptional()
  @IsString()
  datafast_visitor_id?: string;
}
