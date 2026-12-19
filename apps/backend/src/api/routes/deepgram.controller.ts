import { Body, Controller, Get, Post, UseFilters } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiTags } from '@nestjs/swagger';
import { CheckPolicies } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import { AuthorizationActions, Sections } from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { RequirePermission } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import { Organization, User } from '@prisma/client';
import { DeepgramService } from '@postmill-ai/nestjs-libraries/media/deepgram/deepgram.service';
import { SaveTranscriptDto, TranscribeDto } from '@postmill-ai/nestjs-libraries/dtos/deepgram';
import { MediaBudgetFilter } from '@postmill-ai/backend/api/routes/media-budget.filter';

@ApiTags('Deepgram Studio')
@Controller('/media/deepgram')
// A budget refusal on the paid transcription route maps to the standard 429
// BudgetExceeded envelope (KAN-1634).
@UseFilters(MediaBudgetFilter)
export class DeepgramController {
  constructor(private readonly _deepgram: DeepgramService) {}

  @Get('/status')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  getStatus(@GetOrgFromRequest() org: Organization) {
    return this._deepgram.getStatus(org.id);
  }

  @Post('/transcribe')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  transcribe(@Body() body: TranscribeDto, @GetOrgFromRequest() org: Organization) {
    return this._deepgram.transcribe(org.id, {
      fileId: body.fileId,
      model: body.model,
      language: body.language,
    });
  }

  @Post('/save-transcript')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  saveTranscript(
    @Body() body: SaveTranscriptDto,
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
  ) {
    return this._deepgram.saveTranscript(org.id, user?.id, {
      text: body.text,
      segments: body.segments,
    });
  }
}
