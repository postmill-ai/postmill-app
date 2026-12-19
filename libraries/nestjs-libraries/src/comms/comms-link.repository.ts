import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';

@Injectable()
export class CommsLinkRepository {
  constructor(private _prisma: PrismaService) {}

  getById(orgId: string, id: string) {
    return this._prisma.commsUserLink.findFirst({
      where: { id, organizationId: orgId },
    });
  }

  listForOrg(orgId: string) {
    return this._prisma.commsUserLink.findMany({
      where: { organizationId: orgId },
      include: {
        user: { select: { id: true, email: true, profile: { select: { name: true } } } },
        config: { select: { identifier: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  getByExternalUser(configId: string, externalUserId: string) {
    return this._prisma.commsUserLink.findFirst({
      where: { configId, externalUserId, status: 'linked' },
    });
  }

  // Platform-route org resolution: the shared platform bot serves every org,
  // so the inbound chat identity is resolved to its linked config (and org).
  findOrgByExternalUser(provider: string, externalUserId: string) {
    return this._prisma.commsUserLink.findFirst({
      where: {
        externalUserId,
        status: 'linked',
        config: { identifier: provider, enabled: true },
      },
      include: { config: true },
    });
  }

  // Platform-route connect-code claim: a still-pending, unexpired code for
  // this provider resolves the config (and org) the claim will land on.
  findPendingByCode(provider: string, connectCode: string) {
    return this._prisma.commsUserLink.findFirst({
      where: {
        connectCode,
        status: 'pending',
        connectCodeExpiresAt: { gt: new Date() },
        config: { identifier: provider, enabled: true },
      },
      include: { config: true },
    });
  }

  getByConfigAndUser(configId: string, userId: string) {
    return this._prisma.commsUserLink.findFirst({
      where: { configId, userId },
    });
  }

  /**
   * Whether any deliverable comms link in the org has `category` enabled.
   * Used by digest generation to treat a comms-only opt-in as a real recipient
   * (and to ignore links that cannot actually receive a DM: pending/revoked
   * status, disabled config, unclaimed identity, inactive user, or a disabled
   * org membership).
   */
  async hasCategoryOptInForOrg(orgId: string, category: string): Promise<boolean> {
    const row = await this._prisma.commsUserLink.findFirst({
      where: {
        organizationId: orgId,
        status: 'linked',
        externalUserId: { not: null },
        config: { enabled: true },
        user: {
          activated: true,
          organizations: {
            some: {
              organizationId: orgId,
              disabled: false,
            },
          },
        },
        categories: { path: [category], equals: true },
      },
      select: { id: true },
    });

    return !!row;
  }

  // Linked rows for a set of users in an org, joined with their configs — the
  // notification fan-out query.
  getLinkedForUsers(orgId: string, userIds: string[]) {
    return this._prisma.commsUserLink.findMany({
      where: {
        organizationId: orgId,
        userId: { in: userIds },
        status: 'linked',
        config: { enabled: true },
      },
      include: { config: true },
    });
  }

  // Active member = an enabled membership on an activated account: the rule
  // the comms member picker (comms-settings.controller.ts) already shows.
  // Gates link creation and every inbound agent turn / confirmed action.
  isOrgMember(orgId: string, userId: string) {
    return this._prisma.userOrganization.findFirst({
      where: {
        organizationId: orgId,
        userId,
        disabled: false,
        user: { activated: true },
      },
    });
  }

  create(data: {
    organizationId: string;
    configId: string;
    userId: string;
    connectCode: string;
    connectCodeExpiresAt: Date;
    agentChatEnabled: boolean;
    categories: Prisma.InputJsonValue;
  }) {
    return this._prisma.commsUserLink.create({ data });
  }

  update(
    orgId: string,
    id: string,
    data: {
      agentChatEnabled?: boolean;
      categories?: Prisma.InputJsonValue;
      connectCode?: string | null;
      connectCodeExpiresAt?: Date | null;
      status?: string;
    },
  ) {
    return this._prisma.commsUserLink.updateMany({
      where: { id, organizationId: orgId },
      data,
    });
  }

  // Atomic claim: only a still-pending, unexpired row with this exact code
  // flips to linked. count 0 = invalid/expired/already claimed.
  claim(
    configId: string,
    connectCode: string,
    data: {
      externalUserId: string;
      externalDisplayName?: string;
      externalChannelId?: string;
    },
  ) {
    return this._prisma.commsUserLink.updateMany({
      where: {
        configId,
        connectCode,
        status: 'pending',
        connectCodeExpiresAt: { gt: new Date() },
      },
      data: {
        ...data,
        status: 'linked',
        linkedAt: new Date(),
        connectCode: null,
        connectCodeExpiresAt: null,
      },
    });
  }

  getByCode(configId: string, connectCode: string) {
    return this._prisma.commsUserLink.findFirst({
      where: { configId, connectCode },
    });
  }

  setExternalChannelId(id: string, externalChannelId: string) {
    return this._prisma.commsUserLink.updateMany({
      where: { id },
      data: { externalChannelId },
    });
  }

  delete(orgId: string, id: string) {
    return this._prisma.commsUserLink.deleteMany({
      where: { id, organizationId: orgId },
    });
  }
}
