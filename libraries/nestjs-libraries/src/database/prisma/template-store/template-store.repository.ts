import { Injectable } from '@nestjs/common';
import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';

@Injectable()
export class TemplateStoreRepository {
  constructor(
    private _registration: PrismaRepository<'templateStoreRegistration'>,
    private _pairing: PrismaRepository<'templateStorePairing'>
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
}
