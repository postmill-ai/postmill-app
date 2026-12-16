import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';

export interface AuditLogCreateData {
  organizationId: string | null;
  userId?: string;
  action: string;
  entity: string;
  entityId?: string;
  entityName?: string;
  details?: string;
}

@Injectable()
export class AuditRepository {
  constructor(
    private _auditLog: PrismaRepository<'auditLog'>
  ) {}

  create(data: AuditLogCreateData & { organizationId: string }) {
    return this._auditLog.model.auditLog.create({ data });
  }

  /**
   * Write an audit row as part of a caller-owned transaction. Used by the
   * organization deletion tombstone: the organization row is already deleted in
   * `tx`, so `organizationId` is null and the deleted id is carried in
   * `entityId`/`details`.
   */
  createInTransaction(
    tx: Prisma.TransactionClient,
    data: AuditLogCreateData
  ) {
    return tx.auditLog.create({ data });
  }

  findByOrg(
    orgId: string,
    options?: {
      entity?: string;
      limit?: number;
      offset?: number;
    }
  ) {
    return this._auditLog.model.auditLog.findMany({
      where: {
        organizationId: orgId,
        ...(options?.entity && { entity: options.entity }),
      },
      orderBy: { createdAt: 'desc' },
      take: options?.limit || 50,
      skip: options?.offset || 0,
    });
  }

  countByOrg(orgId: string, entity?: string) {
    return this._auditLog.model.auditLog.count({
      where: {
        organizationId: orgId,
        ...(entity && { entity }),
      },
    });
  }

  // Changelog for a single resource (e.g. one campaign): entity + entityId scoped.
  findByEntity(
    orgId: string,
    entity: string,
    entityId: string,
    options?: { limit?: number; offset?: number }
  ) {
    return this._auditLog.model.auditLog.findMany({
      where: { organizationId: orgId, entity, entityId },
      orderBy: { createdAt: 'desc' },
      take: options?.limit || 50,
      skip: options?.offset || 0,
    });
  }
}
