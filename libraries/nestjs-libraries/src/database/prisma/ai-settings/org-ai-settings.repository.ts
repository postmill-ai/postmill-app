import {
  PrismaRepository,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { lockProviderActivation } from '@postmill-ai/nestjs-libraries/database/prisma/provider-activation.lock';
import { Injectable } from '@nestjs/common';

@Injectable()
export class OrgAiSettingsRepository {
  constructor(
    private _aiOrgProviderConfig: PrismaRepository<'aIOrgProviderConfig'>,
    private _transaction: PrismaTransaction,
  ) {}

  getByOrg(orgId: string) {
    return this._aiOrgProviderConfig.model.aIOrgProviderConfig.findMany({
      where: { organizationId: orgId },
    });
  }

  getByIdentifier(orgId: string, identifier: string, version = 'v1') {
    return this._aiOrgProviderConfig.model.aIOrgProviderConfig.findUnique({
      where: { organizationId_identifier_version: { organizationId: orgId, identifier, version } },
    });
  }

  // 1.2: version-AGNOSTIC read. `getByIdentifier` is a findUnique that defaults
  // to version 'v1', so a config pinned to v2 returns null and _getPinnedVersion
  // wrongly falls through to latestActive. Enabled rows first (a disabled
  // rollback row must not shadow the enabled pin), then newest. Mirrors
  // OrgShortLinkSettingsRepository.getByIdentifier (findFirst, no version).
  findAnyByIdentifier(orgId: string, identifier: string) {
    return this._aiOrgProviderConfig.model.aIOrgProviderConfig.findFirst({
      where: { organizationId: orgId, identifier },
      orderBy: [{ enabled: 'desc' }, { createdAt: 'desc' }],
    });
  }

  // `isActive` is a stored "Primary" flag, not runtime enablement: disabling a
  // provider (PUT `{ enabled: false }`) leaves the flag in place so re-enabling
  // restores it. Runtime resolution must therefore require BOTH — otherwise a
  // switched-off provider keeps supplying decrypted credentials to primary,
  // default, and fallback execution.
  getActive(orgId: string) {
    return this._aiOrgProviderConfig.model.aIOrgProviderConfig.findFirst({
      where: { organizationId: orgId, isActive: true, enabled: true },
    });
  }

  // Stored "Primary" row, whether or not it is currently enabled. Only
  // `setActive` uses this: budget carry-over (D3) must read the previous primary
  // even after the org switched it Off, otherwise making another provider
  // Primary silently drops the org's provider spend cap.
  getStoredPrimary(orgId: string) {
    return this._aiOrgProviderConfig.model.aIOrgProviderConfig.findFirst({
      where: { organizationId: orgId, isActive: true },
    });
  }

  upsert(
    orgId: string,
    identifier: string,
    data: {
      enabled?: boolean;
      isActive?: boolean;
      credentials?: string;
      defaultModel?: string;
      reasoningModel?: string;
      extraConfig?: string;
      budgetMonthlyCap?: number | null;
      budgetDailyCap?: number | null;
      budgetAlertThresholdPct?: number | null;
    },
    version = 'v1',
  ) {
    return this._aiOrgProviderConfig.model.aIOrgProviderConfig.upsert({
      where: { organizationId_identifier_version: { organizationId: orgId, identifier, version } },
      create: { organizationId: orgId, identifier, version, ...data },
      update: data,
    });
  }

  delete(orgId: string, identifier: string, version = 'v1') {
    return this._aiOrgProviderConfig.model.aIOrgProviderConfig.delete({
      where: { organizationId_identifier_version: { organizationId: orgId, identifier, version } },
    });
  }

  async setActive(orgId: string, identifier: string, version = 'v1') {
    return this._transaction.model.$transaction(async (tx) => {
      // Lock the org first so concurrent activations cannot both clear the old
      // active row and then commit different targets. The lock plus the
      // transaction also means a failed target update rolls the clear back,
      // preserving the previously active provider.
      await lockProviderActivation(tx, orgId);
      await tx.aIOrgProviderConfig.updateMany({
        where: { organizationId: orgId, isActive: true },
        data: { isActive: false },
      });
      return tx.aIOrgProviderConfig.update({
        where: { organizationId_identifier_version: { organizationId: orgId, identifier, version } },
        data: { isActive: true, enabled: true },
      });
    });
  }
}
