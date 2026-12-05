import { Body, Controller, Get, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Organization, User } from '@prisma/client';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import { RequirePermission } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { TemplateStoreService } from '@postmill-ai/nestjs-libraries/database/prisma/template-store/template-store.service';
import {
  CompleteTemplateStorePairingDto,
  StartTemplateStorePairingDto,
} from '@postmill-ai/nestjs-libraries/dtos/template-store/pairing.dto';

@ApiTags('Template store')
@Controller('/template-store')
export class TemplateStoreController {
  constructor(private readonly _templateStore: TemplateStoreService) {}

  @Get('/status')
  @RequirePermission('media', 'read')
  @ApiOperation({ summary: 'Read the sanitized template-store connection for this organization' })
  status(@GetOrgFromRequest() org: Organization) {
    return this._templateStore.status(org);
  }

  @Post('/pairing/start')
  @RequirePermission('organization', 'update')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  start(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: StartTemplateStorePairingDto
  ) {
    return this._templateStore.start(org, user, body.returnTo);
  }

  @Post('/pairing/complete')
  @RequirePermission('organization', 'update')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  complete(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: CompleteTemplateStorePairingDto
  ) {
    return this._templateStore.complete(org, user, body);
  }

  @Post('/pairing/disconnect')
  @RequirePermission('organization', 'update')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  disconnect(@GetOrgFromRequest() org: Organization) {
    return this._templateStore.disconnect(org);
  }
}
