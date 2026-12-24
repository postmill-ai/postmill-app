import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { Blob } from 'buffer';
import { FormData } from 'undici';
import type { Organization, User } from '@prisma/client';
import { TemplateStoreRepository } from './template-store.repository';
import { TemplateStoreService } from './template-store.service';
import {
  TEMPLATE_STORE_HANDLER_UNAVAILABLE_CODE,
  TEMPLATE_STORE_HANDLER_UNAVAILABLE_MESSAGE,
  TEMPLATE_STORE_HANDLER_UNAVAILABLE_PREFIX,
} from './template-store.constants';
import { DesignService } from '@postmill-ai/nestjs-libraries/database/prisma/design/design.service';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { redactSecrets } from '@postmill-ai/provider-kernel';
import { FileService, isStorageObjectAlreadyAbsent } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { DesignExportService } from '@postmill-ai/nestjs-libraries/media/design-export/design-export.service';
import { VideoRenderService } from '@postmill-ai/nestjs-libraries/media/design-render/video-render.service';
import { DesignerDocService } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.service';
import { collectDocFileIds, collectDocFontFamilies } from '@postmill-ai/nestjs-libraries/media/designer-doc/doc-file-refs';
import { BrandsService } from '@postmill-ai/nestjs-libraries/brands/brands.service';
import { acquireLockWithOwner, releaseLock } from '@postmill-ai/nestjs-libraries/redis/redis-lock';
import { inngest, isInngestEnabled } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { QuotaExceededException } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/quota.exception';
import { isStoragePathWithinPrefixes } from '@postmill-ai/nestjs-libraries/upload/storage-path';
import type { CreateTemplateStoreSubmissionDto } from '@postmill-ai/nestjs-libraries/dtos/template-store/submission.dto';
import type { DesignerDoc } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';
import {
  TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS,
  templateStoreSubmissionExpiryMs,
} from '@postmill-ai/helpers/utils/template.store.submission.retention';

export const TEMPLATE_STORE_SUBMIT_EVENT = 'template-store/submit';
export const TEMPLATE_STORE_MAX_PART_BYTES = 200 * 1024 * 1024;
export const TEMPLATE_STORE_MAX_SUBMISSION_BYTES = 600 * 1024 * 1024;
export const TEMPLATE_STORE_MAX_UPLOAD_ATTEMPTS = 8;
export const TEMPLATE_STORE_DESTINATION_MISMATCH_MESSAGE =
  'This submission belongs to a different Postmill Templates store or seller account. Reconnect that account in Settings and retry, or cancel and start a new submission.';
// A queued submission whose handler never claims it — or a video submission whose
// renders finished before any handler consumed the result — stays at the indeterminate
// progress bar forever. Bounding the wait turns that into an actionable failure
// instead of an endless redispatch loop. Override with the env var if needed.
export const TEMPLATE_STORE_QUEUED_TIMEOUT_MS = 30 * 60_000;

const ACTIVE_SUBMISSION_STATUSES = ['queued', 'rendering', 'packaging', 'ready', 'uploading', 'uncertain', 'awaiting_credits'];
const RENDER_RESERVATION_STATUSES = ['queued', 'rendering'];
// A legacy unbound row in one of these states may already have a store listing
// even though its original destination was never recorded. A cancelled legacy
// upload keeps this code so reopening Sell Design still warns about duplicates.
const LEGACY_DUPLICATE_RISK_STATUSES = [
  'live', 'pending_review', 'submitted', 'processing', 'moderated', 'uncertain', 'uploading',
];
const LEGACY_UNKNOWN_UPLOAD_CODE = 'upload_outcome_unknown';

const TERMINAL_STORE_REFUSAL_CODES = new Set([
  'file_unreadable', 'file_wrong_type', 'file_unsupported_format',
  'file_inconsistent', 'file_unexpected_entry', 'doc_unreadable',
  'doc_mode_unknown', 'doc_no_variants', 'doc_too_many_variants',
  'doc_instance_reference', 'asset_missing', 'asset_unreferenced',
  'preview_missing', 'render_missing', 'render_unknown_variant',
  'render_unexpected', 'unsupported_media_type', 'submission_too_large',
  'category_unknown', 'category_not_assignable', 'category_limit',
  'tag_invalid', 'tag_limit', 'invalid_terms', 'idempotency_mismatch',
  'not_found', 'not_reviewable',
]);

// Store statuses worth telling the submitter about. The dialog polls only while
// a submission is actionable, so a member who closes it learns these outcomes
// only by reopening Sell Design — unless the outcome is delivered as a notice.
const NOTIFIABLE_STORE_STATUSES = new Set([
  'pending_review', 'live', 'rejected', 'moderated', 'suspended', 'delisted', 'deleted', 'failed',
]);

// User-facing failure copy for the codes this flow can end on. Never surface the
// operator-facing backend message when a specific explanation exists.
const FAILURE_COPY: Record<string, string> = {
  handler_unavailable:
    'The submission did not start in time. Reopen Sell Design and resume it; if this keeps happening, ask an administrator to check the background job system.',
  render_failed: 'A video format could not be rendered. Reopen Sell Design to start a new attempt.',
  render_missing: 'A temporary video render is no longer available. Start a new submission to render that format again.',
  render_enqueue_failed: 'A video render could not be queued. Check video-export availability, then start a new submission.',
  submission_too_large: 'The package exceeded the store size limits. Reduce embedded media or video sizes before starting a new submission.',
  packaging_failed: 'Postmill could not build the editable design package. Start a new submission; if this repeats, check the design’s linked assets and fonts.',
  artifact_invalid: 'The store rejected the design package as invalid. Review the design’s assets and fonts before starting a new submission.',
  submission_expired: 'The submission expired before the store confirmed an outcome. Check the selling dashboard before creating another submission.',
  upload_outcome_unknown: 'The store never confirmed the upload outcome. Check the selling dashboard for a duplicate before starting another submission.',
  store_validation_unknown: `The store could not validate this submission with the installed version. Your files are preserved for ${TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.image} days (${TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.video} days for video submissions); update or retry after the store and install are compatible.`,
  store_validation_expired: `This submission was kept for ${TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.image} days (${TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.video} days for video submissions) waiting for the store or install to be updated. Its files have now been released. Start a new submission once they are compatible.`,
};

// Legacy unbound rows cannot be resumed from Sell Design, so their failure
// notices must only point at actions the UI actually offers.
const LEGACY_UNBOUND_FAILURE_COPY: Record<string, string> = {
  handler_unavailable:
    'The submission did not start in time. Open Sell Design and start a new submission; if this keeps happening, ask an administrator to check the background job system.',
};

const escapeNotificationHtml = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

interface RenderArtifact {
  outputId: string;
  jobId?: string;
  fileId?: string;
  status: 'pending' | 'rendering' | 'completed' | 'deleted';
  sha256?: string;
  bytes?: number;
  mime?: string;
  storageProviderId?: string | null;
  storagePath?: string;
}

function markRenderDeleted(render: RenderArtifact) {
  render.status = 'deleted';
  delete render.storagePath;
  delete render.storageProviderId;
}

export interface TemplateStoreJobReadiness {
  jobReady: boolean;
  jobError?: string;
}

const STOCK_SOURCES = new Set([
  'stock', 'unsplash', 'pexels', 'pixabay', 'giphy', 'jamendo', 'iconify',
  'adobe-stock', 'vecteezy', 'envato', 'magnific',
]);

const validOrigin = (value: string | null | undefined) => {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
};

const instanceOrigin = () => validOrigin(process.env.FRONTEND_URL);

/**
 * Only this instance's own upload URLs are local. Path shape alone is not
 * enough: an external origin can serve `/uploads/...` too, and treating that
 * as local would hide it from the seller's rights review.
 */
const isInstanceUploadUrl = (url: URL, origin: string | null) =>
  !!origin &&
  url.origin === origin &&
  /^\/(?:api\/)?uploads\//.test(url.pathname);

