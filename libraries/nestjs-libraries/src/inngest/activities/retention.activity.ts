import { Injectable, Logger } from '@nestjs/common';
import { RetentionRepository } from '@postmill-ai/nestjs-libraries/database/prisma/retention/retention.repository';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';

const MS_PER_DAY = 86_400_000;
const MAX_DATE_MS = 8_640_000_000_000_000;

/**
 * RetentionActivity (ENHANCEMENTS_2 I3 + I4c) — bounded, logged, non-fatal retention
 * for the tables that otherwise grow unbounded, plus the IP/agent retention bound.
 *
 * Mirrors `AnalyticsActivity.pruneAndRollupSnapshots`: each prune is wrapped so one
 * failure never aborts the others, every window is env-tunable with a documented
 * default, and counts are logged. Hard-purges run in capped batches so a backlog
 * can't lock the table or blow the step timeout (the next cron tick continues).
 *
 * Most Prisma access lives in `RetentionRepository`; this activity is a thin
 * orchestrator over it. The repository still touches `PrismaService` directly —
 * sanctioned cross-table maintenance exception (same as the seeders /
 * `DeletionService`). File hard-purge goes through `FileService` because it must
 * delete each row's storage object through the owning storage adapter first.
 */
@Injectable()
export class RetentionActivity {
  private readonly _logger = new Logger(RetentionActivity.name);

  constructor(
    private readonly _retentionRepository: RetentionRepository,
    private readonly _fileService: FileService
  ) {}

  async runRetention(): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    const now = Date.now();
    const before = (days: number) => new Date(now - days * MS_PER_DAY);

    await this._safe('errors', counts, async () =>
      this._retentionRepository.deleteErrorsOlderThan(
        before(this._days('ERRORS_RETENTION_DAYS', 90))
      )
    );

    await this._safe('notifications', counts, async () =>
      this._retentionRepository.deleteNotificationsOlderThan(
        before(this._days('NOTIFICATIONS_RETENTION_DAYS', 180))
      )
    );

    await this._safe('multipartUploads', counts, async () =>
      this._retentionRepository.deleteIncompleteMultipartUploadsOlderThan(
        before(this._days('MULTIPART_UPLOAD_RETENTION_DAYS', 7))
      )
    );

    await this._safe('mastraTraces', counts, async () =>
      this._retentionRepository.deleteMastraTracesOlderThan(
        before(this._days('MASTRA_TRACE_RETENTION_DAYS', 30))
      )
    );

    await this._safe('fileUsageEvents', counts, async () =>
      this._retentionRepository.deleteFileUsageEventsOlderThan(
        before(this._days('FILE_USAGE_EVENT_RETENTION_DAYS', 30))
      )
    );

    await this._safe('softDeletedPosts', counts, async () =>
      this._retentionRepository.purgeSoftDeletedPosts(
        before(this._days('SOFT_DELETE_RETENTION_DAYS', 30))
      )
    );

    await this._safe('softDeletedFiles', counts, async () =>
      this._fileService.purgeSoftDeletedFiles(
        before(this._days('SOFT_DELETE_RETENTION_DAYS', 30))
      )
    );

    await this._safe('softDeletedDesignVersions', counts, async () =>
      this._retentionRepository.purgeSoftDeletedDesignVersions(
        before(this._days('SOFT_DELETE_RETENTION_DAYS', 30))
      )
    );

    await this._safe('blankDesigns', counts, async () =>
      this._retentionRepository.purgeBlankDesigns(
        before(this._days('BLANK_DESIGN_RETENTION_DAYS', 1))
      )
    );

    await this._safe('aiDesignerSessions', counts, async () =>
      this._retentionRepository.purgeAiDesignerSessionsOlderThan(
        before(this._days('AI_DESIGNER_SESSION_RETENTION_DAYS', 90))
      )
    );

    await this._safe('userIpAgent', counts, async () =>
      this._retentionRepository.nullUserIpAgentOlderThan(
        before(this._days('IP_RETENTION_DAYS', 90))
      )
    );

    await this._safe('sessionIpAgent', counts, async () =>
      this._retentionRepository.nullSessionIpAgentOlderThan(
        before(this._days('IP_RETENTION_DAYS', 90))
      )
    );

    this._logger.log(`Retention sweep complete: ${JSON.stringify(counts)}`);
    return counts;
  }

  /**
   * Parse a retention window in days. Fractional days are valid (0.5 = 12h)
   * and must not be floored to zero: a zero-day cutoff is "now", which makes
   * rows deleted moments ago eligible for a hard purge. Values that cannot
   * produce a usable Date cutoff (including sub-millisecond windows) fall back
   * to the documented default instead.
   */
  private _days(envKey: string, fallback: number): number {
    const raw = process.env[envKey];
    if (raw === undefined || raw === '') return fallback;
    const parsed = Number(raw);
    const windowMs = parsed * MS_PER_DAY;
    if (
      !Number.isFinite(parsed) ||
      parsed <= 0 ||
      !Number.isFinite(windowMs) ||
      windowMs < 1 ||
      windowMs > MAX_DATE_MS
    ) {
      this._logger.warn(
        `RetentionActivity: invalid ${envKey}="${raw}", falling back to ${fallback}`
      );
      return fallback;
    }
    return parsed;
  }

  private async _safe(
    key: string,
    counts: Record<string, number>,
    fn: () => Promise<number>
  ): Promise<void> {
    try {
      counts[key] = await fn();
    } catch (err) {
      counts[key] = -1;
      this._logger.warn(
        `RetentionActivity: prune "${key}" failed (non-fatal): ${(err as Error)?.message}`
      );
    }
  }
}
