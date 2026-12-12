import { Ability, AbilityBuilder, AbilityClass } from '@casl/ability';
import { Injectable } from '@nestjs/common';
import {
  pricing,
  SELF_HOST_PLAN,
} from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';
import { SubscriptionService } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { mergeEffectiveLimits } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/effective.limits';
import { isSubscriptionLive } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.liveness';
import { PostsService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service';
import { IntegrationService } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service';
import dayjs from 'dayjs';
import { WebhooksService } from '@postmill-ai/nestjs-libraries/database/prisma/webhooks/webhooks.service';
import { OrganizationService } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import { BrandsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/brands/brands.repository';
import { WatchlistRepository } from '@postmill-ai/nestjs-libraries/database/prisma/watchlist/watchlist.repository';
import { FileRepository } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.repository';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { StorageProviderType } from '@prisma/client';
import { AiSettingsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.repository';
import { AuthorizationActions, Sections } from './permission.exception.class';
import { billingEnabled } from '@postmill-ai/helpers/billing/payments.env';

export type AppAbility = Ability<[AuthorizationActions, Sections]>;

const BYTES_PER_GB = 1024 * 1024 * 1024;

function getBillingMonthStart(createdAt: Date): dayjs.Dayjs {
  const start = dayjs(createdAt);
  const now = dayjs();
  let current = start;
  while (current.isBefore(now, 'month') || current.isBefore(now, 'day')) {
    const next = current.add(1, 'month');
    if (next.isAfter(now)) {
      break;
    }
    current = next;
  }
  return current;
}

@Injectable()
export class PermissionsService {
  constructor(
    private _subscriptionService: SubscriptionService,
    private _postsService: PostsService,
    private _integrationService: IntegrationService,
    private _webhooksService: WebhooksService,
    private _organizationService: OrganizationService,
    private _brandsRepository: BrandsRepository,
    private _watchlistRepository: WatchlistRepository,
    private _fileRepository: FileRepository,
    private _storageService: StorageService,
    // layering: sanctioned leaf-read — the F4 video-export gate counts in-flight
    // AIMediaJob rows. AiSettingsRepository takes only PrismaRepository delegates
    // (no service back-edge), so there is no DI cycle; routing through a service
    // would add a hop with no behavior of its own.
    private _aiSettingsRepository: AiSettingsRepository
  ) {}

  async getPackageOptions(orgId: string) {
    const subscription =
      await this._subscriptionService.getSubscriptionByOrganizationId(orgId);

    // Entitlement liveness: a lapsed dunning grace window or a scheduled end
    // more than a day past (the expiry-cron slack) downgrades the org to
    // baseline. Recovery clears the grace marker first (PaymentsService.applyEvent),
    // so a stale timestamp from a since-recovered subscription can never wrongly
    // downgrade. Keep this in lockstep with public auth and channel enablement.
    const effectiveSubscription = isSubscriptionLive(subscription)
      ? subscription
      : null;

    const tier =
      effectiveSubscription?.subscriptionTier ||
      (!billingEnabled() ? SELF_HOST_PLAN : 'STARTER');

    const { channel, ...all } = pricing[tier] ?? pricing['STARTER'];
    return {
      subscription: effectiveSubscription,
      options: {
        ...all,
        channel: effectiveSubscription ? -10 : channel,
      },
    };
  }

  async getEffectiveLimits(orgId: string) {
    const { subscription, options } = await this.getPackageOptions(orgId);
    const mounted = await this._storageService.getMountedConfigs(orgId);
    const byoStorageActive = mounted.some(
      (c) => c.type !== StorageProviderType.LOCAL
    );

    return {
      subscription,
      options: mergeEffectiveLimits(options, subscription),
      byoStorageActive,
    };
  }

  private async calculateVideoExportAllowance(
    orgId: string,
    createdAt: Date,
    subscriptionCreatedAt: Date | undefined,
    limit: number
  ) {
    const checkFrom = getBillingMonthStart(subscriptionCreatedAt || createdAt);
    // F4 TOCTOU: the credit is recorded only after the async render
    // completes, so jobs still in flight must count toward the cap —
    // otherwise concurrent renders at the cap all read a stale count.
    const [used, inFlight] = await Promise.all([
      this._subscriptionService.getCreditsFrom(
        orgId,
        checkFrom,
        'video_export'
      ),
      this._aiSettingsRepository.countInFlightVideoExports(
        orgId,
        checkFrom.toDate()
      ),
    ]);
    return {
      used,
      inFlight,
      available: Math.max(0, limit - used - inFlight),
    };
  }

  async getVideoExportAllowance(orgId: string, createdAt: Date) {
    if (!billingEnabled()) {
      return { used: 0, inFlight: 0, available: null };
    }
    const { subscription, options } = await this.getEffectiveLimits(orgId);
    return this.calculateVideoExportAllowance(
      orgId,
      createdAt,
      subscription?.createdAt,
      options.video_exports
    );
  }

  async check(
    orgId: string,
    created_at: Date,
    permission: 'USER' | 'ADMIN' | 'SUPERADMIN',
    requestedPermission: Array<[AuthorizationActions, Sections]>,
    refreshChannelId?: string,
    videoRenderIdempotencyKey?: string
  ) {
    const { can, build } = new AbilityBuilder<
      Ability<[AuthorizationActions, Sections]>
    >(Ability as AbilityClass<AppAbility>);

    if (
      requestedPermission.length === 0 ||
      !billingEnabled()
    ) {
      for (const [action, section] of requestedPermission) {
        can(action, section);
      }
      return build({
        detectSubjectType: (item) =>
          // @ts-ignore
          item.constructor,
      });
    }

    const { subscription, options, byoStorageActive } =
      await this.getEffectiveLimits(orgId);

    const teamPromise = this._organizationService.getTeam(orgId);

    for (const [action, section] of requestedPermission) {
      // check for the amount of channels
      if (section === Sections.CHANNEL) {
        // Refreshing an existing channel doesn't add a new one, so skip the limit check
        // but only if the channel actually belongs to this org
        if (refreshChannelId) {
          const existingIntegration =
            await this._integrationService.getIntegrationById(
              orgId,
              refreshChannelId
            );
          if (existingIntegration) {
            can(action, section);
            continue;
          }
        }

        const totalChannels = (
          await this._integrationService.getIntegrationsList(orgId)
        ).filter((f) => !f.refreshNeeded).length;

        // options.channel is the effective merged limit (totalChannels +
        // extraChannels, overrides applied) — never the -10 sentinel here.
        if (options.channel > totalChannels) {
          can(action, section);
          continue;
        }
      }

      if (section === Sections.WEBHOOKS) {
        const totalWebhooks = await this._webhooksService.getTotal(orgId);
        if (totalWebhooks < options.webhooks) {
          can(AuthorizationActions.Create, section);
          continue;
        }
      }

      // check for posts per month
      if (section === Sections.POSTS_PER_MONTH) {
        // Only creating scheduled/published posts consumes the monthly
        // allowance. Reads, edits, and deletions must stay available at the
        // cap so an org can still inspect, manage, and clean up what it has
        // already scheduled (e.g. campaigns). Mirrors TEAM_MEMBERS/BRANDS.
        if (action !== AuthorizationActions.Create) {
          can(action, section);
          continue;
        }
        const createdAt =
          subscription?.createdAt || created_at;
        const totalMonthPast = Math.abs(
          dayjs(createdAt).diff(dayjs(), 'month')
        );
        const checkFrom = dayjs(createdAt).add(totalMonthPast, 'month');
        const count = await this._postsService.countPostsFromDay(
          orgId,
          checkFrom.toDate()
        );

        if (count < options.posts_per_month) {
          can(action, section);
          continue;
        }
      }

      if (section === Sections.TEAM_MEMBERS) {
        const team = await teamPromise;
        // Count only ENABLED seats — a disabled member (e.g. one pruned on downgrade) must
        // not consume the cap, or an entitled active invite would be wrongly blocked.
        const totalMembers =
          team?.users?.filter((u: { disabled?: boolean }) => !u.disabled).length ?? 0;
        if (totalMembers < options.team_members) {
          can(action, section);
          continue;
        }
      }

      // Media management is not a billed dimension — any authenticated org
      // member may manage their org's media. The guard still enforces auth +
      // org resolution; this branch just keeps MEDIA from being paywalled.
      if (section === Sections.MEDIA) {
        can(action, section);
        continue;
      }

      if (section === Sections.BRANDS) {
        if (action !== AuthorizationActions.Create) {
          can(action, section);
          continue;
        }
        const totalBrands = await this._brandsRepository.countBrands(orgId);
        if (totalBrands < options.brand_kits) {
          can(action, section);
          continue;
        }
      }

      if (section === Sections.CAMPAIGNS && options.campaigns) {
        can(action, section);
        continue;
      }

      if (section === Sections.API && options.api) {
        can(action, section);
        continue;
      }

      if (section === Sections.MCP && options.mcp) {
        can(action, section);
        continue;
      }

      if (section === Sections.BYO_STORAGE && options.byo_storage) {
        can(action, section);
        continue;
      }

      if (section === Sections.COMPETITORS) {
        const totalCompetitors =
          await this._watchlistRepository.countByOrg(orgId);
        if (totalCompetitors < options.competitors) {
          can(action, section);
          continue;
        }
      }

      if (section === Sections.VIDEO_EXPORTS) {
        if (action === AuthorizationActions.Create && videoRenderIdempotencyKey) {
          const existing = await this._aiSettingsRepository.getMediaJobByIdempotencyKey(
            orgId,
            videoRenderIdempotencyKey
          );
          if (
            existing?.provider === 'chromium-ffmpeg' &&
            existing.operation === 'video' &&
            existing.creditType === 'video_export'
          ) {
            can(action, section);
            continue;
          }
        }
        const { available } = await this.calculateVideoExportAllowance(
          orgId,
          created_at,
          subscription?.createdAt,
          options.video_exports
        );
        if (available > 0) {
          can(action, section);
          continue;
        }
      }

      if (section === Sections.STORAGE) {
        // F2: the BYO mount waives the hosted meter only when the plan entitles
        // the org to bring its own storage — otherwise fall through to bytes.
        if (byoStorageActive && options.byo_storage) {
          can(action, section);
          continue;
        }
        const usedBytes = await this._fileRepository.getStorageBytes(orgId);
        const capBytes = (options.storage_gb as number) * BYTES_PER_GB;
        if (usedBytes < capBytes) {
          can(action, section);
          continue;
        }
      }
    }

    return build({
      detectSubjectType: (item) =>
        // @ts-ignore
        item.constructor,
    });
  }
}
