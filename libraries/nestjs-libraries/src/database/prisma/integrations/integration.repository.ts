import {
  PrismaRepository,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { Injectable } from '@nestjs/common';
import dayjs from 'dayjs';
import { Integration, Prisma } from '@prisma/client';
import { makeId } from '@postmill-ai/nestjs-libraries/services/make.is';
import { IntegrationTimeDto } from '@postmill-ai/nestjs-libraries/dtos/integrations/integration.time.dto';
import { PlugDto } from '@postmill-ai/nestjs-libraries/dtos/plugs/plug.dto';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { decryptIntegrationTokens } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration-token.utils';
import { billingEnabled } from '@postmill-ai/helpers/billing/payments.env';
import { QuotaExceededException } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/quota.exception';
import { acquireQuotaLock } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/quota.lock';
import { effectiveChannelLimit } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/effective.limits';

@Injectable()
export class IntegrationRepository {
  constructor(
    private _integration: PrismaRepository<'integration'>,
    private _posts: PrismaRepository<'post'>,
    private _plugs: PrismaRepository<'plugs'>,
    private _mentions: PrismaRepository<'mentions'>,
    private _transaction: PrismaTransaction
  ) {}

  /**
   * The same population the CHANNEL entitlement gate counts: every live row
   * that is not waiting on re-authentication. Disabled rows still occupy a
   * stored channel until the user deletes them, so they count here too.
   */
  private _channelSlotsInUse(tx: Prisma.TransactionClient, org: string) {
    return tx.integration.count({
      where: {
        organizationId: org,
        deletedAt: null,
        refreshNeeded: false,
      },
    });
  }

  private async _effectiveChannelLimit(
    tx: Prisma.TransactionClient,
    org: string
  ) {
    const subscription = await tx.subscription.findFirst({
      where: {
        organizationId: org,
        deletedAt: null,
      },
      select: {
        subscriptionTier: true,
        totalChannels: true,
        extraStorageGb: true,
        extraVideoExports: true,
        extraChannels: true,
        extraTeamMembers: true,
        extraPosts: true,
        extraBrandKits: true,
        extraWebhooks: true,
        extraCompetitors: true,
        limitOverrides: true,
        gracePeriodEnd: true,
        cancelAt: true,
        deletedAt: true,
      },
    });
    return effectiveChannelLimit(subscription);
  }

  /**
   * Fail (and roll back the write) only when this transaction pushed the org
   * over its cap. A pre-existing over-cap state is left alone so a re-auth or
   * page save of a channel that was already counted never fails needlessly.
   */
  private async _assertNoChannelOvershoot(
    tx: Prisma.TransactionClient,
    org: string,
    occupiedBefore: number
  ) {
    const occupiedAfter = await this._channelSlotsInUse(tx, org);
    if (occupiedAfter <= occupiedBefore) {
      return;
    }
    const limit = await this._effectiveChannelLimit(tx, org);
    if (occupiedAfter > limit) {
      throw new QuotaExceededException('channel');
    }
  }

  getMentions(platform: string, q: string) {
    return this._mentions.model.mentions.findMany({
      where: {
        platform,
        OR: [
          {
            name: {
              contains: q,
              mode: 'insensitive',
            },
          },
          {
            username: {
              contains: q,
              mode: 'insensitive',
            },
          },
        ],
      },
      orderBy: {
        name: 'asc',
      },
      take: 100,
      select: {
        name: true,
        username: true,
        image: true,
      },
    });
  }

  insertMentions(
    platform: string,
    mentions: { name: string; username: string; image: string }[]
  ) {
    if (mentions.length === 0) {
      return [] as any[];
    }
    return this._mentions.model.mentions.createMany({
      data: mentions.map((mention) => ({
        platform,
        name: mention.name,
        username: mention.username,
        image: mention.image,
      })),
      skipDuplicates: true,
    });
  }

  /**
   * Cross-org lookup by the identity a Meta app knows the user by: the
   * app-scoped user id (persisted as rootInternalId at connect time for
   * Facebook/Instagram; equal to internalId for Instagram-standalone/Threads).
   * Used by Meta's deauthorize / data-deletion callbacks, which carry no org.
   */
  findByMetaUser(
    identifiers: string[],
    userId: string,
    options: {
      includeDeleted?: boolean;
      organizationId?: string;
      providerConfigId?: string;
    } = {},
  ) {
    return this._integration.model.integration.findMany({
      where: {
        providerIdentifier: { in: identifiers },
        ...(options.includeDeleted ? {} : { deletedAt: null }),
        ...(options.organizationId ? { organizationId: options.organizationId } : {}),
        ...(options.providerConfigId ? { providerConfigId: options.providerConfigId } : {}),
        OR: [{ rootInternalId: userId }, { internalId: userId }],
      },
    });
  }

  async checkPreviousConnections(org: string, id: string) {
    const findIt = await this._integration.model.integration.findMany({
      where: {
        rootInternalId: id,
      },
      select: {
        organizationId: true,
        id: true,
      },
    });

    if (findIt.some((f) => f.organizationId === org)) {
      return false;
    }

    return findIt.length > 0;
  }

  updateProviderSettings(org: string, id: string, settings: string) {
    return this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        additionalSettings: settings,
      },
    });
  }

  async setTimes(org: string, id: string, times: IntegrationTimeDto) {
    return this._integration.model.integration.update({
      select: {
        id: true,
      },
      where: {
        id,
        organizationId: org,
      },
      data: {
        postingTimes: JSON.stringify(times.time),
      },
    });
  }

  getPlugForOrg(orgId: string, plugId: string) {
    return this._plugs.model.plugs.findFirst({
      where: {
        id: plugId,
        organizationId: orgId,
      },
      include: {
        integration: true,
      },
    });
  }

  /**
   * System-wide plug lookup used only by the Inngest worker (processPlugs).
   * The caller already owns the plug's integration, so org scoping is enforced
   * upstream by the plug flow itself.
   */
  getPlugForSystem(plugId: string) {
    return this._plugs.model.plugs
      .findFirst({
        where: {
          id: plugId,
        },
        include: {
          integration: true,
        },
      })
      .then((plug) => {
        // The plug worker calls the provider directly with this row. Decrypt the
        // included integration, exactly like the posts repository does for
        // publish-time provider calls; otherwise the provider receives `v2:`
        // ciphertext as the channel token.
        if (plug?.integration) {
          decryptIntegrationTokens(plug.integration);
        }
        return plug;
      });
  }

  async getPlugs(orgId: string, integrationId: string) {
    return this._plugs.model.plugs.findMany({
      where: {
        integrationId,
        organizationId: orgId,
        activated: true,
      },
      include: {
        integration: {
          select: {
            id: true,
            providerIdentifier: true,
          },
        },
      },
    });
  }

  async updateIntegration(id: string, params: Partial<Integration>) {
    const organizationId = params.organizationId!;
    const data: Partial<Integration> = {
      ...params,
      // Token-bearing writes must match the create path (v2: via
      // fixedEncryption) — a plaintext token bricks every reader through
      // fixedDecryption (observed live: /integrations/list 500'd after a
      // page save wrote the raw provider token here).
      ...(params.token
        ? { token: AuthService.fixedEncryption(params.token) }
        : {}),
      ...(params.refreshToken
        ? { refreshToken: AuthService.fixedEncryption(params.refreshToken) }
        : {}),
      disabled: false,
      deletedAt: null,
    };

    // The duplicate lookup and every write are one unit of work: a failed
    // page replacement must not leave posts moved or the previous matching
    // channel renamed while the replacement stays uninstalled.
    return this._transaction.model.$transaction(async (tx) => {
      // A page-selection save can revive a soft-deleted row (and clears
      // `disabled`), which would add a live channel. Do it under the same
      // channel lock as a fresh connect so a page save cannot race the cap.
      const enforceCap = billingEnabled();
      if (enforceCap) {
        await acquireQuotaLock(tx, organizationId, 'channels');
      }
      const occupiedBefore = enforceCap
        ? await this._channelSlotsInUse(tx, organizationId)
        : 0;

      const existing = await tx.integration.findUnique({
        where: {
          organizationId_internalId: {
            organizationId,
            internalId: params.internalId,
          },
        },
      });

      // Re-selecting the page this channel already points at is a refresh (for
      // example after a failed token refresh), not a replacement. Touch no
      // posts and keep the channel live.
      if (existing && existing.id === id) {
        const updated = await tx.integration.update({
          where: { id, organizationId },
          data,
        });
        if (enforceCap) {
          await this._assertNoChannelOvershoot(tx, organizationId, occupiedBefore);
        }
        return updated;
      }

      if (existing) {
        // The page belongs to another channel row (a replacement). Retire that
        // row, but move its live posts to the surviving channel so they stay
        // visible and publishable. Never soft-delete posts already attached to
        // the replacement.
        //
        // Per-post rows carry their own integrationId. Move them with the posts
        // first: the comment sync upserts on (integrationId, platformCommentId),
        // so leaving them on the retired row would re-create every stored
        // comment on the live channel and duplicate threads in the inbox.
        const movedPosts = {
          integrationId: existing.id,
          organizationId,
          deletedAt: null,
        };
        await tx.socialComment.updateMany({
          where: { integrationId: existing.id, post: movedPosts },
          data: { integrationId: id },
        });
        await tx.postAnalyticsSnapshot.updateMany({
          where: { integrationId: existing.id, post: movedPosts },
          data: { integrationId: id },
        });

        await tx.post.updateMany({
          where: {
            integrationId: existing.id,
            organizationId,
            deletedAt: null,
          },
          data: {
            integrationId: id,
          },
        });

        await tx.integration.update({
          where: {
            id: existing.id,
            organizationId,
          },
          data: {
            internalId: `deleted_${params.internalId}_${makeId(10)}`,
            deletedAt: new Date(),
          },
        });

        // Same invariant as deleteChannel: a soft-deleted channel takes its
        // channel-scoped alert rules with it (the schema's Cascade only covers a
        // hard delete). Otherwise a reconnect-duplicate leaves a rule that keeps
        // firing against the retired channel's retained snapshots.
        await tx.analyticsAlertRule.deleteMany({
          where: {
            organizationId,
            integrationId: existing.id,
          },
        });
      }

      const updated = await tx.integration.update({
        where: {
          id,
          organizationId,
        },
        data,
      });
      if (enforceCap) {
        await this._assertNoChannelOvershoot(tx, organizationId, occupiedBefore);
      }
      return updated;
    });
  }

  disconnectChannel(org: string, id: string) {
    return this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        refreshNeeded: true,
      },
    });
  }

  async createOrUpdateIntegration(
    additionalSettings:
      | {
          title: string;
          description: string;
          type: 'checkbox' | 'text' | 'textarea';
          value: any;
          regex?: string;
        }[]
      | undefined,
    oneTimeToken: boolean,
    org: string,
    name: string,
    picture: string | undefined,
    type: 'article' | 'social',
    internalId: string,
    provider: string,
    token: string,
    refreshToken = '',
    expiresIn = 999999999,
    username?: string,
    isBetweenSteps = false,
    refresh?: string,
    timezone?: number,
    customInstanceDetails?: string,
    providerConfigId?: string,
    providerVersion?: string,
    rootInternalId?: string,
    // Set by refresh/re-auth callers (background token rotation, extension
    // cookie re-auth) to identify the existing row they are rotating. A
    // refresh-only call that misses its still-live row (concurrent delete or
    // rename, soft-delete, refreshNeeded) is a no-op and never falls back to
    // insert/revive; fresh connects and explicit OAuth reconnects omit it and
    // keep the locked admission/revival path.
    refreshIntegrationId?: string
  ) {
    const postTimes = timezone
      ? {
          postingTimes: JSON.stringify([
            { time: 560 - timezone },
            { time: 850 - timezone },
            { time: 1140 - timezone },
          ]),
        }
      : {};

    // Encrypt token and refreshToken at rest
    const encryptedToken = AuthService.fixedEncryption(token);
    const encryptedRefreshToken = refreshToken
      ? AuthService.fixedEncryption(refreshToken)
      : '';

    // Fields shared by the live-row fast path and the full upsert update.
    // The fast path deliberately omits `internalId`, `organizationId`,
    // `deletedAt` and `refreshNeeded`: it only writes credentials/settings for
    // an already-live, already-counted row and must never revive a deleted row
    // or repoint a renamed one.
    const updateData = {
      ...(provider === 'pinterest' && name.trim()
        ? { name: name.trim() }
        : {}),
      ...(additionalSettings
        ? { additionalSettings: JSON.stringify(additionalSettings) }
        : {}),
      // Backfill the platform-level id on reconnect for rows created before
      // the provider reported it (rootInternalId defaulted to internalId).
      ...(rootInternalId ? { rootInternalId } : {}),
      ...(customInstanceDetails ? { customInstanceDetails } : {}),
      ...(providerConfigId ? { providerConfigId } : {}),
      type: type as any,
      ...(!refresh
        ? {
            inBetweenSteps: isBetweenSteps,
          }
        : {}),
      ...(picture ? { picture } : {}),
      profile: username,
      providerIdentifier: provider,
      token: encryptedToken,
      refreshToken: encryptedRefreshToken,
      ...(expiresIn
        ? { tokenExpiration: new Date(Date.now() + expiresIn * 1000) }
        : {}),
      // Only an explicit version (a connect or an explicit upgrade) may
      // change the pin. Refresh/re-auth callers omit it, so the stored
      // version survives — see AGENTS.md: rows keep their version until an
      // explicit upgrade.
      ...(providerVersion ? { providerVersion } : {}),
      // A user-initiated reconnect re-authorizes the channel and may have
      // granted the scopes comment sync was waiting for. Token refreshes
      // (no username) must leave the comment pause in place.
      ...(username ? { commentsRefreshNeeded: false } : {}),
    };

    // Token rotation writes the provider's single-use refresh token and must
    // not be starved by Prisma's 2s/5s interactive-transaction defaults under
    // pool pressure: a P2028 here drops the rotated credentials and strands the
    // channel until the user reconnects. Match the post-save transaction's
    // explicit budgets.
    return this._transaction.model.$transaction(async (tx) => {
      // Connecting a channel is an admission decision, not just an upsert: the
      // `@CheckPolicies` guard counted channels before this request reached the
      // repository, so a concurrent connect for the last free slot could both
      // pass. Take the same per-org channel lock as `enableChannel`, then verify
      // that this write did not push the org past its effective cap.
      //
      // A token rotation or re-auth of an already-live, already-counted row
      // (deletedAt null, refreshNeeded false) never changes the counted channel
      // population, so try a conditional update first without taking the
      // channels lock: waiting on another connect's lock is what risks losing a
      // rotated single-use refresh token. The update is restricted to that live
      // counted row and never clears deletedAt or changes internalId /
      // refreshNeeded.
      //
      // Refresh-only callers also pass the target row id. If that conditional
      // update misses (the row was deleted/renamed concurrently, is
      // soft-deleted, or needs re-auth) they return no row and never fall back
      // to upsert: a token rotation must not revive a user-deleted channel or
      // recreate a renamed one. Fresh connects and explicit reconnects omit the
      // id and keep the locked admission path on a miss, re-reading the target
      // under the lock before the full upsert/insert.
      const enforceCap = billingEnabled();
      const refreshOnly = !!refreshIntegrationId;
      let upsert: Integration | null = null;
      let prior: { deletedAt: Date | null } | null = null;
      let occupiedBefore = 0;

      if (refreshOnly || enforceCap) {
        try {
          upsert = await tx.integration.update({
            where: {
              organizationId_internalId: {
                organizationId: org,
                internalId,
              },
              ...(refreshOnly ? { id: refreshIntegrationId } : {}),
              deletedAt: null,
              refreshNeeded: false,
            },
            data: updateData,
          });
        } catch (error) {
          if ((error as { code?: string })?.code !== 'P2025') {
            throw error;
          }
          if (refreshOnly) {
            return null;
          }
        }
      }

      if (!upsert) {
        if (enforceCap) {
          await acquireQuotaLock(tx, org, 'channels');
          occupiedBefore = await this._channelSlotsInUse(tx, org);
          // Re-read under the lock so the admission decision sees the row as it
          // exists now, not as the unlocked fast path last saw it.
          prior = await tx.integration.findUnique({
            where: {
              organizationId_internalId: {
                organizationId: org,
                internalId,
              },
            },
            select: { deletedAt: true },
          });
        }

        upsert = await tx.integration.upsert({
          where: {
            organizationId_internalId: {
              internalId,
              organizationId: org,
            },
          },
          create: {
            type: type as any,
            name,
            providerIdentifier: provider,
            token: encryptedToken,
            profile: username,
            ...(picture ? { picture } : {}),
            inBetweenSteps: isBetweenSteps,
            refreshToken: encryptedRefreshToken,
            ...(expiresIn
              ? { tokenExpiration: new Date(Date.now() + expiresIn * 1000) }
              : {}),
            internalId,
            ...postTimes,
            organizationId: org,
            refreshNeeded: false,
            commentsRefreshNeeded: false,
            rootInternalId: rootInternalId || internalId,
            ...(customInstanceDetails ? { customInstanceDetails } : {}),
            ...(providerConfigId ? { providerConfigId } : {}),
            // A brand-new row starts on the version the caller connected with
            // (default v1); an existing row keeps its pin until an explicit
            // upgrade, so a token/cookie refresh must not reset it.
            providerVersion: providerVersion ?? 'v1',
            additionalSettings: additionalSettings
              ? JSON.stringify(additionalSettings)
              : '[]',
          },
          update: {
            ...updateData,
            internalId,
            organizationId: org,
            deletedAt: null,
            refreshNeeded: false,
          },
        });

        // Check right after the target row's upsert: the shared one-time-token
        // propagation below can clear `refreshNeeded` on sibling rows during a
        // background refresh, which is not a connect creating a new channel.
        if (enforceCap && (!prior || prior.deletedAt)) {
          await this._assertNoChannelOvershoot(tx, org, occupiedBefore);
        }
      }

      if (oneTimeToken) {
        const rootId =
          (
            await tx.integration.findFirst({
              where: {
                organizationId: org,
                internalId: internalId,
              },
            })
          )?.rootInternalId || internalId;

        await tx.integration.updateMany({
          where: {
            id: {
              not: upsert.id,
            },
            organizationId: org,
            providerIdentifier: provider,
            rootInternalId: rootId,
          },
          data: {
            token: encryptedToken,
            refreshToken: encryptedRefreshToken,
            refreshNeeded: false,
            ...(expiresIn
              ? { tokenExpiration: new Date(Date.now() + expiresIn * 1000) }
              : {}),
          },
        });
      }

      return upsert;
    }, { timeout: 30000, maxWait: 10000 });
  }

  needsToBeRefreshed() {
    return this._integration.model.integration.findMany({
      where: {
        tokenExpiration: {
          lte: dayjs().add(1, 'day').toDate(),
        },
        inBetweenSteps: false,
        deletedAt: null,
        refreshNeeded: false,
      },
    }).then((integrations) => integrations.map(decryptIntegrationTokens));
  }

  async setBetweenRefreshSteps(orgId: string, id: string) {
    return this._integration.model.integration.update({
      where: {
        id,
        organizationId: orgId,
      },
      data: {
        inBetweenSteps: true,
      },
    });
  }
  refreshNeeded(org: string, id: string) {
    return this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        refreshNeeded: true,
      },
    });
  }

  commentsRefreshNeeded(org: string, id: string) {
    return this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        commentsRefreshNeeded: true,
      },
    });
  }

  updateNameAndUrl(org: string, id: string, name: string, url: string) {
    return this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        ...(name ? { name } : {}),
        ...(url ? { picture: url } : {}),
      },
    });
  }

  // Narrow write used after a best-effort picture import so a slow/failing
  // upload never needs to sit between a token rotation and its DB write.
  updateIntegrationPicture(org: string, id: string, picture: string) {
    return this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: { picture },
    });
  }

  // Lightweight existence probe used to tell a brand-new channel connect apart
  // from a re-auth/token-refresh (the createOrUpdateIntegration upsert can't).
  existsByInternalId(org: string, internalId: string) {
    return this._integration.model.integration.findUnique({
      where: {
        organizationId_internalId: {
          organizationId: org,
          internalId,
        },
      },
      select: { id: true },
    });
  }

  // The provider version pinned on an existing channel. A refresh or a plain
  // re-add of the same account must keep that pin (AGENTS.md: rows keep their
  // version until an explicit upgrade); only a new row takes the credential
  // source's version. A soft-deleted row is a new connect, so it returns
  // undefined and the credential source's version applies when it is revived.
  async getProviderVersion(org: string, internalId: string) {
    const row = await this._integration.model.integration.findUnique({
      where: {
        organizationId_internalId: {
          organizationId: org,
          internalId,
        },
      },
      select: { providerVersion: true, deletedAt: true },
    });
    return row && !row.deletedAt ? row.providerVersion : undefined;
  }

  async getIntegrationById(org: string, id: string) {
    const result = await this._integration.model.integration.findFirst({
      where: {
        organizationId: org,
        id,
      },
    });
    if (!result) return null;
    return decryptIntegrationTokens(result);
  }

  async getIntegrationsByIds(org: string, ids: string[]) {
    if (!ids.length) return [];
    const results = await this._integration.model.integration.findMany({
      where: {
        organizationId: org,
        id: { in: ids },
      },
    });
    return results.map(decryptIntegrationTokens);
  }

  getIntegrationsList(org: string) {
    return this._integration.model.integration.findMany({
      where: {
        organizationId: org,
        deletedAt: null,
      },
      orderBy: { id: 'asc' },
    }).then((integrations) => integrations.map(decryptIntegrationTokens));
  }

  // Lightweight existence probe for the public is-connected contract: a
  // channel only counts when it is not soft-deleted, not disabled, finished
  // connecting, and does not need reauthentication.
  async hasActiveIntegration(org: string): Promise<boolean> {
    const row = await this._integration.model.integration.findFirst({
      where: {
        organizationId: org,
        deletedAt: null,
        disabled: false,
        refreshNeeded: false,
        inBetweenSteps: false,
      },
      select: { id: true },
    });
    return !!row;
  }

  // Id-only list for ownership checks — unlike getIntegrationsList this does
  // not decrypt tokens just to build an id set.
  async getIntegrationIds(org: string): Promise<string[]> {
    const rows = await this._integration.model.integration.findMany({
      where: {
        organizationId: org,
        deletedAt: null,
      },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  getIntegrationsHealth(org: string) {
    return this._integration.model.integration.findMany({
      where: {
        organizationId: org,
        deletedAt: null,
      },
      select: {
        id: true,
        name: true,
        providerIdentifier: true,
        providerVersion: true,
        picture: true,
        refreshNeeded: true,
        disabled: true,
        tokenExpiration: true,
      },
    });
  }


  async disableChannel(org: string, id: string) {
    await this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        disabled: true,
      },
    });
  }

  /**
   * Enable one channel without ever exceeding the effective channel cap.
   *
   * The caller passes the merged plan limit (plan + add-ons + overrides). The
   * enabled-channel count is re-read inside a per-org advisory lock, so two
   * concurrent enables for the last free slot cannot both commit. Re-enabling
   * an already-enabled channel stays idempotent and does not need a slot.
   */
  async enableChannel(org: string, id: string, limit?: number) {
    return this._transaction.model.$transaction(async (tx) => {
      const enforceCap = billingEnabled() && typeof limit === 'number';
      if (enforceCap) {
        await acquireQuotaLock(tx, org, 'channels');
      }

      const current = await tx.integration.findFirst({
        where: { id, organizationId: org },
        select: { disabled: true },
      });

      if (enforceCap && typeof limit === 'number' && current?.disabled) {
        const enabledChannels = await tx.integration.count({
          where: {
            organizationId: org,
            deletedAt: null,
            disabled: false,
          },
        });
        if (enabledChannels >= limit) {
          throw new QuotaExceededException('channel');
        }
      }

      return tx.integration.update({
        where: {
          id,
          organizationId: org,
        },
        data: {
          disabled: false,
        },
      });
    });
  }

  getPostsForChannel(org: string, id: string) {
    return this._posts.model.post.groupBy({
      by: ['group'],
      where: {
        organizationId: org,
        integrationId: id,
        deletedAt: null,
      },
    });
  }

  deleteChannel(org: string, id: string) {
    // The channel is soft-deleted (posts/history retained), so the schema's
    // `onDelete: Cascade` on AnalyticsAlertRule.integrationId never fires.
    // Delete the channel-scoped rules in the same transaction: a dangling rule
    // would keep evaluating against the retained snapshots and keep firing for
    // a channel the user removed. Org-wide rules (integrationId null) and other
    // channels' rules are untouched.
    return this._transaction.model.$transaction(async (tx) => {
      await tx.analyticsAlertRule.deleteMany({
        where: {
          organizationId: org,
          integrationId: id,
        },
      });
      return tx.integration.update({
        where: {
          id,
          organizationId: org,
        },
        data: {
          deletedAt: new Date(),
        },
      });
    });
  }

  async checkForDeletedOnceAndUpdate(org: string, page: string) {
    return this._integration.model.integration.updateMany({
      where: {
        organizationId: org,
        internalId: page,
        deletedAt: {
          not: null,
        },
      },
      data: {
        internalId: makeId(10),
      },
    });
  }

  async disableIntegrations(org: string, totalChannels: number) {
    const getChannels = await this._integration.model.integration.findMany({
      where: {
        organizationId: org,
        disabled: false,
        deletedAt: null,
      },
      take: totalChannels,
      select: {
        id: true,
      },
    });

    const ids = getChannels.map((c) => c.id);
    if (ids.length) {
      await this._integration.model.integration.updateMany({
        where: { id: { in: ids }, organizationId: org },
        data: { disabled: true },
      });
    }
  }

  getPlugsByIntegrationId(org: string, id: string) {
    return this._plugs.model.plugs.findMany({
      where: {
        organizationId: org,
        integrationId: id,
      },
    });
  }


  createOrUpdatePlug(org: string, integrationId: string, body: PlugDto) {
    return this._plugs.model.plugs.upsert({
      where: {
        organizationId: org,
        plugFunction_integrationId: {
          integrationId,
          plugFunction: body.func,
        },
      },
      create: {
        integrationId,
        organizationId: org,
        plugFunction: body.func,
        data: JSON.stringify(body.fields),
        activated: true,
      },
      update: {
        data: JSON.stringify(body.fields),
      },
      select: {
        activated: true,
      },
    });
  }

  changePlugActivation(orgId: string, plugId: string, status: boolean) {
    return this._plugs.model.plugs.update({
      where: {
        organizationId: orgId,
        id: plugId,
      },
      data: {
        activated: !!status,
      },
    });
  }


  async getPostingTimes(orgId: string, integrationIds?: string[]) {
    return this._integration.model.integration.findMany({
      where: {
        ...(integrationIds ? { id: { in: integrationIds } } : {}),
        organizationId: orgId,
        disabled: false,
        deletedAt: null,
      },
      select: {
        id: true,
        postingTimes: true,
      },
    });
  }
}
