import { Injectable } from '@nestjs/common';
import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';

@Injectable()
export class TemplateStoreRepository {
  constructor(
    private _registration: PrismaRepository<'templateStoreRegistration'>,
    private _pairing: PrismaRepository<'templateStorePairing'>,
    private _submission: PrismaRepository<'templateStoreSubmission'>
  ) {}

  findRegistration(storeOrigin: string) {
    return this._registration.model.templateStoreRegistration.findUnique({
      where: { storeOrigin },
    });
  }

  createRegistration(data: {
    storeOrigin: string;
    issuer: string;
    apiBase: string;
    authorizationEndpoint: string;
    tokenEndpoint: string;
    revocationEndpoint: string;
    registrationEndpoint: string;
    clientId: string;
    clientSecretEnc: string;
    registrationTokenEnc: string;
    registrationClientUri: string;
    redirectUri: string;
    scopes: string;
    softwareVersion: string;
  }) {
    return this._registration.model.templateStoreRegistration.create({ data });
  }

  updateRegistration(
    id: string,
    data: {
      issuer: string;
      apiBase: string;
      authorizationEndpoint: string;
      tokenEndpoint: string;
      revocationEndpoint: string;
      registrationEndpoint: string;
      registrationClientUri: string;
      redirectUri: string;
      softwareVersion: string;
    }
  ) {
    return this._registration.model.templateStoreRegistration.update({
      where: { id },
      data,
    });
  }

  findPairing(orgId: string) {
    return this._pairing.model.templateStorePairing.findUnique({
      where: { organizationId: orgId },
    });
  }

  upsertPairing(data: {
    organizationId: string;
    storeOrigin: string;
    storeAccountId: string;
    storeAccountName: string;
    scopes: string;
    accessTokenEnc: string;
    refreshTokenEnc: string;
    accessTokenExpiresAt: Date;
  }) {
    return this._pairing.model.templateStorePairing.upsert({
      where: { organizationId: data.organizationId },
      create: data,
      update: {
        ...data,
        rotationVersion: { increment: 1 },
        needsRepair: false,
        repairReason: null,
      },
    });
  }

  rotateTokens(data: {
    orgId: string;
    expectedVersion: number;
    scopes: string;
    accessTokenEnc: string;
    refreshTokenEnc: string;
    accessTokenExpiresAt: Date;
  }) {
    const { orgId, expectedVersion, ...update } = data;
    return this._pairing.model.templateStorePairing.updateMany({
      where: {
        organizationId: orgId,
        rotationVersion: expectedVersion,
        needsRepair: false,
      },
      data: {
        ...update,
        rotationVersion: { increment: 1 },
      },
    });
  }

  markRepair(orgId: string, reason: string) {
    return this._pairing.model.templateStorePairing.updateMany({
      where: { organizationId: orgId },
      data: { needsRepair: true, repairReason: reason },
    });
  }

  deletePairing(orgId: string) {
    return this._pairing.model.templateStorePairing.deleteMany({
      where: { organizationId: orgId },
    });
  }

  createSubmission(data: {
    organizationId: string;
    designId: string;
    submittedByUserId: string;
    sourceName: string;
    sourceDoc: object;
    metadataJson: string;
    sellerAgreementVersion: string;
    idempotencyKey: string;
    mode: string;
    storeOrigin: string;
    storeAccountId: string;
    renders: object[];
    reservedBytes: number;
    expiresAt: Date;
  }) {
    return this._submission.model.templateStoreSubmission.create({
      data: { ...data, sourceDoc: data.sourceDoc as any, renders: data.renders as any },
    });
  }

  findSubmission(orgId: string, id: string) {
    return this._submission.model.templateStoreSubmission.findFirst({
      where: { id, organizationId: orgId },
    });
  }

  findSubmissionById(id: string) {
    return this._submission.model.templateStoreSubmission.findUnique({ where: { id } });
  }

  activeSubmissionForDesign(orgId: string, designId: string) {
    return this._submission.model.templateStoreSubmission.findFirst({
      where: {
        organizationId: orgId,
        designId,
        status: { in: ['queued', 'rendering', 'packaging', 'ready', 'uploading', 'uncertain', 'awaiting_credits'] },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  latestSubmission(orgId: string, designId: string) {
    return this._submission.model.templateStoreSubmission.findFirst({
      where: { organizationId: orgId, designId },
      orderBy: { createdAt: 'desc' },
    });
  }

  activeArtifactSubmissions(orgId: string) {
    return this._submission.model.templateStoreSubmission.findMany({
      where: {
        organizationId: orgId,
        storeTemplateId: null,
        OR: [
          { status: { notIn: ['failed', 'cancelled', 'needs_reconciliation'] } },
          { status: 'needs_reconciliation', archivePath: { not: null } },
        ],
      },
      select: { archiveBytes: true, renders: true, reservedBytes: true, sourceDoc: true, mode: true },
    });
  }

  pendingSubmissions(limit = 20) {
    return this._submission.model.templateStoreSubmission.findMany({
      where: {
        status: { in: ['queued', 'rendering', 'packaging', 'ready', 'uploading', 'uncertain', 'awaiting_credits'] },
        AND: [
          { OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }] },
          { OR: [{ status: { not: 'uploading' } }, { updatedAt: { lte: new Date(Date.now() - 5 * 60_000) } }] },
        ],
      },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
  }

  stalledSubmissions(olderThan: Date, limit = 50) {
    return this._submission.model.templateStoreSubmission.findMany({
      where: {
        status: { in: ['queued', 'rendering'] },
        updatedAt: { lte: olderThan },
      },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
  }

  expiredSubmissions(now = new Date()) {
    return this._submission.model.templateStoreSubmission.findMany({
      where: {
        OR: [
          {
            status: { in: ['queued', 'rendering', 'packaging', 'ready', 'uploading', 'uncertain', 'awaiting_credits'] },
            expiresAt: { not: null, lte: now },
          },
          {
            status: 'needs_reconciliation',
            errorCode: 'store_validation_unknown',
            expiresAt: { not: null, lte: now },
          },
        ],
      },
      take: 50,
    });
  }

  cleanupPendingSubmissions() {
    return this._submission.model.templateStoreSubmission.findMany({
      where: { errorCode: 'cleanup_pending' },
      orderBy: { updatedAt: 'asc' },
      take: 50,
    });
  }

  updateSubmission(orgId: string, id: string, data: Record<string, unknown>) {
    return this._submission.model.templateStoreSubmission.update({
      where: { id, organizationId: orgId },
      data: data as any,
    });
  }

  transitionSubmission(orgId: string, id: string, expected: string[], data: Record<string, unknown>) {
    return this._submission.model.templateStoreSubmission.updateMany({
      where: { id, organizationId: orgId, status: { in: expected } },
      data: data as any,
    });
  }

  claimSubmission(orgId: string, id: string, expected: string[], next: string, countAttempt = false) {
    return this._submission.model.templateStoreSubmission.updateMany({
      where: { id, organizationId: orgId, status: { in: expected } },
      data: { status: next, ...(countAttempt ? { attempts: { increment: 1 } } : {}), errorCode: null, errorMessage: null },
    });
  }
}