const externalHosts = (doc: unknown, localPrefixes: readonly string[]) => {
  const hosts = new Set<string>();
  const origin = instanceOrigin();
  const isLocal = (entry: string) => {
    try {
      const url = new URL(entry);
      if (!isInstanceUploadUrl(url, origin)) return false;
      // The frontend uploads route can also appear as /api/uploads/...; treat
      // the alias as the same org-scoped path, never as a host-agnostic local URL.
      if (url.pathname.startsWith('/api/uploads/')) {
        url.pathname = url.pathname.slice('/api'.length);
        return isStoragePathWithinPrefixes(url.toString(), localPrefixes);
      }
    } catch {
      return false;
    }
    return isStoragePathWithinPrefixes(entry, localPrefixes);
  };
  const walk = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const entry of Object.values(value)) {
      if (typeof entry === 'string' && /^https?:\/\//i.test(entry)) {
        try {
          const url = new URL(entry);
          if (!isLocal(entry)) hosts.add(url.host);
        } catch {
          continue;
        }
      } else {
        walk(entry);
      }
    }
  };
  walk(doc);
  return [...hosts].sort();
};

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const metadataOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
const pairingRepairRequired = (error: unknown) => {
  if (!(error instanceof BadRequestException)) return false;
  const response = error.getResponse();
  return !!response && typeof response === 'object' && (response as any).error === 'pairing_repair_required';
};
const destinationMismatch = (error: unknown) => {
  if (!(error instanceof BadRequestException)) return false;
  const response = error.getResponse();
  return !!response && typeof response === 'object' && (response as any).error === 'destination_mismatch';
};
const errorBody = async (response: Awaited<ReturnType<TemplateStoreService['request']>>) => {
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  return {
    code: typeof body.error === 'string' ? body.error : `http_${response.status}`,
    message: typeof body.error_description === 'string'
      ? body.error_description
      : Array.isArray(body.message)
        ? body.message.filter((item): item is string => typeof item === 'string').join('; ')
        : typeof body.message === 'string'
          ? body.message
          : 'The store refused this submission',
  };
};

const unsupportedStoreFields = (message: string) => {
  const details = message.split(';').map((detail) => detail.trim()).filter(Boolean);
  return details.length > 0 && details.every((detail) => /^property\s+\S+\s+should not exist$/.test(detail));
};

@Injectable()
export class TemplateStoreSubmissionService {
  private readonly _logger = new Logger(TemplateStoreSubmissionService.name);
  private readonly _active = new Set<string>();

  constructor(
    private readonly _repository: TemplateStoreRepository,
    private readonly _store: TemplateStoreService,
    private readonly _designs: DesignService,
    private readonly _designerDocs: DesignerDocService,
    private readonly _files: FileService,
    private readonly _storage: StorageService,
    private readonly _exports: DesignExportService,
    private readonly _video: VideoRenderService,
    private readonly _brands: BrandsService,
    private readonly _notifications: NotificationService
  ) {}

  /**
   * Terminal Sell Design outcomes must reach the submitter even when the dialog
   * was closed long before: the only other surface is the latest-submission read
   * on reopen. Best-effort — a notification failure never changes the outcome.
   */
  private async notifyOutcome(
    submission: {
      id: string;
      organizationId: string;
      submittedByUserId: string;
      designId?: string | null;
      sourceName?: string;
    },
    outcome: { kind: 'accepted' | 'failed' | 'listing'; status: string; title: string; message: string }
  ) {
    try {
      await this._notifications.notify({
        orgId: submission.organizationId,
        category: 'media',
        title: outcome.title,
        message: outcome.message,
        ...(submission.designId ? { link: `/media/designer?designId=${submission.designId}` } : {}),
        metadata: {
          templateStoreSubmissionId: submission.id,
          sellDesignOutcome: outcome.kind,
          sellDesignStatus: outcome.status,
        },
        // A submission is one member's action, not an org-wide event. The media
        // category still obeys that member's email/push/in-app preferences.
        targetUserIds: [submission.submittedByUserId],
        inAppTargetUserId: submission.submittedByUserId,
      });
    } catch (error) {
      this._logger.warn(
        `Submission ${submission.id}: outcome notification failed: ${(error as Error)?.message}`
      );
    }
  }

  private notifyAccepted(submission: any, status: string) {
    const name = escapeNotificationHtml(submission.sourceName || 'Your design');
    if (status === 'live') {
      return this.notifyOutcome(submission, {
        kind: 'accepted',
        status,
        title: 'Your design is live',
        message: `“${name}” is approved and on sale in Postmill Templates.`,
      });
    }
    if (status === 'pending_review') {
      return this.notifyOutcome(submission, {
        kind: 'accepted',
        status,
        title: 'Your design is pending review',
        message: `“${name}” was accepted by Postmill Templates. An operator now reviews it before it can go on sale.`,
      });
    }
    return this.notifyOutcome(submission, {
      kind: 'accepted',
      status,
      title: 'Your design was submitted',
      message: `“${name}” was accepted by Postmill Templates and the store is processing it.`,
    });
  }

  private notifyFailed(submission: any, code: string, detail?: string, status = 'failed') {
    const fallback = detail
      ? `The submission could not be completed: ${escapeNotificationHtml(redactSecrets(detail))}`
      : 'The submission could not be completed. Reopen Sell Design to start a new attempt.';
    const message = (this.destinationUnbound(submission) ? LEGACY_UNBOUND_FAILURE_COPY[code] : undefined)
      || FAILURE_COPY[code]
      || fallback;
    return this.notifyOutcome(submission, {
      kind: 'failed',
      status,
      title: status === 'needs_reconciliation'
        ? 'Check your Sell Design submission'
        : 'Your Sell Design submission failed',
      message,
    });
  }

  private notifyStoreStatus(submission: any, status: string, processingError?: string | null) {
    if (!NOTIFIABLE_STORE_STATUSES.has(status)) return Promise.resolve();
    if (status === 'pending_review' || status === 'live') return this.notifyAccepted(submission, status);
    if (status === 'failed') {
      return this.notifyFailed(submission, submission.errorCode || 'store_failed', processingError || undefined);
    }
    const name = escapeNotificationHtml(submission.sourceName || 'Your design');
    const copy: Record<string, { title: string; message: string }> = {
      rejected: {
        title: 'Your design was not approved',
        message: `The store did not approve “${name}”. Open the selling dashboard for the review details.`,
      },
      moderated: {
        title: 'The store moderated your listing',
        message: `The store changed the listing for “${name}”. Open the selling dashboard for the decision and next steps.`,
      },
      suspended: {
        title: 'Your listing was paused by the store',
        message: `The store paused the listing for “${name}”. Existing purchases are unaffected.`,
      },
      delisted: {
        title: 'Your listing was removed from sale',
        message: `“${name}” is no longer available for new purchases. Existing buyers keep their files.`,
      },
      deleted: {
        title: 'Your listing was deleted from the storefront',
        message: `The store removed “${name}” from the storefront.`,
      },
    };
    const selected = copy[status];
    if (!selected) return Promise.resolve();
    return this.notifyOutcome(submission, { kind: 'listing', status, ...selected });
  }

  private limits() {
    const part = Number(process.env.TEMPLATE_STORE_MAX_PART_BYTES) || TEMPLATE_STORE_MAX_PART_BYTES;
    const total = Number(process.env.TEMPLATE_STORE_MAX_SUBMISSION_BYTES) || TEMPLATE_STORE_MAX_SUBMISSION_BYTES;
    return { part, total };
  }

  private projectedRenderBytes(doc: any) {
    if (doc?.mode !== 'video') return 0;
    const outputs = Array.isArray(doc.outputs) ? doc.outputs : [];
    return outputs.reduce((sum: number, output: any) => {
      const seconds = Math.max(1, Number(output.durationMs || 10000) / 1000);
      const bitrate = Number(output.bitrateKbps || 8000);
      return sum + Math.ceil(seconds * bitrate * 1000 / 8 * 1.08);
    }, 0);
  }

