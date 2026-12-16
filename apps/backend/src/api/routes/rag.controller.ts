import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpException,
  HttpStatus,
  Logger,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Organization, User } from '@prisma/client';
import { ApiTags } from '@nestjs/swagger';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import { RagService, RagSettings, resolveStoredRagSecrets } from '@postmill-ai/nestjs-libraries/ai/governance/rag.service';
import { AiSettingsManager } from '@postmill-ai/nestjs-libraries/ai/ai-settings.manager';
import { AiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';
import { RagSearchDto } from '@postmill-ai/backend/dtos/rag/rag-search.dto';
import { RequirePermission } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { SuperAdminGuard } from '@postmill-ai/backend/services/auth/rbac/super-admin.guard';

// 'pgvector' = built-in Postmill default; the rest are remote stores.
const VECTOR_STORES = ['pgvector', 'pgvector-remote', 'qdrant', 'pinecone'];

// Secrets that live in the encrypted secretSettings blob. Older installs may
// still carry them as legacy plaintext in the ragSettings JSON.
const RAG_SECRET_FIELDS = ['qdrantApiKey', 'pgUrl', 'pineconeApiKey'] as const;

@ApiTags('RAG')
@Controller('/rag')
export class RagController {
  private readonly _logger = new Logger(RagController.name);

  constructor(
    private _ragService: RagService,
    private _aiSettingsManager: AiSettingsManager,
    private _aiSettingsService: AiSettingsService,
  ) {}

  private _assertSuperAdmin(user: User) {
    if (!user?.isSuperAdmin) {
      throw new HttpException('Super admin access required', HttpStatus.FORBIDDEN);
    }
  }

  private _scope(brandId?: string, scope?: string) {
    if (brandId && scope === 'unassigned') {
      throw new BadRequestException('brandId and unassigned scope are mutually exclusive');
    }
    return { brandProfileId: brandId, unassigned: scope === 'unassigned' };
  }

  @Get('/status')
  @RequirePermission('brands', 'read')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async getStatus(
    @GetOrgFromRequest() org: Organization,
    @Query('brandId') brandId?: string,
    @Query('scope') scope?: string,
  ) {
    const selection = this._scope(brandId, scope);
    return this._ragService.getStatus(org.id, selection.brandProfileId, selection.unassigned);
  }

  @Post('/index')
  @RequirePermission('brands', 'update')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  async indexContent(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body()
    body: {
      sourceType: string;
      content: string;
      sourceId?: string;
      brandId?: string;
    },
  ) {
    if (!body.sourceType || !body.content) {
      throw new BadRequestException('sourceType and content are required');
    }
    if (!['text', 'url', 'file'].includes(body.sourceType)) {
      throw new BadRequestException('sourceType must be "text", "url", or "file"');
    }

    const sourceId = body.sourceId || `${body.sourceType}_${Date.now()}`;

    try {
      await this._ragService.indexContent({
        organizationId: org.id,
        sourceType: body.sourceType,
        sourceId,
        content: body.content,
        brandProfileId: body.brandId,
      });

      return { success: true, sourceType: body.sourceType, sourceId };
    } catch (err) {
      if (err instanceof HttpException) throw err;
      this._logger.error(`RAG index failed: ${(err as Error).message}`);
      throw new HttpException('Indexing failed', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  @Get('/items')
  @RequirePermission('brands', 'read')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async listItems(
    @GetOrgFromRequest() org: Organization,
    @Query('offset') offset?: string,
    @Query('limit') limit?: string,
    @Query('sourceType') sourceType?: string,
    @Query('brandId') brandId?: string,
    @Query('scope') scope?: string,
  ) {
    const parsedOffset = offset ? Math.max(0, parseInt(offset, 10)) : 0;
    const parsedLimit = limit
      ? Math.min(100, Math.max(1, parseInt(limit, 10)))
      : 20;
    const selection = this._scope(brandId, scope);

    return this._ragService.getItems(org.id, {
      sourceType,
      offset: parsedOffset,
      limit: parsedLimit,
      ...selection,
    });
  }

  @Delete('/items/:sourceType/:sourceId')
  @RequirePermission('brands', 'update')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async deleteItem(
    @GetOrgFromRequest() org: Organization,
    @Param('sourceType') sourceType: string,
    @Param('sourceId') sourceId: string,
    @Query('brandId') brandId?: string,
    @Query('scope') scope?: string,
  ) {
    try {
      const selection = this._scope(brandId, scope);
      await this._ragService.deleteItem(
        org.id,
        sourceType,
        sourceId,
        selection.brandProfileId,
        selection.unassigned,
      );
      return { success: true };
    } catch (err) {
      if (err instanceof HttpException) throw err;
      this._logger.error(`RAG delete failed: ${(err as Error).message}`);
      throw new HttpException('Delete failed', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  @Post('/search')
  @RequirePermission('brands', 'read')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async search(
    @GetOrgFromRequest() org: Organization,
    @Body() body: RagSearchDto,
  ) {
    try {
      const results = await this._ragService.search({
        organizationId: org.id,
        query: body.query,
        limit: body.limit || 10,
        brandProfileId: body.brandId,
      });
      return { results };
    } catch (err) {
      if (err instanceof HttpException) throw err;
      this._logger.error(`RAG search failed: ${(err as Error).message}`);
      throw new HttpException('Search failed', HttpStatus.SERVICE_UNAVAILABLE);
    }
  }

  @Post('/backfill')
  @RequirePermission('brands', 'update')
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  async triggerBackfill(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: { brandId?: string },
  ) {
    try {
      const result = await this._ragService.backfill(org.id, user?.id, body.brandId);
      return { status: 'completed', ...result };
    } catch (err) {
      if (err instanceof HttpException) throw err;
      this._logger.error(`RAG backfill failed: ${(err as Error).message}`);
      throw new HttpException('Backfill failed', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  @Get('/settings')
  @UseGuards(SuperAdminGuard)
  @RequirePermission('ai-config', 'update')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async getSettings(@GetOrgFromRequest() org: Organization, @GetUserFromRequest() user: User) {
    this._assertSuperAdmin(user);
    const settings = await this._aiSettingsManager.getSettings();
    const rag = (settings?.ragSettings || {}) as Record<string, any>;
    const secret = (settings as any)?.secretSettings || {};
    const status = await this._ragService.getStatus(org.id);
    return {
      enabled: !!rag.enabled,
      effectiveEnabled: status.enabled,
      organizationEnabled: status.organizationEnabled,
      vectorStore: rag.vectorStore || 'pgvector',
      // Qdrant (remote)
      qdrantUrl: rag.qdrantUrl || '',
      qdrantCollection: rag.qdrantCollection || 'postmill_rag',
      distance: rag.distance || 'Cosine',
      qdrantConfigured: !!(rag.qdrantUrl || secret.qdrantApiKey),
      // Remote pgvector — never return the connection string (it carries the password).
      pgTable: rag.pgTable || 'postmill_rag',
      pgConfigured: !!(secret.pgUrl || rag.pgUrl),
      // Pinecone (remote) — never return the API key.
      pineconeIndex: rag.pineconeIndex || '',
      pineconeHost: rag.pineconeHost || '',
      pineconeConfigured: !!(secret.pineconeApiKey || rag.pineconeApiKey),
      // Empty means "use the AI provider's default embedding model".
      embeddingModel: typeof rag.embeddingModel === 'string' ? rag.embeddingModel : '',
      embeddingDimension: rag.embeddingDimension || 1536,
      chunkSize: rag.chunkSize || 500,
      chunkOverlap: rag.chunkOverlap || 100,
    };
  }

  @Put('/enabled')
  @RequirePermission('ai-config', 'update')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  async setEnabled(
    @GetOrgFromRequest() org: Organization,
    @Body() body: { enabled?: boolean | null },
  ) {
    if (body.enabled !== undefined && body.enabled !== null && typeof body.enabled !== 'boolean') {
      throw new BadRequestException('enabled must be a boolean or null');
    }
    return this._ragService.setOrgRagEnabled(
      org.id,
      body.enabled === undefined ? null : body.enabled,
    );
  }

  @Put('/settings')
  @UseGuards(SuperAdminGuard)
  @RequirePermission('ai-config', 'update')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  async saveSettings(
    @GetUserFromRequest() user: User,
    @Body()
    body: {
      enabled?: boolean;
      vectorStore?: string;
      qdrantUrl?: string;
      qdrantApiKey?: string | null;
      qdrantCollection?: string;
      distance?: string;
      pgUrl?: string | null;
      pgTable?: string;
      pineconeApiKey?: string | null;
      pineconeIndex?: string;
      pineconeHost?: string;
      embeddingModel?: string;
      embeddingDimension?: number;
      chunkSize?: number;
      chunkOverlap?: number;
    },
  ) {
    this._assertSuperAdmin(user);
    if (body.vectorStore && !VECTOR_STORES.includes(body.vectorStore)) {
      throw new BadRequestException(
        `vectorStore must be one of ${VECTOR_STORES.join(', ')}`,
      );
    }

    const settings = await this._aiSettingsManager.getSettings();
    const existing = (settings?.ragSettings || {}) as Record<string, any>;

    // Secrets are merged into the encrypted secretSettings blob — only overwrite a
    // secret when the field is present (the form omits unchanged secrets). An explicit
    // empty string or null clears the stored value instead of keeping the old one.
    const secret: Record<string, any> = { ...((settings as any)?.secretSettings || {}) };

    // A legacy plaintext-only secret is migrated into the encrypted blob before
    // the plaintext copy is stripped below. Otherwise a save with the field left
    // blank — exactly what the form's "configured — leave blank to keep"
    // affordance invites — would destroy the install's only copy of it.
    for (const field of RAG_SECRET_FIELDS) {
      if (secret[field] == null && typeof existing[field] === 'string' && existing[field]) {
        secret[field] = existing[field];
      }
    }

    const rag: Record<string, any> = { ...existing };
    // Never persist secrets in the plaintext ragSettings blob.
    for (const field of RAG_SECRET_FIELDS) {
      delete rag[field];
    }

    if (body.enabled !== undefined) rag.enabled = body.enabled;
    if (body.vectorStore !== undefined) rag.vectorStore = body.vectorStore;
    if (body.qdrantUrl !== undefined) rag.qdrantUrl = body.qdrantUrl;
    if (body.qdrantCollection !== undefined) rag.qdrantCollection = body.qdrantCollection;
    if (body.distance !== undefined) rag.distance = body.distance;
    if (body.pgTable !== undefined) rag.pgTable = body.pgTable;
    if (body.pineconeIndex !== undefined) rag.pineconeIndex = body.pineconeIndex;
    if (body.pineconeHost !== undefined) rag.pineconeHost = body.pineconeHost;
    if (body.embeddingModel !== undefined) {
      const trimmed = body.embeddingModel.trim();
      // An empty value clears the override and falls back to the provider's
      // catalog default embedding model.
      if (trimmed) rag.embeddingModel = trimmed;
      else delete rag.embeddingModel;
    }
    if (body.embeddingDimension !== undefined) rag.embeddingDimension = body.embeddingDimension;
    if (body.chunkSize !== undefined) rag.chunkSize = body.chunkSize;
    if (body.chunkOverlap !== undefined) rag.chunkOverlap = body.chunkOverlap;

    if (body.qdrantApiKey !== undefined) secret.qdrantApiKey = body.qdrantApiKey ?? '';
    if (body.pgUrl !== undefined) secret.pgUrl = body.pgUrl ?? '';
    if (body.pineconeApiKey !== undefined) secret.pineconeApiKey = body.pineconeApiKey ?? '';

    await this._aiSettingsService.upsertSystemSettings({
      ragSettings: rag,
      secretSettings: secret,
    });
    await this._aiSettingsManager.refreshCache();
    this._ragService.refreshSettings();

    return { success: true };
  }

  @Post('/settings/test-connection')
  @UseGuards(SuperAdminGuard)
  @RequirePermission('ai-config', 'update')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async testConnection(
    @GetUserFromRequest() user: User,
    @Body()
    body: {
      vectorStore: string;
      qdrantUrl?: string;
      qdrantApiKey?: string | null;
      qdrantCollection?: string;
      distance?: string;
      pgUrl?: string | null;
      pgTable?: string;
      pineconeApiKey?: string | null;
      pineconeIndex?: string;
      pineconeHost?: string;
      embeddingDimension?: number;
    },
  ) {
    this._assertSuperAdmin(user);
    if (!VECTOR_STORES.includes(body.vectorStore)) {
      throw new BadRequestException(
        `vectorStore must be one of ${VECTOR_STORES.join(', ')}`,
      );
    }

    // Fall back to stored secrets only when the form omits a secret. An explicit
    // empty string or null means "test with no secret", so pass it through.
    // Stored resolution matches runtime indexing: encrypted secretSettings
    // first, then any legacy plaintext value still living in ragSettings.
    const settings = await this._aiSettingsManager.getSettings();
    const storedSecrets = resolveStoredRagSecrets(settings);

    const result = await this._ragService.testConnection({
      enabled: true,
      vectorStore: body.vectorStore as RagSettings['vectorStore'],
      qdrantUrl: body.qdrantUrl,
      qdrantApiKey:
        body.qdrantApiKey !== undefined ? body.qdrantApiKey ?? '' : storedSecrets.qdrantApiKey,
      qdrantCollection: body.qdrantCollection,
      distance: body.distance as RagSettings['distance'],
      pgUrl: body.pgUrl !== undefined ? body.pgUrl ?? '' : storedSecrets.pgUrl,
      pgTable: body.pgTable,
      pineconeApiKey:
        body.pineconeApiKey !== undefined
          ? body.pineconeApiKey ?? ''
          : storedSecrets.pineconeApiKey,
      pineconeIndex: body.pineconeIndex,
      pineconeHost: body.pineconeHost,
      embeddingDimension: body.embeddingDimension,
    } as RagSettings);

    return result;
  }
}
