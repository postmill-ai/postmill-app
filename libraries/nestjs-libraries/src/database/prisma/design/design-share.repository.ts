import { Injectable } from '@nestjs/common';
import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';

export interface DesignShareSettings {
  enabled: boolean;
  commentsEnabled: boolean;
  expiresAt: Date;
}

export interface DesignShareUpdateData {
  enabled?: boolean;
  commentsEnabled: boolean;
  expiresAt: Date;
}

export interface DesignShareWriteData extends DesignShareSettings {
  token: string;
}

const commentList = {
  orderBy: { createdAt: 'desc' as const },
  take: 100,
  select: {
    id: true,
    authorName: true,
    content: true,
    createdAt: true,
  },
};

@Injectable()
export class DesignShareRepository {
  constructor(
    private readonly _design: PrismaRepository<'design'>,
    private readonly _share: PrismaRepository<'designShare'>,
    private readonly _comment: PrismaRepository<'designShareComment'>,
  ) {}

  findDesign(orgId: string, designId: string) {
    return this._design.model.design.findFirst({
      where: { id: designId, organizationId: orgId, deletedAt: null },
      select: { id: true, organizationId: true, name: true, doc: true },
    });
  }

  findShareByDesign(orgId: string, designId: string) {
    return this._share.model.designShare.findFirst({
      where: { designId, organizationId: orgId },
      include: { comments: commentList },
    });
  }

  findShareById(orgId: string, shareId: string) {
    return this._share.model.designShare.findFirst({
      where: { id: shareId, organizationId: orgId },
      include: { comments: commentList },
    });
  }

  findActiveByToken(token: string, now: Date) {
    return this._share.model.designShare.findFirst({
      where: {
        token,
        enabled: true,
        expiresAt: { gt: now },
        design: { deletedAt: null },
      },
      include: {
        design: { select: { id: true, organizationId: true, name: true, doc: true } },
        comments: commentList,
      },
    });
  }

  /**
   * Insert the first share for a design. Returns `null` when another request
   * won the unique `designId` race, so callers can reuse the persisted winner
   * instead of replacing the token its response already returned.
   */
  async createShareIfAbsent(
    orgId: string,
    designId: string,
    data: DesignShareWriteData,
  ) {
    try {
      return await this._share.model.designShare.create({
        data: { organizationId: orgId, designId, ...data },
        include: { comments: commentList },
      });
    } catch (error) {
      if ((error as { code?: string })?.code === 'P2002') return null;
      throw error;
    }
  }

  async updateShare(
    orgId: string,
    designId: string,
    data: DesignShareUpdateData,
  ) {
    await this._share.model.designShare.updateMany({
      where: { designId, organizationId: orgId },
      data,
    });
    return this.findShareByDesign(orgId, designId);
  }

  /**
   * Rotate the token only while the link is disabled. The conditional write
   * lets concurrent re-enables converge on one token: one request rotates, the
   * others see no row to update and read back the winner's token.
   */
  async rotateTokenIfDisabled(
    orgId: string,
    designId: string,
    data: DesignShareWriteData & { resetApproval?: boolean },
  ) {
    const { resetApproval = false, ...shareData } = data;
    const { count } = await this._share.model.designShare.updateMany({
      where: { designId, organizationId: orgId, enabled: false },
      data: {
        ...shareData,
        ...(resetApproval ? { approvedAt: null, approvedBy: null } : {}),
      },
    });
    return count ? this.findShareByDesign(orgId, designId) : null;
  }

  async disableShare(orgId: string, designId: string) {
    await this._share.model.designShare.updateMany({
      where: { designId, organizationId: orgId },
      data: { enabled: false },
    });
    return this.findShareByDesign(orgId, designId);
  }

  createComment(data: {
    shareId: string;
    organizationId: string;
    authorName: string;
    content: string;
  }) {
    return this._comment.model.designShareComment.create({
      data,
      select: { id: true, authorName: true, content: true, createdAt: true },
    });
  }

  async approveFirst(orgId: string, shareId: string, approvedBy: string, approvedAt: Date) {
    await this._share.model.designShare.updateMany({
      where: { id: shareId, organizationId: orgId, approvedAt: null },
      data: { approvedBy, approvedAt },
    });
    return this.findShareById(orgId, shareId);
  }
}
