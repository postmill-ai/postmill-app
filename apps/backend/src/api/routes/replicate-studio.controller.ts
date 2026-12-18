import {
  Body,
  Controller,
  Get,
  Logger,
  Param,
  Post,
  UseFilters,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiTags } from '@nestjs/swagger';
import { CheckPolicies } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import {
  AuthorizationActions,
  Sections,
  SubscriptionException,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { RequirePermission } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { PermissionsService } from '@postmill-ai/backend/services/auth/permissions/permissions.service';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import { Organization, User } from '@prisma/client';
import { ReplicateRunnerService } from '@postmill-ai/nestjs-libraries/media/replicate-studio/replicate-runner.service';
import { ReplicateCatalogService } from '@postmill-ai/nestjs-libraries/media/replicate-studio/replicate-catalog.service';
import { ReplicateEnhanceService } from '@postmill-ai/nestjs-libraries/media/replicate-studio/replicate-enhance.service';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { OrgMediaProviderSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/org-media-provider-settings.service';
import {
  StorageService,
  VIRTUAL_LOCAL_STORAGE_PROVIDER_ID,
} from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { EstimateDto, RunSyncDto, RunAsyncDto, SaveUrlDto, MergeDto, EnhancePromptDto } from '@postmill-ai/nestjs-libraries/dtos/replicate';
import { estimate } from '@postmill-ai/nestjs-libraries/media/replicate-studio/replicate-cost';
import { MediaBudgetFilter } from '@postmill-ai/backend/api/routes/media-budget.filter';

@ApiTags('Replicate Studio')
@Controller('/media/replicate')
@UseFilters(MediaBudgetFilter)
export class ReplicateStudioController {
  private readonly _logger = new Logger(ReplicateStudioController.name);

  constructor(
    private readonly _runner: ReplicateRunnerService,
    private readonly _catalog: ReplicateCatalogService,
    private readonly _enhance: ReplicateEnhanceService,
    private readonly _fileService: FileService,
    private readonly _permissionsService: PermissionsService,
    private readonly _notificationService: NotificationService,
    private readonly _storageService: StorageService,
    private readonly _orgMediaProviderSettings: OrgMediaProviderSettingsService,
  ) {}

  // The run routes need operation-aware admission: run/async always persists
  // an artifact, but run/sync's STT branch returns transcript text only (no
  // File row, no media job). The static STORAGE policy only proves the plan
  // offers storage; the hosted byte cap is destination-aware and enforced
  // before the paid provider call so an entitled BYO destination is admitted
  // while a platform write is refused once the hosted meter is full.
  private async _assertStoragePlan(org: Organization) {
    const ability = await this._permissionsService.check(
      org.id,
      org.createdAt,
      // The role argument is not consulted by the STORAGE branch.
      'USER',
      [[AuthorizationActions.Create, Sections.STORAGE]]
    );
    if (!ability.can(AuthorizationActions.Create, Sections.STORAGE)) {
      throw new SubscriptionException({
        section: Sections.STORAGE,
        action: AuthorizationActions.Create,
      });
    }
  }

  // Sync results are persisted later through save-url under the request folder.
  // Resolve as a write destination so an unmounted BYO folder is refused here,
  // before the paid provider call, instead of only at the later save-url import.
  private async _folderStorageConfigId(
    orgId: string,
    folderId?: string | null,
  ): Promise<string | null> {
    if (!folderId) return null;
    const { configId } =
      await this._storageService.resolveAdapterForFolderWithConfigId(
        folderId,
        orgId,
        { forWrite: true },
      );
    return configId;
  }

  // Async completions land in the storage bound to the media provider (the
  // same binding MediaJobLifecycleService uses for saveGeneratedMedia).
  private async _replicateStorageConfigId(orgId: string): Promise<string | null> {
    const config = await this._orgMediaProviderSettings.getConfigForProvider(
      orgId,
      'replicate',
    );
    const bound = config?.storageProviderId ?? null;
    return bound === VIRTUAL_LOCAL_STORAGE_PROVIDER_ID ? null : bound;
  }

  @Get('/status')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  async getStatus(@GetOrgFromRequest() org: Organization) {
    try {
      await this._catalog.getReplicateKey(org.id);
      return { configured: true };
    } catch {
      return { configured: false };
    }
  }

  @Get('/categories')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  async getCategories() {
    return this._catalog.getCategories();
  }

  @Get('/categories/:category/models')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  async getModels(
    @Param('category') category: string,
    @GetOrgFromRequest() org: Organization,
  ) {
    return this._catalog.listModels(category, org.id);
  }

  @Get('/models/:owner/:name')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  async getModel(
    @Param('owner') owner: string,
    @Param('name') name: string,
    @GetOrgFromRequest() org: Organization,
  ) {
    return this._catalog.getModel(owner, name, org.id);
  }

  @Post('/estimate')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  async estimate(
    @Body() body: EstimateDto,
  ) {
    return estimate(body.modelId, body.input);
  }

  @Post('/run/sync')
  // Sync image runs persist an artifact, so the hosted storage meter is part of
  // their billing gate: an org with no storage headroom must be refused before
  // the paid Replicate prediction, not later at the save-url import. The check
  // is operation-aware because the STT branch returns transcript text only
  // (no File row, no media job) and must not be blocked by a storage cap. MEDIA
  // itself is never paywalled, but stays documented as part of the entitlement.
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async runSync(
    @Body() body: RunSyncDto,
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
  ) {
    if (body.operation === 'image') {
      await this._assertStoragePlan(org);
      const configId = await this._folderStorageConfigId(org.id, body.folderId);
      await this._storageService.assertHostedStorageHeadroom(org.id, configId);
      return this._runner.runSync(org.id, user.id, {
        modelId: body.modelId,
        input: body.input,
        operation: body.operation,
      });
    }

    // STT: no credit gate, no credit consumption, and no artifact write — so
    // no storage admission either.
    return this._runner.runSync(org.id, user.id, {
      modelId: body.modelId,
      input: body.input,
      operation: body.operation,
    });
  }

  @Post('/run/async')
  // Every async run (image, video, audio) persists an artifact, so the hosted
  // storage meter is part of the billing gate: a capped org must not be billed
  // for an artifact that completion would then refuse to store.
  @CheckPolicies(
    [AuthorizationActions.Create, Sections.STORAGE],
    [AuthorizationActions.Create, Sections.MEDIA]
  )
  @RequirePermission('media', 'create')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async runAsync(
    @Body() body: RunAsyncDto,
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
  ) {
    const configId = await this._replicateStorageConfigId(org.id);
    await this._storageService.assertHostedStorageHeadroom(org.id, configId);
    if (body.operation === 'video' || body.operation === 'image') {
      return this._runner.runAsync(org.id, user.id, {
        modelId: body.modelId,
        input: body.input,
        folderId: body.folderId,
        operation: body.operation,
      });
    }

    // Audio: no credit consumption — the artifact still persists, so the
    // route-level storage gate above applies.
    return this._runner.runAsync(org.id, user.id, {
      modelId: body.modelId,
      input: body.input,
      folderId: body.folderId,
      operation: body.operation,
    });
  }

  @Get('/jobs/:id')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  // The result panel and the merge editor both poll this every 6s (600/h each), sitting
  // exactly on the global per-handler/per-org backstop. Give it headroom.
  @Throttle({ default: { limit: 2000, ttl: 3600000 } })
  async getJob(
    @Param('id') id: string,
    @GetOrgFromRequest() org: Organization,
  ) {
    return this._runner.getJob(org.id, id);
  }

  @Post('/enhance-prompt')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async enhancePrompt(
    @Body() body: EnhancePromptDto,
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
  ) {
    return this._enhance.enhance(org.id, user.id, body.prompt, body.mode || 'positive');
  }

  @Post('/save-url')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async saveUrl(
    @Body() body: SaveUrlDto,
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
  ) {
    const saved = await this._fileService.importFromUrl(org.id, {
      url: body.url,
      name: body.name,
      folderId: body.folderId,
    });
    await this._notifyReplicateSaved(org.id, user.id, saved);
    return saved;
  }

  /**
   * Sync Replicate runs resolve to a transient provider URL that the client
   * persists through `/save-url`. The dialog or tab may be gone by the time the
   * import finishes, so leave a persistent in-app notice for the initiating
   * member pointing at Files. Best-effort: a failed notice must never discard
   * the artifact that is already saved.
   */
  private async _notifyReplicateSaved(
    orgId: string,
    userId: string,
    saved: { id: string; name: string; path: string; type?: string | null }
  ): Promise<void> {
    const operation =
      saved.type === 'video' || saved.type === 'audio' || saved.type === 'document'
        ? saved.type
        : 'image';
    try {
      await this._notificationService.notify({
        orgId,
        category: 'media',
        title: `Replicate ${operation} ready`,
        message: `Your Replicate ${operation} "${saved.name}" was generated and saved to Files.`,
        link: '/files',
        metadata: {
          fileId: saved.id,
          path: saved.path,
          operation,
        },
        targetUserIds: [userId],
        inAppTargetUserId: userId,
        channels: { email: false, push: false, inApp: true, comms: false },
      });
    } catch (err) {
      this._logger.warn(
        `Replicate save notification failed: ${(err as Error).message}`
      );
    }
  }

  @Post('/merge')
  @CheckPolicies(
    [AuthorizationActions.Create, Sections.MEDIA],
    [AuthorizationActions.Create, Sections.VIDEO_EXPORTS]
  )
  @RequirePermission('media', 'create')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  async merge(
    @Body() body: MergeDto,
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
  ) {
    return this._runner.runMerge(org.id, user.id, {
      clips: body.clips,
      transitions: body.transitions,
      folderId: body.folderId,
    });
  }
}
