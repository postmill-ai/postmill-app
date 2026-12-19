import { IsIn, IsInt, Max, Min } from 'class-validator';
import {
  ADDONS,
  AddonType,
} from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';

/** Upper bound on add-on packs per request (also keeps tallies within Int). */
export const MAX_ADDON_PACKS = 1000;

export class ManageAddonsDto {
  @IsIn(Object.keys(ADDONS))
  type!: AddonType;

  @IsInt()
  @Min(1)
  @Max(MAX_ADDON_PACKS)
  packs!: number;
}
