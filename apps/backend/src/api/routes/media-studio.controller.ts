import { Body, Controller, Get, Headers, Param, Post, Query, UseFilters } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { ApiTags } from '@nestjs/swagger';
import { CheckPolicies } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import { AuthorizationActions, Sections } from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { RequirePermission } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import { Organization, User } from '@prisma/client';
import { MediaStudioService } from '@postmill-ai/nestjs-libraries/media/studio/media-studio.service';
import { MediaStudioGenerateDto } from '@postmill-ai/nestjs-libraries/dtos/media-studio/media-studio.generate.dto';
import { MediaBudgetFilter } from '@postmill-ai/backend/api/routes/media-budget.filter';

// Generic studio endpoint shared by every descriptor-driven provider studio (Runway,
// Luma, MiniMax, Kling, …). No provider-specific code — the adapter + descriptor carry
// all differences.
@ApiTags('Media Studio')
@Controller('/media/studio')
export class MediaStudioController {
  constructor(private readonly _studio: MediaStudioService) {}

  @Get('/:provider/status')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  getStatus(
    @Param('provider') provider: string,
    @GetOrgFromRequest() org: Organization,
    @Query('version') version?: string,
  ) {
    return this._studio.getStatus(org.id, provider, version);
  }

  @Get('/:provider/jobs')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  // The studio render queue polls this every 5s while a job is running (720/h), which
  // overruns the global per-handler/per-org backstop of 600/h.
  @Throttle({ default: { limit: 2000, ttl: 3600000 } })
  getJobs(
    @Param('provider') provider: string,
    @GetOrgFromRequest() org: Organization,
    @Query('version') version?: string,
  ) {
    return this._studio.listJobs(org.id, provider, version);
  }

  // Runtime model catalog for the studio's dynamic model dropdown.
  @Get('/:provider/models')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  getModels(
    @Param('provider') provider: string,
    @Query('operation') operation: string,
    @GetOrgFromRequest() org: Organization,
    @Query('version') version?: string,
  ) {
    const op = operation === 'video' || operation === 'audio' ? operation : 'image';
    return this._studio.listModels(org.id, provider, op, version);
  }

  @Post('/:provider/generate')
  // Every studio generate call persists its artifact, so the hosted storage
  // meter is part of the billing gate: an org with no storage headroom must be
  // refused here, before the provider is called (and billed). MEDIA itself is
  // never paywalled, but stays documented as part of the entitlement.
  @CheckPolicies(
    [AuthorizationActions.Create, Sections.STORAGE],
    [AuthorizationActions.Create, Sections.MEDIA]
  )
  @RequirePermission('media', 'create')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  // Every descriptor studio is budget-gated by MediaStudioService (KAN-1633);
  // map the refusal to the same 429 envelope as /media/replicate/run/* and the
  // classic /media/* routes.
  @UseFilters(MediaBudgetFilter)
  async generate(
    @Param('provider') provider: string,
    @Body() body: MediaStudioGenerateDto,
    @Headers('x-idempotency-key') idempotencyKey: string | undefined,
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Query('version') version?: string,
  ) {
    // Optional idempotency: a retry after an ambiguous client-side timeout re-sends
    // the same X-Idempotency-Key and cannot start a second PAID media job. Absent
    // key → unchanged behaviour. Header-based so no DTO/whitelist change. The claim
    // fails OPEN on a Redis outage (never fail the generate) and is RELEASED if the
    // dispatch throws, so a definite failure is retryable while a successful start
    // still dedups an ambiguous timeout. (3.2)
    if (idempotencyKey) {
      let claimed = true;
      try {
        const res = await ioRedis.set(
          `idem:${org.id}:${idempotencyKey}`,
          '1',
          'EX',
          86400,
          'NX',
        );
        claimed = res === 'OK';
      } catch {
        claimed = true; // Redis down → fail open
      }
      if (!claimed) {
        // Hand back the ORIGINAL job's id (stored once the first dispatch
        // succeeded) so the caller can re-attach its poll loop — a bare
        // `{ duplicate: true }` left compact studios with nothing to track.
        let jobId: string | undefined;
        try {
          const stored = await ioRedis.get(`idem:${org.id}:${idempotencyKey}`);
          if (stored && stored !== '1') jobId = stored;
        } catch {
          // best-effort — the client just can't re-attach
        }
        return { duplicate: true, jobId };
      }
    }
    try {
      const result = await this._studio.generate(org.id, user.id, provider, {
        operation: body.operation,
        model: body.model,
        input: body.input,
        mediaInputs: body.mediaInputs,
        folderId: body.folderId,
        version,
      });
      // Upgrade the claim marker to the job id so a duplicate retry can adopt
      // the in-flight job (see above). Same 24h TTL as the original claim.
      if (idempotencyKey && result?.jobId) {
        try {
          await ioRedis.set(
            `idem:${org.id}:${idempotencyKey}`,
            result.jobId,
            'EX',
            86400,
          );
        } catch {
          // best-effort — dedup still works, re-attach just degrades
        }
      }
      return result;
    } catch (e) {
      if (idempotencyKey) {
        try {
          await ioRedis.del(`idem:${org.id}:${idempotencyKey}`);
        } catch {
          // best-effort release — a stale key just expires at the 24h TTL
        }
      }
      throw e;
    }
  }
}
