import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { MAX_LIFETIME_CODES_PER_REQUEST } from '@postmill-ai/nestjs-libraries/services/codes.service';

export class MintLifetimeCodesDto {
  /** Number of codes to mint. Defaults to one. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_LIFETIME_CODES_PER_REQUEST)
  count?: number;
}
