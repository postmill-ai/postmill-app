import { BadRequestException, Body, Controller, Get, Headers, Param, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Organization, User } from '@prisma/client';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import { RequirePermission } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { TemplateStoreService } from '@postmill-ai/nestjs-libraries/database/prisma/template-store/template-store.service';
import { TemplateStoreSubmissionService } from '@postmill-ai/nestjs-libraries/database/prisma/template-store/template-store-submission.service';
import { CheckPolicies } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import { AuthorizationActions, Sections } from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { PermissionsService } from '@postmill-ai/backend/services/auth/permissions/permissions.service';
import { CreateTemplateStoreSubmissionDto, TemplateStoreTagQueryDto } from '@postmill-ai/nestjs-libraries/dtos/template-store/submission.dto';
import {
  CompleteTemplateStorePairingDto,
  StartTemplateStorePairingDto,
} from '@postmill-ai/nestjs-libraries/dtos/template-store/pairing.dto';

@ApiTags('Template store')
@Controller('/template-store')
export class TemplateStoreController {
  constructor(
    private readonly _templateStore: TemplateStoreService,
    private readonly _submissions: TemplateStoreSubmissionService,
    private readonly _permissions: PermissionsService
  ) {}

  private async assertVideoExportAllowance(org: Organization) {
    const ability = await this._permissions.check(
      org.id,
      org.createdAt,
      'ADMIN',
      [[AuthorizationActions.Create, Sections.VIDEO_EXPORTS]]
    );
    if (!ability.can(AuthorizationActions.Create, Sections.VIDEO_EXPORTS)) {
      throw new BadRequestException('Video-export allowance exhausted');
    }
  }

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

  @Get('/options')
  @RequirePermission('media', 'read')
  options(@GetOrgFromRequest() org: Organization, @Headers('accept-language') language?: string) {
    return this._submissions.options(org, language);
  }

  @Get('/tags')
  @RequirePermission('media', 'read')
  tags(@GetOrgFromRequest() org: Organization, @Query() query: TemplateStoreTagQueryDto) {
    return this._submissions.tags(org, query.q);
  }

  @Post('/submissions/image')
  @RequirePermission('media', 'create')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  submitImage(@GetOrgFromRequest() org: Organization, @GetUserFromRequest() user: User, @Body() body: CreateTemplateStoreSubmissionDto) {
    return this._submissions.create(org, user, body, 'image');
  }

  @Post('/submissions/video')
  @RequirePermission('media', 'create')
  @CheckPolicies(
    [AuthorizationActions.Create, Sections.MEDIA],
    [AuthorizationActions.Create, Sections.VIDEO_EXPORTS]
  )
  submitVideo(@GetOrgFromRequest() org: Organization, @GetUserFromRequest() user: User, @Body() body: CreateTemplateStoreSubmissionDto) {
    return this._submissions.create(org, user, body, 'video', () => this.assertVideoExportAllowance(org));
  }

  @Get('/designs/:designId/latest')
  @RequirePermission('media', 'read')
  latest(@GetOrgFromRequest() org: Organization, @Param('designId') designId: string) {
    return this._submissions.latest(org, designId);
  }

  @Get('/submissions/:id')
  @RequirePermission('media', 'read')
  @Throttle({ default: { limit: 2000, ttl: 3600000 } })
  submission(@GetOrgFromRequest() org: Organization, @Param('id') id: string) {
    return this._submissions.get(org, id);
  }

  @Post('/submissions/:id/retry')
  @RequirePermission('media', 'create')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  retry(@GetOrgFromRequest() org: Organization, @Param('id') id: string) {
    return this._submissions.retry(org, id, () => this.assertVideoExportAllowance(org));
  }

  @Post('/submissions/:id/cancel')
  @RequirePermission('media', 'create')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  cancel(@GetOrgFromRequest() org: Organization, @Param('id') id: string) {
    return this._submissions.cancel(org, id);
  }
}
