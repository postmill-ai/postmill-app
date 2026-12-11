import {
  Body,
  Controller,
  HttpException,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { User } from '@prisma/client';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import { CodesService } from '@postmill-ai/nestjs-libraries/services/codes.service';
import { MintLifetimeCodesDto } from '@postmill-ai/backend/dtos/billing/mint-lifetime-codes.dto';
import { SuperAdminGuard } from '@postmill-ai/backend/services/auth/rbac/super-admin.guard';

@ApiTags('Admin Lifetime Codes')
@Controller('/admin/lifetime-codes')
// Minting grants a permanent AGENCY plan, so it is platform-operator-only.
// SuperAdminGuard is the structural gate; the handler check below is defense in
// depth (same pattern as AdminOrgsController / AdminProvidersController). This
// controller is registered in `authenticatedController`, which applies
// AuthMiddleware + CsrfMiddleware; the separate admin app authenticates with the
// super-admin JWT in the custom `auth` header.
@UseGuards(SuperAdminGuard)
export class AdminLifetimeCodesController {
  constructor(private readonly _codes: CodesService) {}

  private _assertSuperAdmin(user: User) {
    if (!user?.isSuperAdmin) {
      throw new HttpException('Unauthorized', 403);
    }
  }

  // Body: { count?: number } (1–10000, default 1). Returns { codes, count }.
  // Never log or persist the response: the codes are bearer-style entitlements.
  @Post()
  mint(@GetUserFromRequest() user: User, @Body() body: MintLifetimeCodesDto) {
    this._assertSuperAdmin(user);
    const count = body.count ?? 1;
    return { codes: this._codes.mintLifetimeCodes(count), count };
  }
}