  private activeArtifactBytes(
    submissions: Array<{
      archiveBytes: number;
      renders: unknown;
      reservedBytes?: number;
      sourceDoc?: unknown;
      mode?: string;
    }>
  ) {
    return submissions.reduce((total, item) => {
      const renders = Array.isArray(item.renders) ? item.renders as RenderArtifact[] : [];
      const renderBytes = renders.reduce((sum, render) => sum + (render.bytes || 0), 0);
      const actual = item.archiveBytes + renderBytes;
      // Rows created before reservations were recorded still project their pending
      // renders from the stored document.
      const legacyProjection = !item.reservedBytes && item.mode === 'video'
        ? this.projectedRenderBytes(item.sourceDoc)
        : 0;
      return total + Math.max(actual, item.reservedBytes || 0, legacyProjection);
    }, 0);
  }

  private async withArtifactAllowanceLock<T>(orgId: string, run: () => Promise<T>): Promise<T> {
    const lockKey = `template-store:artifacts:${orgId}`;
    let owner = await acquireLockWithOwner(lockKey, 120);
    for (let attempt = 0; !owner && attempt < 100; attempt++) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
      owner = await acquireLockWithOwner(lockKey, 120);
    }
    if (!owner) {
      throw new ServiceUnavailableException('The store artifact allowance is busy; retry this submission');
    }
    try {
      return await run();
    } finally {
      await releaseLock(lockKey, owner);
    }
  }

  private destinationUnbound(submission: any) {
    return !submission.storeOrigin || !submission.storeAccountId;
  }

  private destinationUnboundDuplicateRisk(submission: any) {
    if (!this.destinationUnbound(submission)) return false;
    if (submission.storeTemplateId) return true;
    if (LEGACY_DUPLICATE_RISK_STATUSES.includes(submission.status)) return true;
    if (submission.status !== 'cancelled') return false;
    const code = submission.errorCode === 'cleanup_pending'
      ? submission.cleanupErrorCode
      : submission.errorCode;
    return code === LEGACY_UNKNOWN_UPLOAD_CODE;
  }

  private destinationMatches(submission: any, pairing: any) {
    return !!pairing
      && !this.destinationUnbound(submission)
      && submission.storeOrigin === pairing.storeOrigin
      && submission.storeAccountId === pairing.storeAccountId;
  }

  private async assertDestination(submission: any) {
    const pairing = await this._repository.findPairing(submission.organizationId);
    if (!pairing || pairing.needsRepair || pairing.storeOrigin !== this._store.storeOrigin()) {
      throw new BadRequestException({ error: 'pairing_repair_required' });
    }
    if (!this.destinationMatches(submission, pairing)) {
      await this._repository.updateSubmission(submission.organizationId, submission.id, {
        errorCode: 'destination_mismatch',
        errorMessage: TEMPLATE_STORE_DESTINATION_MISMATCH_MESSAGE,
      });
      throw new BadRequestException({
        error: 'destination_mismatch',
        error_description: TEMPLATE_STORE_DESTINATION_MISMATCH_MESSAGE,
      });
    }
  }

  private async inspectAssets(orgId: string, doc: DesignerDoc) {
    const { part } = this.limits();
    const missingAssets: string[] = [];
    let sourceBytes = Buffer.byteLength(JSON.stringify(doc));
    let stock = !!doc.attribution;
    for (const fileId of collectDocFileIds(doc)) {
      const file = await this._files.getFileById(orgId, fileId);
      if (!file) {
        missingAssets.push(fileId);
        continue;
      }
      sourceBytes += file.fileSize || 0;
      if ((file.fileSize || 0) > part) throw new PayloadTooLargeException('A source media file exceeds the store part limit');
      const metadata = metadataOf(file.metadata);
      const source = typeof metadata.source === 'string' ? metadata.source.toLowerCase() : '';
      stock ||= STOCK_SOURCES.has(source) || Object.keys(metadataOf(metadata.attribution)).length > 0;
    }
    return { sourceBytes, missingAssets, stock };
  }

  private async assertJobsReady(ensureJobsReady?: () => Promise<void>) {
    if (ensureJobsReady) return ensureJobsReady();
    if (!isInngestEnabled()) throw new ServiceUnavailableException('Selling requires Inngest');
  }

  async options(org: Organization, language?: string) {
    const headers = language ? { 'accept-language': language } : undefined;
    const [termsResponse, categoriesResponse] = await Promise.all([
      this._store.request(org.id, '/templates/terms', { headers }),
      this._store.request(org.id, '/templates/categories', { headers }),
    ]);
    if (!termsResponse.ok || !categoriesResponse.ok) throw new BadRequestException('Store listing options are unavailable');
    return { terms: await termsResponse.json(), categories: await categoriesResponse.json() };
  }

  async tags(org: Organization, query = '') {
    const response = await this._store.request(org.id, `/templates/tags?q=${encodeURIComponent(query.slice(0, 100))}`);
    if (!response.ok) throw new BadRequestException('Store tag suggestions are unavailable');
    return response.json();
  }

  async create(
    org: Organization,
    user: User,
    body: CreateTemplateStoreSubmissionDto,
    expectedMode: 'image' | 'video',
    ensureVideoAllowance?: (required?: number) => Promise<void>,
    ensureJobsReady?: () => Promise<void>
  ) {
    const pairing = await this._repository.findPairing(org.id);
    if (!pairing || pairing.needsRepair || pairing.storeOrigin !== this._store.storeOrigin() || !pairing.scopes.split(/\s+/).includes('templates:publish')) {
      throw new BadRequestException({ error: 'pairing_repair_required' });
    }
    const design = await this._designs.getDesign(org.id, body.designId);
    if (!design) throw new NotFoundException('Design not found');
    const doc = this._designerDocs.validate(design.doc);
    const lockKey = `template-store:create:${org.id}:${design.id}`;
    const owner = await acquireLockWithOwner(lockKey, 120);
    if (!owner) {
      for (let attempt = 0; attempt < 20; attempt++) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 250));
        const winner = await this._repository.activeSubmissionForDesign(org.id, design.id);
        if (winner) return this.present(winner, org);
      }
      throw new ConflictException('A template-store submission is already being created for this design');
    }
    try {
      return await this.createLocked(
        org,
        user,
        body,
        expectedMode,
        design,
        doc,
        pairing,
        ensureVideoAllowance,
        ensureJobsReady
      );
    } finally {
      await releaseLock(lockKey, owner);
    }
  }

  private async createLocked(
    org: Organization,
    user: User,
    body: CreateTemplateStoreSubmissionDto,
    expectedMode: 'image' | 'video',
    design: any,
    doc: DesignerDoc,
    pairing: any,
    ensureVideoAllowance?: (required?: number) => Promise<void>,
    ensureJobsReady?: () => Promise<void>
  ) {
    const active = await this._repository.activeSubmissionForDesign(org.id, design.id);
    if (active) return this.present(active, org);
    if (doc.mode !== expectedMode) throw new BadRequestException(`This design requires the ${doc.mode} submission route`);
    await this.assertJobsReady(ensureJobsReady);
    const termsResponse = await this._store.request(org.id, '/templates/terms');
    if (!termsResponse.ok) throw new BadRequestException('Store terms are unavailable');
    const terms = await termsResponse.json() as any;
    if (terms.sellerAgreement?.version !== body.sellerAgreementVersion) {
      throw new BadRequestException({ error: 'invalid_terms', error_description: 'Accept the current Seller Agreement before submitting' });
    }

    const { part, total } = this.limits();
    const { sourceBytes, missingAssets } = await this.inspectAssets(org.id, doc);
    if (missingAssets.length) {
      throw new BadRequestException({ error: 'asset_missing', error_description: 'A referenced media file is missing' });
    }
    if (sourceBytes > total) throw new PayloadTooLargeException('The design assets exceed the store submission limit');

    const outputs = doc.outputs || [];
    const projected = this.projectedRenderBytes(doc);
    if (doc.mode === 'video' && (sourceBytes + projected > total || outputs.some((output: any) => {
      const seconds = Math.max(1, Number(output.durationMs || 10000) / 1000);
      return Math.ceil(seconds * Number(output.bitrateKbps || 8000) * 1000 / 8 * 1.08) > part;
    }))) {
      throw new PayloadTooLargeException('The projected video exports exceed the store size limits');
    }
    if (doc.mode === 'video') {
      if (!ensureVideoAllowance) throw new BadRequestException('Video-export allowance must be rechecked');
      await ensureVideoAllowance(outputs.length);
    }

    const mediaOrigin = instanceOrigin();
    const historicalOrigins = await this._files.getHistoricalUploadOrigins(org.id);
    const mediaOrigins = [...new Set(
      [mediaOrigin, validOrigin(process.env.MAIN_URL), ...historicalOrigins]
        .map((origin) => validOrigin(origin))
        .filter((origin): origin is string => !!origin)
    )].sort();
    const metadata = {
      sellerAgreementVersion: body.sellerAgreementVersion,
      name: body.name,
      ...(mediaOrigin ? { mediaOrigin } : {}),
      ...(mediaOrigins.length ? { mediaOrigins } : {}),
      ...(body.description === undefined ? {} : { description: body.description }),
      categories: body.categories,
      ...(body.tags === undefined ? {} : { tags: body.tags }),
      offers: body.offers,
      submitter: { sub: user.id },
    };
    const renders: RenderArtifact[] = doc.mode === 'video'
      ? outputs.map((output: any) => ({ outputId: output.id, status: 'pending' }))
      : [];
    const reservedBytes = sourceBytes + projected;
    const submission = await this.withArtifactAllowanceLock(org.id, async () => {
      const activeArtifacts = await this._repository.activeArtifactSubmissions(org.id);
      if (this.activeArtifactBytes(activeArtifacts) + reservedBytes > total) {
        throw new PayloadTooLargeException('Another active submission is using this organization’s temporary artifact allowance');
      }
      return this._repository.createSubmission({
        organizationId: org.id,
        designId: design.id,
        submittedByUserId: user.id,
        sourceName: design.name,
        sourceDoc: doc as object,
        metadataJson: JSON.stringify(metadata),
        sellerAgreementVersion: body.sellerAgreementVersion,
        idempotencyKey: randomUUID(),
        mode: doc.mode,
        storeOrigin: pairing.storeOrigin,
        storeAccountId: pairing.storeAccountId,
        renders: renders as object[],
        reservedBytes,
        expiresAt: new Date(Date.now() + templateStoreSubmissionExpiryMs(doc.mode)),
      });
    });
    if (doc.mode === 'video') await this.reserveRenders(submission, ensureVideoAllowance);
    await this.dispatch(submission.id);
    const current = await this._repository.findSubmission(org.id, submission.id);
    return this.present(current || submission, org);
  }

  private async dispatch(id: string, stage = 'queued') {
    if (!isInngestEnabled()) return;
    const submission = await this._repository.findSubmissionById(id);
    if (!submission || submission.storeTemplateId || !ACTIVE_SUBMISSION_STATUSES.includes(submission.status)) return;
    await inngest.send({
      name: TEMPLATE_STORE_SUBMIT_EVENT,
      data: { submissionId: id },
      id: `template-store-submit-${id}-${stage}-${Math.floor(Date.now() / 60_000)}`,
    });
  }

  private queuedTimeoutMs() {
    const configured = Number(process.env.TEMPLATE_STORE_QUEUED_TIMEOUT_MS);
    return configured > 0 ? configured : TEMPLATE_STORE_QUEUED_TIMEOUT_MS;
  }

  private async failStalledSubmissions() {
    const stalled = await this._repository.stalledSubmissions(
      new Date(Date.now() - this.queuedTimeoutMs())
    );
    for (const submission of stalled) {
      if (submission.status === 'rendering' && submission.mode === 'video') {
        const progress = await this.stalledRenderProgress(submission);
        if (progress === 'pending' || progress === 'failed') continue;
      }
      const failed = await this._repository.transitionSubmission(
        submission.organizationId,
        submission.id,
        ['queued', 'rendering'],
        {
          status: 'failed',
          errorCode: TEMPLATE_STORE_HANDLER_UNAVAILABLE_CODE,
          errorMessage: submission.status === 'rendering'
            ? 'The video renders finished, but the submission was not processed in time. The connected Inngest app may be missing the template-store handler, or its queue may be busy; re-sync Inngest if needed, then resume this submission.'
            : TEMPLATE_STORE_HANDLER_UNAVAILABLE_MESSAGE,
          nextAttemptAt: null,
        }
      );
      if (!failed.count) continue;
      this._logger.warn(
        `Submission ${submission.id} made no progress after ${this.queuedTimeoutMs()}ms; marked handler_unavailable`
      );
      await this.notifyFailed(submission, 'handler_unavailable');
      await this.cleanup(submission.organizationId, submission.id, 'failed');
    }
  }

  /**
   * A video submission moves to `rendering` as soon as its renders are reserved, so it can
   * time out before the Inngest handler ever consumes it. Only fail it once no render is still
   * in flight; a running render is real progress, and cleanup would otherwise leave the row
   * marked `cleanup_pending` instead of actionable.
   */
  private async stalledRenderProgress(submission: any): Promise<'pending' | 'complete' | 'failed'> {
    const renders = submission.renders as RenderArtifact[];
    for (const render of renders) {
      if (render.status === 'completed' || render.status === 'deleted') continue;
      if (!render.jobId) return 'complete';
      const job = await this._video.getJob(submission.organizationId, render.jobId);
      if (!job) {
        await this.fail(submission, 'render_missing', 'A video render job is missing');
        return 'failed';
      }
      if (job.status === 'failed') {
        await this.fail(submission, 'render_failed', job.error || 'A video render failed');
        return 'failed';
      }
      if (job.status !== 'completed') return 'pending';
    }
    return 'complete';
  }

  async processPending() {
    for (const cleanup of await this._repository.cleanupPendingSubmissions()) {
      await this.cleanup(cleanup.organizationId, cleanup.id, cleanup.status);
    }
    for (const expired of await this._repository.expiredSubmissions()) {
      const parked = expired.status === 'needs_reconciliation' && expired.errorCode === 'store_validation_unknown';
      const status = parked ? 'failed' : 'needs_reconciliation';
      const errorCode = parked ? 'store_validation_expired' : 'submission_expired';
      const transitioned = await this._repository.transitionSubmission(
        expired.organizationId,
        expired.id,
        parked
          ? ['needs_reconciliation']
          : ['queued', 'rendering', 'packaging', 'ready', 'uploading', 'uncertain', 'awaiting_credits'],
        {
          status,
          errorCode,
          errorMessage: parked ? FAILURE_COPY.store_validation_expired : 'The submission expired before a safe outcome was established',
          nextAttemptAt: null,
        }
      );
      if (transitioned.count) {
        await this.notifyFailed(expired, errorCode, undefined, status);
        await this.cleanup(expired.organizationId, expired.id, status);
      }
    }
    await this.failStalledSubmissions();
    const pending = await this._repository.pendingSubmissions();
    for (const submission of pending) await this.dispatch(submission.id);
    return { dispatched: pending.length };
  }

  async processOne(id: string) {
    if (this._active.has(id)) return;
    this._active.add(id);
    const key = `template-store:submission-run:${id}`;
    const token = randomUUID();
    const claimed = await ioRedis.set(key, token, 'EX', 1900, 'NX');
    if (claimed !== 'OK') {
      this._active.delete(id);
      return;
    }
    try {
      await this.advanceOne(id);
    } finally {
      this._active.delete(id);
      if (await ioRedis.get(key) === token) await ioRedis.del(key);
    }
  }

  private async advanceOne(id: string) {
    const submission = await this.findById(id);
    if (!submission || submission.storeTemplateId) return;
    if (['queued', 'rendering', 'awaiting_credits'].includes(submission.status) && submission.mode === 'video') {
      await this.reconcileRenders(submission);
      return;
    }
    if (submission.status === 'queued' || submission.status === 'packaging') {
      await this.package(submission);
      return;
    }
    if (['ready', 'uncertain', 'uploading'].includes(submission.status)) {
      await this.upload(submission);
    }
  }

  private async findById(id: string) {
    return this._repository.findSubmissionById(id);
  }

  private async reserveRenders(submission: any, ensureAllowance?: () => Promise<void>) {
    const doc = submission.sourceDoc as DesignerDoc;
    let renders = submission.renders as RenderArtifact[];
    for (const [index, render] of renders.entries()) {
      if (render.jobId && render.status !== 'deleted') continue;
      let uncharged = false;
      try {
        if (render.status === 'deleted' && render.jobId) {
          const previousJob = await this._video.getJob(submission.organizationId, render.jobId);
          uncharged = previousJob?.status === 'completed';
        }
      } catch (error) {
        await this.fail(submission, 'render_enqueue_failed', (error as Error).message || 'A video render could not be queued');
        return false;
      }
      try {
        if (!uncharged) {
          if (!ensureAllowance) throw new Error('Video-export allowance must be rechecked');
          await ensureAllowance();
        }
      } catch {
        await this._repository.transitionSubmission(submission.organizationId, submission.id, RENDER_RESERVATION_STATUSES, {
          status: 'awaiting_credits',
          errorCode: 'video_export_allowance',
          errorMessage: 'Video-export allowance is unavailable. Resume after renewing the allowance.',
        });
        return false;
      }
      try {
        const output = doc.outputs.find((candidate: any) => candidate.id === render.outputId);
        if (!output) throw new Error('A video output is missing');
        const job = await this._video.enqueueRender(
          submission.organizationId,
          {
            composition: output,
            outputIndex: doc.outputs.indexOf(output),
            format: 'mp4',
            scale: 1,
            templateStoreSubmissionId: submission.id,
            uncharged,
          },
          submission.submittedByUserId,
        );
        const reserved = renders.map((item, itemIndex) => itemIndex === index ? { outputId: item.outputId, jobId: job.id, status: 'rendering' as const } : item);
        const written = await this._repository.transitionSubmission(
          submission.organizationId,
          submission.id,
          RENDER_RESERVATION_STATUSES,
          { status: 'rendering', renders: reserved }
        );
        if (!written.count) {
          await this.resolveLateReservation(submission, render.outputId, job.id);
          return false;
        }
        renders = reserved;
      } catch (error) {
        // The pre-flight allowance callback passed, but a concurrent admission
        // took the last slot before this job was reserved. Treat it like the
        // pre-flight shortfall (resumable), not a hard enqueue failure.
        if (error instanceof QuotaExceededException) {
          await this._repository.transitionSubmission(submission.organizationId, submission.id, RENDER_RESERVATION_STATUSES, {
            status: 'awaiting_credits',
            errorCode: 'video_export_allowance',
            errorMessage: 'Video-export allowance is unavailable. Resume after renewing the allowance.',
          });
          return false;
        }
        await this.fail(submission, 'render_enqueue_failed', (error as Error).message || 'A video render could not be queued');
        return false;
      }
    }
    return true;
  }

  private async resolveLateReservation(submission: any, outputId: string, jobId: string) {
    const latest = await this._repository.findSubmission(submission.organizationId, submission.id);
    if (!latest) return;
    const renders = (latest.renders as unknown as RenderArtifact[]).map((item) =>
      item.outputId === outputId && (!item.jobId || item.status === 'deleted') ? { outputId, jobId, status: 'rendering' as const } : item
    );
    await this._repository.updateSubmission(submission.organizationId, submission.id, { renders });
    if (!ACTIVE_SUBMISSION_STATUSES.includes(latest.status)) {
      await this.cleanup(submission.organizationId, submission.id, latest.status);
    }
  }

  private async reconcileRenders(submission: any) {
    let renders = submission.renders as RenderArtifact[];
    if (renders.some((render) => !render.jobId && render.status !== 'deleted')) {
      await this._repository.transitionSubmission(
        submission.organizationId,
        submission.id,
        [...RENDER_RESERVATION_STATUSES, 'awaiting_credits'],
        {
          status: 'awaiting_credits',
          errorCode: 'video_export_allowance',
          errorMessage: 'Resume from the selling flow to recheck video-export allowance before rendering missing outputs.',
        }
      );
      return;
    }
    const { part, total } = this.limits();
    let completedBytes = 0;
    for (const [index, render] of renders.entries()) {
      if (!render.jobId || render.status === 'pending' || render.status === 'rendering') {
        const job = await this._video.getJob(submission.organizationId, render.jobId);
        if (!job) return this.fail(submission, 'render_missing', 'A video render job is missing');
        if (job.status === 'failed') {
          return this.fail(submission, 'render_failed', job.error || 'A video render failed');
        }
        if (job.status !== 'completed') {
          await this._repository.transitionSubmission(
            submission.organizationId,
            submission.id,
            [...RENDER_RESERVATION_STATUSES, 'awaiting_credits'],
            { nextAttemptAt: new Date(Date.now() + 15_000) }
          );
          return;
        }
        const file = await this._files.getSubmissionFileByJob(submission.organizationId, render.jobId);
        if (!file) throw new BadRequestException('The completed submission render is missing');
        const metadata = metadataOf(file.metadata);
        const loaded = await this.readRender(submission.organizationId, {
          ...render,
          fileId: file.id,
          storageProviderId: typeof metadata.storageProviderId === 'string' ? metadata.storageProviderId : null,
          storagePath: file.path,
        });
        const next: RenderArtifact = {
          ...render,
          fileId: file.id,
          status: 'completed',
          sha256: hash(loaded.bytes),
          bytes: loaded.bytes.length,
          mime: 'video/mp4',
          storageProviderId: typeof metadata.storageProviderId === 'string' ? metadata.storageProviderId : null,
          storagePath: file.path,
        };
        if (next.bytes! > part || completedBytes + next.bytes! > total) {
          return this.fail(submission, 'submission_too_large', 'A finished video render exceeds the store size limits');
        }
        completedBytes += next.bytes!;
        const recorded = renders.map((item, itemIndex) => itemIndex === index ? next : item);
        const written = await this._repository.transitionSubmission(
          submission.organizationId,
          submission.id,
          [...RENDER_RESERVATION_STATUSES, 'awaiting_credits'],
          { renders: recorded }
        );
        if (!written.count) return;
        renders = recorded;
      } else if (render.status === 'completed') {
        completedBytes += render.bytes || 0;
      }
    }
    if (renders.every((render) => render.status === 'completed')) await this.package({ ...submission, renders });
  }

  private async package(submission: any) {
    const claim = await this._repository.claimSubmission(
      submission.organizationId,
      submission.id,
      ['queued', 'rendering', 'packaging'],
      'packaging'
    );
    if (!claim.count && submission.status !== 'packaging') return;
    try {
      const built = await this._exports.buildBundleForDoc(
        submission.organizationId,
        submission.id,
        submission.sourceName,
        submission.sourceDoc as DesignerDoc
      );
      const renders = submission.renders as RenderArtifact[];
      const renderBytes = renders.reduce((sum, render) => sum + (render.bytes || 0), 0);
      const { part, total } = this.limits();
      if (built.bytes.length > part || built.bytes.length + renderBytes > total) {
        return this.fail(submission, 'submission_too_large', 'The design package exceeds the store size limits');
      }
      const adapter = await this._storage.getLocalAdapterForOrg(submission.organizationId, true);
      const path = await adapter.writeBuffer(built.bytes, 'application/zip');
      const ready = await this._repository.transitionSubmission(
        submission.organizationId,
        submission.id,
        ['packaging'],
        { status: 'ready', archivePath: path, archiveSha256: hash(built.bytes), archiveBytes: built.bytes.length }
      );
      if (!ready.count) {
        await adapter.removeFile(path).catch(() => undefined);
        return;
      }
      if (isInngestEnabled()) await this.dispatch(submission.id, 'packaged');
    } catch (error) {
      await this.fail(submission, 'packaging_failed', (error as Error).message || 'Could not build the design package');
    }
  }

  private async renderStorageCandidates(
    orgId: string,
    file: { path: string; storageProviderId?: string | null },
    render: RenderArtifact
  ) {
    const candidates: Array<{ adapter: any; path: string; configId: string | null }> = [];
    const current = await this._storage.resolveAdapterForFile(file, orgId);
    candidates.push({ adapter: current.adapter, path: file.path, configId: current.configId });
    if (render.storageProviderId) {
      const recorded = await this._storage.getAdapter(render.storageProviderId, orgId);
      candidates.push({ adapter: recorded, path: render.storagePath || file.path, configId: render.storageProviderId });
    } else if (render.storagePath) {
      // Platform-stored renders record a null provider. A later move to BYO can
      // leave the recorded platform source behind, so consider it alongside the
      // current location.
      const recorded = await this._storage.getBaseAdapterForOrg(orgId);
      candidates.push({ adapter: recorded, path: render.storagePath, configId: null });
    }
    const seen = new Set<string>();
    return candidates.filter((candidate) => {
      const key = `${candidate.configId ?? `base:${candidate.adapter.type}`}:${candidate.path}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  private async readRender(orgId: string, render: RenderArtifact) {
    if (!render.fileId) throw new BadRequestException('A submission render has no File id');
    const file = await this._files.getFileById(orgId, render.fileId);
    if (!file || metadataOf(file.metadata).internal !== 'design-submission') {
      throw new NotFoundException('Submission render not found');
    }
    const candidates = await this.renderStorageCandidates(orgId, file, render);
    for (const candidate of candidates) {
      try {
        const bytes = await candidate.adapter.readFile(candidate.path);
        if (render.sha256 && hash(bytes) !== render.sha256) throw new BadRequestException('A submission render changed after it was frozen');
        return { ...candidate, bytes, file };
      } catch (error) {
        if (error instanceof BadRequestException) throw error;
        if (!(error instanceof NotFoundException) && !isStorageObjectAlreadyAbsent(error)) throw error;
      }
    }
    throw new NotFoundException('Submission render bytes are unavailable in current and recorded storage');
  }

  private async removeRender(orgId: string, render: RenderArtifact) {
    if (!render.fileId) throw new BadRequestException('A submission render has no File id');
    const file = await this._files.getFileById(orgId, render.fileId);
    if (!file) return;
    if (metadataOf(file.metadata).internal !== 'design-submission') throw new NotFoundException('Submission render not found');
    const candidates = await this.renderStorageCandidates(orgId, file, render);
    for (const candidate of candidates) {
      try {
        await candidate.adapter.removeFile(candidate.path);
      } catch (error) {
        if (!isStorageObjectAlreadyAbsent(error)) throw error;
      }
    }
  }

  private park(submission: any, data: Record<string, unknown>) {
    return this._repository.transitionSubmission(
      submission.organizationId,
      submission.id,
      ['ready', 'uncertain', 'uploading'],
      data
    );
  }

  private async reconcileUpload(submission: any, message: string) {
    const parked = await this.park(submission, {
      status: 'needs_reconciliation',
      errorCode: 'store_validation_unknown',
      errorMessage: message.slice(0, 1000),
      nextAttemptAt: null,
      expiresAt: new Date(Date.now() + templateStoreSubmissionExpiryMs(submission.mode)),
    });
    if (parked.count) {
      await this.notifyFailed(
        submission,
        'store_validation_unknown',
        message,
        'needs_reconciliation'
      );
    }
  }

  private async deferUpload(submission: any, code: string, message: string) {
    if (submission.attempts >= TEMPLATE_STORE_MAX_UPLOAD_ATTEMPTS) {
      const ended = await this.park(submission, {
        status: 'needs_reconciliation', errorCode: code, errorMessage: message, nextAttemptAt: null,
      });
      if (ended.count) {
        await this.notifyFailed(submission, code, message, 'needs_reconciliation');
        await this.cleanup(submission.organizationId, submission.id, 'needs_reconciliation');
      }
      return;
    }
    const delay = Math.min(3600, 30 * 2 ** Math.min(submission.attempts, 7));
    await this.park(submission, {
      status: 'uncertain',
      errorCode: code,
      errorMessage: message,
      nextAttemptAt: new Date(Date.now() + delay * 1000),
      expiresAt: submission.expiresAt,
    });
  }

  private async upload(submission: any) {
    if (submission.status === 'uploading' && Date.now() - submission.updatedAt.getTime() < 5 * 60_000) return;
    const pairing = await this._repository.findPairing(submission.organizationId);
    if (!pairing || pairing.needsRepair || pairing.storeOrigin !== this._store.storeOrigin()) {
      await this.park(submission, {
        status: 'ready', errorCode: 'pairing_repair_required', errorMessage: 'Reconnect the store and retry this submission', nextAttemptAt: null,
      });
      return;
    }
    if (!this.destinationMatches(submission, pairing)) {
      await this.park(submission, {
        status: 'ready', errorCode: 'destination_mismatch', errorMessage: TEMPLATE_STORE_DESTINATION_MISMATCH_MESSAGE, nextAttemptAt: null,
      });
      return;
    }
    if (submission.attempts >= TEMPLATE_STORE_MAX_UPLOAD_ATTEMPTS) {
      await this.deferUpload(submission, 'upload_outcome_unknown', 'The upload outcome remained unknown after the retry limit');
      return;
    }
    const claim = await this._repository.claimSubmission(
      submission.organizationId,
      submission.id,
      ['ready', 'uncertain', 'uploading'],
      'uploading',
      true
    );
    if (!claim.count) return;
    const current = { ...submission, attempts: submission.attempts + 1 };
    const controller = new AbortController();
    const configuredTimeout = Number(process.env.TEMPLATE_STORE_UPLOAD_TIMEOUT_MS);
    const timeoutMs = configuredTimeout > 0 ? configuredTimeout : 30 * 60_000;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const archiveAdapter = await this._storage.getLocalAdapterForOrg(submission.organizationId, true);
      const archive = await archiveAdapter.readFile(submission.archivePath);
      if (hash(archive) !== submission.archiveSha256) throw new BadRequestException('The design archive changed after it was frozen');
      const renders: Array<{ render: RenderArtifact; bytes: Buffer }> = [];
      for (const render of submission.renders as RenderArtifact[]) {
        renders.push({ render, bytes: (await this.readRender(submission.organizationId, render)).bytes });
      }
      const form = new FormData();
      form.append('metadata', submission.metadataJson);
      form.append('file', new Blob([archive], { type: 'application/zip' }), `${submission.sourceName}.pdesign`);
      for (const { render, bytes } of renders) {
        form.append('renders', new Blob([bytes], { type: 'video/mp4' }), `${render.outputId}.mp4`);
      }
      const response = await this._store.request(submission.organizationId, '/templates', {
        method: 'POST',
        headers: { 'idempotency-key': submission.idempotencyKey },
        body: form as any,
        timeoutMs: 0,
        signal: controller.signal,
      }, {
        storeOrigin: submission.storeOrigin,
        storeAccountId: submission.storeAccountId,
      });
      if (response.status === 202) {
        const body = await response.json() as any;
        const accepted = await this._repository.transitionSubmission(
          submission.organizationId,
          submission.id,
          ['uploading'],
          {
            storeTemplateId: body.id,
            status: body.status || 'submitted',
            errorCode: null,
            errorMessage: body.processingError || null,
            nextAttemptAt: null,
          }
        );
        if (accepted.count) {
          await this.notifyAccepted(submission, body.status || 'submitted');
          await this.cleanup(submission.organizationId, submission.id, body.status || 'submitted');
        }
        return;
      }
      if (response.status === 401 || response.status === 403) {
        await this.park(submission, {
          status: 'ready', errorCode: 'pairing_repair_required', errorMessage: 'Reconnect the store and retry this submission', nextAttemptAt: null,
        });
        return;
      }
      if (response.status === 408 || response.status === 429 || response.status >= 500) {
        await this.deferUpload(current, 'upload_outcome_unknown', 'The store did not confirm the upload outcome. Retry will send the exact same files and idempotency key.');
        return;
      }
      const refusal = await errorBody(response);
      if (refusal.code === `http_${response.status}`) {
        await this.deferUpload(current, 'upload_outcome_unknown', 'The store did not return a definitive submission decision.');
        return;
      }
      if (TERMINAL_STORE_REFUSAL_CODES.has(refusal.code)) {
        await this.fail(submission, refusal.code, refusal.message);
        return;
      }
      if (refusal.code === 'unsupported_field') {
        await this.reconcileUpload(current, refusal.message);
        return;
      }
      if (response.status === 400 && !unsupportedStoreFields(refusal.message)) {
        await this.fail(submission, 'store_validation_refused', refusal.message);
        return;
      }
      await this.reconcileUpload(current, refusal.message);
    } catch (error) {
      if (pairingRepairRequired(error)) {
        await this.park(submission, {
          status: 'ready', errorCode: 'pairing_repair_required', errorMessage: 'Reconnect the store and retry this submission', nextAttemptAt: null,
        });
        return;
      }
      if (destinationMismatch(error)) {
        await this.park(submission, {
          status: 'ready', errorCode: 'destination_mismatch', errorMessage: TEMPLATE_STORE_DESTINATION_MISMATCH_MESSAGE, nextAttemptAt: null,
        });
        return;
      }
      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        await this.fail(submission, 'artifact_invalid', (error as Error).message);
        return;
      }
      await this.deferUpload(current, 'upload_outcome_unknown', 'The upload outcome is unknown. Retry will send the exact same files and idempotency key.');
    } finally {
      clearTimeout(timeout);
    }
  }

  private async fail(submission: any, code: string, message: string) {
    const failed = await this._repository.transitionSubmission(
      submission.organizationId,
      submission.id,
      ['queued', 'rendering', 'packaging', 'ready', 'uploading', 'uncertain', 'awaiting_credits'],
      { status: 'failed', errorCode: code, errorMessage: message.slice(0, 1000), nextAttemptAt: null }
    );
    if (failed.count) {
      await this.notifyFailed(submission, code, message);
      await this.cleanup(submission.organizationId, submission.id, 'failed');
    }
  }

  /**
   * Rows stuck in cleanup_pending before cleanupErrorCode existed lost their
   * original code. Their errorMessage survives cleanup, so recover the one code
   * it can identify instead of settling the row with no error at all.
   */
  private preservedCleanupErrorCode(submission: any) {
    if (submission.cleanupErrorCode) return submission.cleanupErrorCode;
    return submission.errorMessage?.startsWith(TEMPLATE_STORE_HANDLER_UNAVAILABLE_PREFIX)
      ? TEMPLATE_STORE_HANDLER_UNAVAILABLE_CODE
      : null;
  }

  private async cleanup(orgId: string, id: string, status: string) {
    const submission = await this._repository.findSubmission(orgId, id);
    if (!submission) return;
    const originalErrorCode = submission.errorCode === 'cleanup_pending'
      ? this.preservedCleanupErrorCode(submission)
      : submission.errorCode;
    try {
      if (submission.archivePath) {
        const adapter = await this._storage.getLocalAdapterForOrg(orgId, true);
        try {
          await adapter.removeFile(submission.archivePath);
        } catch (error) {
          if (!isStorageObjectAlreadyAbsent(error)) throw error;
        }
      }
      const retained = submission.renders as unknown as RenderArtifact[];
      let cleanupPending = false;
      for (const render of retained) {
        if (render.status === 'deleted') continue;
        if (!render.fileId && render.jobId) {
          const file = await this._files.getSubmissionFileByJob(orgId, render.jobId);
          if (file) {
            const metadata = metadataOf(file.metadata);
            render.fileId = file.id;
            render.storagePath = file.path;
            render.storageProviderId = typeof metadata.storageProviderId === 'string' ? metadata.storageProviderId : null;
          } else {
            const job = await this._video.getJob(orgId, render.jobId);
            if (!job || job.status === 'failed') markRenderDeleted(render);
            else cleanupPending = true;
            continue;
          }
        }
        if (!render.fileId) continue;
        await this.removeRender(orgId, render);
        await this._files.hardDeleteFileRecord(orgId, render.fileId);
        markRenderDeleted(render);
      }
      const requiresCleanup = cleanupPending || retained.some((render) => render.fileId && render.status !== 'deleted');
      const preserveCancelledRisk = status === 'cancelled' && originalErrorCode === LEGACY_UNKNOWN_UPLOAD_CODE;
      await this._repository.updateSubmission(orgId, id, {
        status,
        archivePath: null,
        archiveSha256: null,
        archiveBytes: 0,
        renders: retained,
        errorCode: requiresCleanup
          ? 'cleanup_pending'
          : ['failed', 'needs_reconciliation'].includes(status) || preserveCancelledRisk
            ? originalErrorCode
            : null,
        cleanupErrorCode: requiresCleanup ? originalErrorCode : null,
      });
    } catch (error) {
      this._logger.warn(`Submission ${id} cleanup will be retried: ${(error as Error).message}`);
      await this._repository.updateSubmission(orgId, id, {
        status,
        errorCode: 'cleanup_pending',
        cleanupErrorCode: originalErrorCode,
      });
    }
  }

  async preflight(
    org: Organization,
    designId: string,
    job: TemplateStoreJobReadiness,
    getVideoExportAllowance: () => Promise<number | null>
  ) {
    const design = await this._designs.getDesign(org.id, designId);
    if (!design) throw new NotFoundException('Design not found');
    const doc = this._designerDocs.validate(design.doc);
    const documentFontFamilies = new Set(collectDocFontFamilies(doc));
    const required = doc.mode === 'video' ? doc.outputs.length : 0;
    const [assets, customFonts, available, localPrefixes] = await Promise.all([
      this.inspectAssets(org.id, doc),
      this._brands.getCustomFonts(org.id, doc.brandProfileId),
      doc.mode === 'video' ? getVideoExportAllowance() : Promise.resolve(0),
      this._storage.getOrgStoragePublicPrefixes(org.id),
    ]);
    const bundledFontFamilies = [...new Set(
      customFonts
        .map((font: any) => font?.family)
        .filter((family: unknown): family is string => typeof family === 'string' && documentFontFamilies.has(family))
    )].sort();
    return {
      ...job,
      docVersion: doc.version,
      mode: doc.mode,
      outputs: doc.outputs.map((output: any) => ({
        id: output.id,
        ...(output.name === undefined ? {} : { name: output.name }),
        ...(output.formatId === undefined ? {} : { formatId: output.formatId }),
        width: output.width,
        height: output.height,
        pageCount: doc.mode === 'image' ? 1 + (output.pages?.length || 0) : 1,
      })),
      rights: {
        stock: assets.stock,
        customFonts: bundledFontFamilies.length > 0,
        fontFamilies: bundledFontFamilies,
        externalHosts: externalHosts(doc, localPrefixes),
      },
      missingAssets: assets.missingAssets,
      videoExports: { required, available },
    };
  }

  private present(submission: any, org: Organization, destinationMismatch = false) {
    return {
      id: submission.id,
      designId: submission.designId,
      name: JSON.parse(submission.metadataJson).name,
      metadata: JSON.parse(submission.metadataJson),
      mode: submission.mode,
      status: submission.status,
      renders: (submission.renders as unknown as RenderArtifact[]).map((render) => ({
        outputId: render.outputId,
        status: render.status,
        bytes: render.bytes || 0,
      })),
      storeTemplateId: submission.storeTemplateId,
      listing: submission.listingJson || undefined,
      processingError: submission.errorMessage,
      errorCode: submission.errorCode,
      attempts: submission.attempts,
      createdAt: submission.createdAt,
      storeOrigin: submission.storeOrigin || this._store.storeOrigin(),
      organizationId: org.id,
      ...(destinationMismatch ? { destinationMismatch: true } : {}),
      ...(this.destinationUnbound(submission) ? { destinationUnbound: true } : {}),
      ...(this.destinationUnboundDuplicateRisk(submission) ? { destinationUnboundDuplicateRisk: true } : {}),
    };
  }

  async get(org: Organization, id: string, enrich = true) {
    let submission = await this._repository.findSubmission(org.id, id);
    if (!submission) throw new NotFoundException('Submission not found');
    if (enrich && submission.storeTemplateId) {
      const pairing = await this._repository.findPairing(org.id);
      if (!pairing || pairing.needsRepair || pairing.storeOrigin !== this._store.storeOrigin()) {
        return this.present(submission, org);
      }
      if (!this.destinationMatches(submission, pairing)) {
        return this.present(submission, org, true);
      }
      const expected = { storeOrigin: submission.storeOrigin, storeAccountId: submission.storeAccountId };
      try {
        const response = await this._store.request(org.id, `/templates/${submission.storeTemplateId}`, {}, expected);
        let changed = false;
        if (response.ok) {
          const state = await response.json() as any;
          if (state.status !== submission.status) {
            // Conditional write so concurrent reads (an open dialog polling plus
            // a second tab) deliver the outcome notice exactly once.
            const transitioned = await this._repository.transitionSubmission(org.id, id, [submission.status], {
              status: state.status,
              errorMessage: state.processingError || null,
              listingJson: null,
              listingEnrichedAt: null,
            });
            changed = transitioned.count > 0;
            submission = await this._repository.findSubmission(org.id, id) || submission;
            if (changed) await this.notifyStoreStatus(submission, state.status, state.processingError);
          } else {
            submission = await this._repository.updateSubmission(org.id, id, {
              errorMessage: state.processingError || null,
            });
          }
        }
        if (['rejected', 'suspended', 'delisted', 'deleted', 'live'].includes(submission.status) && (changed || !submission.listingEnrichedAt)) {
          let found: any = null;
          for (let page = 0; page < 2; page++) {
            const listResponse = await this._store.request(org.id, `/templates?page=${page}`, {}, expected);
            if (!listResponse.ok) break;
            const list = await listResponse.json() as any;
            found = (list.items || []).find((item: any) => item.id === submission.storeTemplateId) || null;
            if (found || !list.hasMore) break;
          }
          submission = await this._repository.updateSubmission(org.id, id, {
            listingJson: found,
            listingEnrichedAt: new Date(),
          });
        }
      } catch (error) {
        if (destinationMismatch(error)) return this.present(submission, org, true);
        throw error;
      }
    }
    return this.present(submission, org);
  }

  async latest(org: Organization, designId: string) {
    const submission = await this._repository.latestSubmission(org.id, designId);
    if (!submission) return null;
    return this.get(org, submission.id);
  }

  async retry(org: Organization, id: string, ensureVideoAllowance?: () => Promise<void>) {
    const submission = await this._repository.findSubmission(org.id, id);
    if (!submission) throw new NotFoundException('Submission not found');
    if (submission.status === 'uncertain') {
      await this.assertDestination(submission);
      const resumed = await this._repository.transitionSubmission(org.id, id, ['uncertain'], {
        status: 'ready', nextAttemptAt: null, errorCode: null, errorMessage: null,
      });
      if (!resumed.count) throw new BadRequestException('This submission can no longer be retried');
    } else if (
      submission.status === 'needs_reconciliation' &&
      submission.errorCode === 'store_validation_unknown'
    ) {
      await this.assertDestination(submission);
      const resumed = await this._repository.transitionSubmission(org.id, id, ['needs_reconciliation'], {
        status: 'ready',
        nextAttemptAt: null,
        errorCode: null,
        errorMessage: null,
        expiresAt: new Date(Date.now() + templateStoreSubmissionExpiryMs(submission.mode)),
      });
      if (!resumed.count) throw new BadRequestException('This submission can no longer be retried');
    } else if (submission.status === 'awaiting_credits') {
      await this.assertDestination(submission);
      const resumed = await this._repository.transitionSubmission(org.id, id, ['awaiting_credits'], {
        status: 'rendering', nextAttemptAt: null, errorCode: null, errorMessage: null,
      });
      if (!resumed.count) throw new BadRequestException('This submission can no longer be retried');
      const current = await this._repository.findSubmission(org.id, id);
      const reserved = await this.reserveRenders(current, ensureVideoAllowance);
      if (!reserved) {
        const latest = await this._repository.findSubmission(org.id, id);
        if (!latest || !ACTIVE_SUBMISSION_STATUSES.includes(latest.status)) {
          throw new BadRequestException('This submission can no longer be retried');
        }
      }
    } else if (submission.status === 'ready' && ['pairing_repair_required', 'destination_mismatch'].includes(submission.errorCode || '')) {
      await this.assertDestination(submission);
      const resumed = await this._repository.transitionSubmission(org.id, id, ['ready'], {
        nextAttemptAt: null, errorCode: null, errorMessage: null,
      });
      if (!resumed.count) throw new BadRequestException('This submission can no longer be retried');
    } else if (
      submission.status === 'failed' &&
      [TEMPLATE_STORE_HANDLER_UNAVAILABLE_CODE, 'destination_mismatch'].includes(submission.errorCode || '')
    ) {
      await this.assertDestination(submission);
      await this.withArtifactAllowanceLock(org.id, async () => {
        const activeArtifacts = await this._repository.activeArtifactSubmissions(org.id);
        if (this.activeArtifactBytes([...activeArtifacts, submission]) > this.limits().total) {
          throw new PayloadTooLargeException('Another active submission is using this organization’s temporary artifact allowance');
        }
        const resumed = await this._repository.transitionSubmission(org.id, id, ['failed'], {
          status: 'queued',
          errorCode: null,
          errorMessage: null,
          nextAttemptAt: null,
        });
        if (!resumed.count) throw new BadRequestException('This submission can no longer be retried');
        if (submission.mode === 'video') {
          const current = await this._repository.findSubmission(org.id, id);
          const reserved = await this.reserveRenders(current, ensureVideoAllowance);
          if (!reserved) {
            const latest = await this._repository.findSubmission(org.id, id);
            if (!latest || !ACTIVE_SUBMISSION_STATUSES.includes(latest.status)) {
              throw new BadRequestException('This submission can no longer be retried');
            }
          }
        }
      });
    } else {
      throw new BadRequestException('Create a new intent after a terminal refusal');
    }
    await this.dispatch(id, 'retry');
    return this.get(org, id, false);
  }

  async cancel(org: Organization, id: string) {
    const submission = await this._repository.findSubmission(org.id, id);
    if (!submission) throw new NotFoundException('Submission not found');
    if (submission.storeTemplateId) throw new BadRequestException('An accepted store submission cannot be cancelled locally');
    const unbound = this.destinationUnbound(submission);
    if (!unbound && ['uploading', 'uncertain'].includes(submission.status)) {
      throw new BadRequestException('This upload is already in flight or has an unknown outcome; refresh its status instead');
    }
    const cancellable = unbound
      ? ACTIVE_SUBMISSION_STATUSES
      : [
        'queued', 'rendering', 'packaging', 'ready', 'awaiting_credits',
        ...(submission.status === 'needs_reconciliation' && submission.errorCode === 'store_validation_unknown'
          ? ['needs_reconciliation']
          : []),
      ];
    const legacyOutcomeUnknown = unbound && ['uploading', 'uncertain'].includes(submission.status);
    const cancelled = await this._repository.transitionSubmission(
      org.id,
      id,
      cancellable,
      {
        status: 'cancelled',
        errorCode: legacyOutcomeUnknown ? LEGACY_UNKNOWN_UPLOAD_CODE : null,
        errorMessage: null,
        nextAttemptAt: null,
      }
    );
    if (!cancelled.count) throw new BadRequestException('This submission can no longer be cancelled');
    await this.cleanup(org.id, id, 'cancelled');
    return { cancelled: true };
  }
}
