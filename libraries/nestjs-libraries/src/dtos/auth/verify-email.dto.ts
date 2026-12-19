import { IsDefined, IsString, MinLength } from 'class-validator';

export class VerifyEmailDto {
  @IsString()
  @IsDefined()
  @MinLength(5)
  code: string;
}
