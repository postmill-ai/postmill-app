import { Body, Controller, Delete, Get, Header, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Organization } from '@prisma/client';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { CalendarShareService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/calendar-share.service';
import {
  CalendarShareTargetDto,
  UpdateCalendarShareDto,
} from '@postmill-ai/nestjs-libraries/dtos/posts/calendar-share.dto';
import { CheckPolicies } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import {
  AuthorizationActions,
  Sections,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { RequirePermission } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';

@ApiTags('Calendar sharing')
@Controller('/calendar-share')
export class CalendarShareController {
  constructor(private readonly _shareService: CalendarShareService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  @CheckPolicies([AuthorizationActions.Update, Sections.CAMPAIGNS])
  @RequirePermission('posts', 'update')
  getShare(@GetOrgFromRequest() org: Organization, @Query() query: CalendarShareTargetDto) {
    return this._shareService.getShare(org.id, query);
  }

  @Put()
  @Header('Cache-Control', 'private, no-store')
  @CheckPolicies([AuthorizationActions.Update, Sections.CAMPAIGNS])
  @RequirePermission('posts', 'update')
  saveShare(@GetOrgFromRequest() org: Organization, @Body() body: UpdateCalendarShareDto) {
    return this._shareService.saveShare(org.id, body);
  }

  @Delete()
  @Header('Cache-Control', 'private, no-store')
  @CheckPolicies([AuthorizationActions.Update, Sections.CAMPAIGNS])
  @RequirePermission('posts', 'update')
  disableShare(@GetOrgFromRequest() org: Organization, @Query() query: CalendarShareTargetDto) {
    return this._shareService.disableShare(org.id, query);
  }
}
