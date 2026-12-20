import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { createReadStream } from 'fs';
import { unzipSync } from 'fflate';
import { HttpException } from '@nestjs/common';
import { PrismaRepository, PrismaService, PrismaTransaction } from '../prisma.service';
import { FileRepository } from '../file/file.repository';
import { StorageService } from '../storage/storage.service';
import { createTestDatabase, getTestPrisma } from '../../../testing/test-db';
import { EncryptionService } from '../../../encryption/encryption.service';
import { OrgPortabilityRepository } from './org-portability.repository';
import { OrgPortabilityService } from './org-portability.service';
import { OrgImportRepository } from './org-import.repository';
import { OrgImportService } from './org-import.service';
import { readOrgArchiveManifest } from './org-import-archive';
import { createOrgArchiveKey, wrapOrgArchiveKey } from './org-portability.crypto';
import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: { send: vi.fn(async () => undefined) },
  isInngestEnabled: () => true,
}));
vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {
    set: vi.fn(async () => 'OK'),
    eval: vi.fn(async () => 1),
  },
}));

const passphrase = 'cross deployment passphrase';
const localAdapter = (root: string, missingPath?: string | string[]) => ({
  readFileStream: async (filePath: string) => {
    const missing = Array.isArray(missingPath) ? missingPath : [missingPath];
    if (missing.includes(filePath)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return createReadStream(filePath);
  },
  writeFileStream: async (sourcePath: string) => {
    const destination = path.join(root, `${randomUUID()}.asset`);
    writeFileSync(destination, readFileSync(sourcePath), { mode: 0o600 });
    return destination;
  },
  removeFile: async (filePath: string) => rmSync(filePath, { force: true }),
});

const seedIdentity = async (prisma: any, prefix: string) => {
  const ownerRole = await prisma.appRole.create({
    data: { key: 'owner', name: 'Owner', isSystem: true },
  });
  const adminRole = await prisma.appRole.create({
    data: { key: 'admin', name: 'Admin', isSystem: true },
  });
  const memberRole = await prisma.appRole.create({
    data: { key: 'member', name: 'Member', isSystem: true },
  });
  const permission = await prisma.permission.create({
    data: { resource: 'posts', action: 'manage' },
  });
  return { ownerRole, adminRole, memberRole, permission, prefix };
};

const createUser = (prisma: any, email: string, name: string) => prisma.user.create({
  data: {
    email,
    providerName: 'LOCAL',
    activated: true,
    profile: { create: { name, timezone: 'UTC', preferredLanguage: 'en' } },
    notificationPreference: { create: {} },
  },
});

describe('organization portability across two deployments', () => {
  it('exports and imports with new IDs, storage paths, role IDs and encryption keys', async () => {
    const sourceDb = await createTestDatabase('_org_source');
    const destinationDb = await createTestDatabase('_org_destination');
    const source = getTestPrisma(sourceDb.url);
    const destination = getTestPrisma(destinationDb.url);
    const root = mkdtempSync(path.join(tmpdir(), 'org-portability-int-'));
    const sourceStorage = path.join(root, 'source');
    const destinationStorage = path.join(root, 'destination');
    const spool = path.join(root, 'spool');
    for (const directory of [sourceStorage, destinationStorage, spool]) mkdirSync(directory, { recursive: true, mode: 0o700 });
    const previous = { ...process.env };
    process.env.ORG_PORTABILITY_SPOOL_DIR = spool;
    process.env.ENCRYPTION_KEY = 'source-encryption-key-with-at-least-32-bytes';
    process.env.JWT_SECRET = 'source-jwt-secret';
    const encryption = new EncryptionService();
    const audit = { record: vi.fn(async () => undefined) };
    const organizations = { inviteTeamMember: vi.fn(async () => ({ url: 'https://example.test/invite' })) };
    const notifications = { notify: vi.fn(async () => undefined) };
    const designerDoc = { stripIds: (doc: any) => doc, assignIdsAndNormalize: (doc: any) => doc };
    let sourceAsset = '';
    try {
      const sourceIdentity = await seedIdentity(source, 'source');
      await seedIdentity(destination, 'destination');
      const sourceOwner = await createUser(source, 'owner@example.test', 'Source Owner');
      const sourceMember = await createUser(source, 'member@example.test', 'Source Member');
      const formerMember = await createUser(source, 'former@example.test', 'Former Member');
      const destinationOwner = await createUser(destination, 'destination@example.test', 'Destination Owner');
      const sourceOrg = await source.organization.create({
        data: {
          name: 'Source Organization',
          setupCompletedAt: new Date(),
          storageProviders: { create: { type: 'LOCAL', name: 'Local Storage' } },
        },
      });
      const destinationOrg = await destination.organization.create({
        data: {
          name: 'Empty Destination',
          setupCompletedAt: null,
          storageProviders: { create: { type: 'LOCAL', name: 'Local Storage' } },
        },
      });
      const customRole = await source.appRole.create({
        data: {
          organizationId: sourceOrg.id,
          key: 'designer',
          name: 'Designer',
          isSystem: false,
          permissions: { create: { permissionId: sourceIdentity.permission.id } },
        },
      });
      await source.userOrganization.createMany({
        data: [
          { userId: sourceOwner.id, organizationId: sourceOrg.id, roleId: sourceIdentity.ownerRole.id },
          { userId: sourceMember.id, organizationId: sourceOrg.id, roleId: customRole.id },
          { userId: formerMember.id, organizationId: sourceOrg.id, roleId: sourceIdentity.memberRole.id, disabled: true },
        ],
      });
      await destination.userOrganization.create({
        data: { userId: destinationOwner.id, organizationId: destinationOrg.id, roleId: (await destination.appRole.findFirst({ where: { key: 'owner' } })).id },
      });

      const provider = await source.orgProviderConfiguration.create({
        data: {
          organizationId: sourceOrg.id,
          identifier: 'instagram',
          name: 'Source Instagram',
          enabled: true,
          clientId: encryption.encrypt('client-id'),
          clientSecret: encryption.encrypt('client-secret'),
          additionalConfig: encryption.encrypt('{"signingSecret":"secret"}'),
        },
      });
      const integration = await source.integration.create({
        data: {
          organizationId: sourceOrg.id,
          providerConfigId: provider.id,
          internalId: 'instagram-internal',
          name: 'Instagram',
          providerIdentifier: 'instagram',
          type: 'channel',
          token: encryption.encrypt('access-token'),
          refreshToken: encryption.encrypt('refresh-token'),
          customInstanceDetails: encryption.encrypt('{"instance":"private"}'),
          disabled: false,
        },
      });
      await source.webhooks.create({
        data: {
          organizationId: sourceOrg.id,
          name: 'Publishing webhook',
          url: 'https://hooks.example.test/postmill',
          integrations: { connect: { id: integration.id } },
        },
      });
      await source.templateStorePairing.create({
        data: {
          organizationId: sourceOrg.id,
          storeOrigin: 'https://templates.example.test',
          storeAccountId: 'store-account-1',
          storeAccountName: 'Source Store Account',
          scopes: 'profile:read templates:publish',
          accessTokenEnc: encryption.encrypt('source-store-access-token'),
          refreshTokenEnc: encryption.encrypt('source-store-refresh-token'),
          accessTokenExpiresAt: new Date('2027-01-01T00:00:00.000Z'),
        },
      });
      const folder = await source.fileFolder.create({
        data: { organizationId: sourceOrg.id, name: 'Assets' },
      });
      sourceAsset = path.join(sourceStorage, 'present.png');
      const sourcePoster = path.join(sourceStorage, 'source-poster.jpg');
      const retainedSourceTiff = path.join(sourceStorage, 'retained-original.tif');
      const missingAsset = path.join(sourceStorage, 'missing.png');
      writeFileSync(sourceAsset, 'portable image bytes', { mode: 0o600 });
      const presentFile = await source.file.create({
        data: {
          organizationId: sourceOrg.id,
          folderId: folder.id,
          name: 'present.png',
          path: sourceAsset,
          fileSize: 20,
          type: 'video',
          thumbnail: 'https://source.example.test/thumbnail.jpg',
          thumbnailTimestamp: 1,
          metadata: {
            mime: 'video/mp4',
            generatedPosterUrl: sourcePoster,
            originalTiffPath: retainedSourceTiff,
          },
        },
      });
      const missingFile = await source.file.create({
        data: {
          organizationId: sourceOrg.id,
          folderId: folder.id,
          name: 'missing.png',
          path: missingAsset,
          fileSize: 10,
          metadata: { mime: 'image/png' },
        },
      });
      const trashedFile = await source.file.create({
        data: {
          organizationId: sourceOrg.id,
          folderId: folder.id,
          name: 'trashed.png',
          path: path.join(sourceStorage, 'trashed.png'),
          fileSize: 10,
          metadata: { mime: 'image/png' },
          deletedAt: new Date(),
        },
      });
      const submissionFile = await source.file.create({
        data: {
          organizationId: sourceOrg.id,
          folderId: folder.id,
          name: 'submission-render.mp4',
          path: path.join(sourceStorage, 'submission-render.mp4'),
          fileSize: 10,
          metadata: { mime: 'video/mp4', internal: 'design-submission' },
        },
      });
      await source.fileUsageEvent.createMany({
        data: [
          { organizationId: sourceOrg.id, fileId: presentFile.id, action: 'insert', actionId: 'usage-present' },
          { organizationId: sourceOrg.id, fileId: missingFile.id, action: 'insert', actionId: 'usage-missing' },
          { organizationId: sourceOrg.id, fileId: trashedFile.id, action: 'insert', actionId: 'usage-trashed' },
          { organizationId: sourceOrg.id, fileId: submissionFile.id, action: 'insert', actionId: 'usage-submission' },
        ],
      });
      const sourceFont = path.join(sourceStorage, 'brand-font.ttf');
      const sourceFontUrl = 'https://cdn.example.test/brand-font.ttf?signature=secret';
      const missingFont = path.join(sourceStorage, 'missing-font.ttf');
      writeFileSync(sourceFont, 'portable font bytes', { mode: 0o600 });
      await source.aIBrandProfile.create({
        data: {
          organizationId: sourceOrg.id,
          name: 'Portable Brand',
          customFonts: [
            { fileId: 'font-1', family: 'Portable Font', path: sourceFontUrl, weights: [400, 700], italic: true, serverRender: true },
            { fileId: 'font-2', family: 'Missing Font', path: missingFont, weights: [400], serverRender: true },
            { fileId: 'metadata-only', family: 'Metadata Only' },
            { fileId: 'unsupported', family: 'Unsupported', path: '/fonts/legacy.svg' },
          ],
        },
      });
      const sourceDesign = await source.design.create({
        data: {
          organizationId: sourceOrg.id,
          createdById: formerMember.id,
          previewFileId: trashedFile.id,
          name: 'Portable design',
          doc: {
            outputs: [{
              id: 'output-1',
              children: [
                { id: 'present', fileId: presentFile.id, src: sourceAsset },
                { id: 'missing', fileId: missingFile.id, src: missingAsset },
              ],
            }],
          },
        },
      });
      const sourceCampaign = await source.campaign.create({
        data: { organizationId: sourceOrg.id, name: 'Portable campaign', createdById: sourceOwner.id },
      });
      const sourceNote = await source.campaignNote.create({
        data: {
          campaignId: sourceCampaign.id,
          organizationId: sourceOrg.id,
          createdById: sourceOwner.id,
          content: '<p>Portable note</p>',
        },
      });
      await source.campaignNoteReaction.createMany({
        data: [
          { noteId: sourceNote.id, userId: sourceOwner.id, emoji: '🎉' },
          { noteId: sourceNote.id, userId: sourceMember.id, emoji: '🎉' },
          { noteId: sourceNote.id, userId: sourceMember.id, emoji: '👍' },
        ],
      });
      const sourceCommsConfig = await source.commsProviderConfig.create({
        data: {
          organizationId: sourceOrg.id,
          identifier: 'slack',
          webhookToken: 'source-comms-webhook-token',
        },
      });
      await source.commsUserLink.createMany({
        data: [
          {
            organizationId: sourceOrg.id,
            configId: sourceCommsConfig.id,
            userId: sourceOwner.id,
            status: 'linked',
            externalUserId: 'owner-chat-id',
            categories: {},
          },
          {
            organizationId: sourceOrg.id,
            configId: sourceCommsConfig.id,
            userId: sourceMember.id,
            status: 'linked',
            externalUserId: 'member-chat-id',
            categories: {},
          },
        ],
      });
      await source.designerRecentOpen.createMany({
        data: [
          { organizationId: sourceOrg.id, userId: sourceOwner.id, designId: sourceDesign.id },
          { organizationId: sourceOrg.id, userId: sourceMember.id, designId: sourceDesign.id },
        ],
      });
      const sourceShare = await source.designShare.create({
        data: {
          organizationId: sourceOrg.id,
          designId: sourceDesign.id,
          token: 'source-design-share-token',
          expiresAt: new Date('2027-01-01T00:00:00.000Z'),
          commentsEnabled: true,
          approvedAt: new Date('2026-11-18T00:00:00.000Z'),
          approvedBy: 'Portable Client',
          comments: {
            create: { organizationId: sourceOrg.id, authorName: 'Portable Client', content: 'Portable feedback' },
          },
        },
      });
      const sourceCalendarShare = await source.calendarShare.create({
        data: {
          organizationId: sourceOrg.id,
          scope: 'ALL',
          scopeKey: 'all',
          token: 'source-calendar-share-token',
          approvalsEnabled: true,
          expiresAt: new Date('2027-01-01T00:00:00.000Z'),
        },
      });
      const existingShareOrg = await destination.organization.create({
        data: { name: 'Existing Share Owner', setupCompletedAt: new Date() },
      });
      const existingCalendarShare = await destination.calendarShare.create({
        data: {
          organizationId: existingShareOrg.id,
          scope: 'ALL',
          scopeKey: 'all',
          token: sourceCalendarShare.token,
          expiresAt: new Date('2027-01-01T00:00:00.000Z'),
        },
      });
      await source.userProfile.update({
        where: { userId: sourceMember.id },
        data: { pictureId: missingFile.id, avatarUrl: missingAsset },
      });
      await source.templateStoreSubmission.create({
        data: {
          organizationId: sourceOrg.id,
          designId: sourceDesign.id,
          submittedByUserId: sourceOwner.id,
          sourceName: 'Portable design',
          sourceDoc: { version: 1, mode: 'image', outputs: [] },
          metadataJson: JSON.stringify({ name: 'Portable design' }),
          sellerAgreementVersion: 'agreement-1',
          idempotencyKey: randomUUID(),
          mode: 'image',
          // A source-instance job that must not resume on the destination.
          status: 'ready',
          archivePath: sourceAsset,
          archiveSha256: 'a'.repeat(64),
          archiveBytes: 20,
          nextAttemptAt: new Date(Date.now() - 60_000),
          expiresAt: new Date(Date.now() + 7 * 24 * 3_600_000),
        },
      });

      const sourceRepository = new OrgPortabilityRepository(source as unknown as PrismaService);
      const sourceFileAdapter = localAdapter(sourceStorage, [missingAsset, missingFont]);
      const sourceAdapter = {
        ...sourceFileAdapter,
        readFileStream: async (filePath: string) => filePath === sourceFontUrl
          ? createReadStream(sourceFont)
          : sourceFileAdapter.readFileStream(filePath),
      };
      const exporter = new OrgPortabilityService(
        sourceRepository,
        {
          resolveAdapterForFolder: async () => sourceAdapter,
          resolveAdapterForFile: async () => ({ adapter: sourceAdapter, configId: null }),
          getLocalAdapterForOrg: async () => sourceAdapter,
        } as any,
        encryption,
        audit as any,
      );
      const archiveKey = createOrgArchiveKey();
      const exportJob = await sourceRepository.createExportJob(
        sourceOrg.id,
        sourceOwner.id,
        encryption.encrypt(archiveKey.toString('base64')),
        wrapOrgArchiveKey(archiveKey, passphrase) as any,
      );
      archiveKey.fill(0);
      await exporter.processExport(exportJob.id);
      const completedExport = await sourceRepository.getJob(exportJob.id);
      expect(completedExport.status).toBe('completed');
      const archive = readFileSync(completedExport.spoolPath);
      expect(archive.toString('utf8')).not.toContain('access-token');
      expect(archive.toString('utf8')).not.toContain('client-secret');
      expect(readOrgArchiveManifest(completedExport.spoolPath).domains.TemplateStoreSubmission).toBeUndefined();
      expect(Object.keys(unzipSync(archive))).not.toContain('domains/TemplateStorePairing.ndjson');

      process.env.ENCRYPTION_KEY = 'destination-encryption-key-with-32-bytes';
      process.env.JWT_SECRET = 'destination-jwt-secret';
      const destinationRepository = new OrgImportRepository(destination as unknown as PrismaService);
      const portabilityRepository = new OrgPortabilityRepository(destination as unknown as PrismaService);
      const destinationAdapter = localAdapter(destinationStorage);
      let destinationAssetWrites = 0;
      const countingDestinationAdapter = {
        ...destinationAdapter,
        writeFileStream: async (sourcePath: string, mime: string) => {
          destinationAssetWrites++;
          return destinationAdapter.writeFileStream(sourcePath, mime);
        },
      };
      const quotaFileRepository = new FileRepository(
        new PrismaRepository(destination as unknown as PrismaService),
        new PrismaRepository(destination as unknown as PrismaService),
        new PrismaTransaction(destination as unknown as PrismaService),
      );
      const quotaService = new StorageService(
        { findMountedByOrg: async () => [] } as any,
        {} as any,
        {} as any,
        {} as any,
        {
          getSubscriptionByOrganizationId: (organizationId: string) =>
            destination.subscription.findFirst({ where: { organizationId, deletedAt: null } }),
        } as any,
        quotaFileRepository,
      );
      const destinationStorageService = {
        withHostedStorageQuota: quotaService.withHostedStorageQuota.bind(quotaService),
        lockHostedStorageQuotaInTransaction:
          quotaService.lockHostedStorageQuotaInTransaction.bind(quotaService),
        assertHostedStorageQuotaInTransaction:
          quotaService.assertHostedStorageQuotaInTransaction.bind(quotaService),
        getLocalAdapterForOrg: async () => countingDestinationAdapter,
      };
      const importer = new OrgImportService(
        portabilityRepository,
        destinationRepository,
        destinationStorageService as any,
        encryption,
        designerDoc as any,
        organizations as any,
        {
          assertCanAssignRole: async (): Promise<void> => undefined,
          assertCanGrantPermissions: async (): Promise<void> => undefined,
        } as any,
        audit as any,
        notifications as any,
      );
      const upload = await importer.createUpload(destinationOrg.id, destinationOwner.id);
      await importer.appendChunk(destinationOrg.id, destinationOwner.id, upload.id, 0, archive.toString('base64'));
      await expect(importer.validateUpload(destinationOrg.id, destinationOwner.id, upload.id, 'wrong passphrase'))
        .rejects.toThrow('passphrase is incorrect');
      expect((await destinationRepository.getJob(upload.id)).status).toBe('uploading');
      const completeValidation = vi.spyOn(destinationRepository, 'completeValidation')
        .mockImplementationOnce(async () => {
          throw new Error('forced transient validation failure');
        });
      await importer.validateUpload(destinationOrg.id, destinationOwner.id, upload.id, passphrase);
      await importer.processImport(upload.id);
      const retryJob = await destinationRepository.getJob(upload.id);
      expect(retryJob.status).toBe('uploading');
      expect(retryJob.error).toBe('forced transient validation failure');
      expect(retryJob.archiveKeyCiphertext).toBeNull();
      expect(retryJob.progress.keyWrap).toBeUndefined();
      expect(retryJob.progress.uploadedBytes).toBe(archive.length);
      expect(readFileSync(retryJob.spoolPath)).toEqual(archive);

      await importer.validateUpload(destinationOrg.id, destinationOwner.id, upload.id, passphrase);
      await importer.processImport(upload.id);
      completeValidation.mockRestore();
      const validated = await importer.getJob(destinationOrg.id, destinationOwner.id, upload.id);
      expect(validated.status).toBe('ready');
      expect(validated.progress.missingAssets).toBe(2);
      // Trash and Template Store submission renders are excluded from both the File domain and
      // the asset inventory; only the present and byte-less live files remain.
      expect(validated.progress.counts.File).toBe(2);
      expect(validated.progress.counts.FileUsageEvent).toBe(2);
      const validationEventIds = inngest.send.mock.calls
        .map(([event]) => event)
        .filter((event) => event.name === 'org/portability.import')
        .map((event) => event.id);
      expect(validationEventIds).toHaveLength(2);
      expect(new Set(validationEventIds).size).toBe(2);
      await importer.commitImport(destinationOrg.id, destinationOwner.id, upload.id, passphrase);
      const pendingJob = await destinationRepository.getJob(upload.id);
      expect(pendingJob.status).toBe('pending');
      expect(pendingJob.archiveKeyCiphertext).toMatch(/^v2:/);
      expect(JSON.stringify(pendingJob)).not.toContain(passphrase);
      await importer.processImport(upload.id);

      const importedOrg = await destination.organization.findUnique({ where: { id: destinationOrg.id } });
      expect(importedOrg.name).toBe('Source Organization');
      expect(importedOrg.setupCompletedAt).not.toBeNull();
      expect(await destination.userOrganization.count({ where: { organizationId: destinationOrg.id } })).toBe(1);
      expect(await destination.user.count({ where: { email: { in: ['owner@example.test', 'member@example.test'] } } })).toBe(0);
      expect(await destination.storageProviderConfig.count({ where: { organizationId: destinationOrg.id, type: 'LOCAL' } })).toBe(1);
      const importedCustomRole = await destination.appRole.findFirst({
        where: { organizationId: destinationOrg.id, key: 'designer' },
        include: { permissions: true },
      });
      expect(importedCustomRole.permissions).toHaveLength(1);
      expect(importedCustomRole.permissions[0].permissionId).not.toBe(sourceIdentity.permission.id);

      const importedIntegration = await destination.integration.findFirst({ where: { organizationId: destinationOrg.id } });
      expect(importedIntegration.disabled).toBe(true);
      expect(encryption.decrypt(importedIntegration.token)).toBe('access-token');
      expect(encryption.decrypt(importedIntegration.refreshToken)).toBe('refresh-token');
      expect(encryption.decrypt(importedIntegration.customInstanceDetails)).toBe('{"instance":"private"}');
      expect(await destination.templateStorePairing.count({ where: { organizationId: destinationOrg.id } })).toBe(0);
      const importedProvider = await destination.orgProviderConfiguration.findFirst({ where: { organizationId: destinationOrg.id } });
      expect(importedProvider.enabled).toBe(false);
      expect(encryption.decrypt(importedProvider.clientId)).toBe('client-id');
      expect(encryption.decrypt(importedProvider.clientSecret)).toBe('client-secret');
      expect(encryption.decrypt(importedProvider.additionalConfig)).toContain('signingSecret');
      const importedWebhook = await destination.webhooks.findFirst({
        where: { organizationId: destinationOrg.id },
        include: { integrations: true },
      });
      expect(importedWebhook.integrations.map((row: any) => row.id)).toEqual([importedIntegration.id]);

      expect(await destination.file.count({ where: { organizationId: destinationOrg.id } })).toBe(1);
      const importedUsage = await destination.fileUsageEvent.findMany({
        where: { organizationId: destinationOrg.id },
      });
      expect(importedUsage).toHaveLength(1);
      expect(importedUsage[0]).toMatchObject({ fileId: expect.any(String), actionId: 'usage-present' });
      const importedFile = await destination.file.findFirst({ where: { organizationId: destinationOrg.id } });
      expect(importedFile.path.startsWith(destinationStorage)).toBe(true);
      expect(importedFile.thumbnail).toBeNull();
      expect(importedFile.thumbnailTimestamp).toBeNull();
      // The generated poster and the retained source TIFF are not archived, so their foreign paths must not
      // survive on the imported row or block cleanup of the source object.
      expect(importedFile.metadata).toEqual({ mime: 'video/mp4' });
      expect(
        importedFile.storageIdentityKeys.some((key: string) =>
          key.includes(sourcePoster) || key.includes(retainedSourceTiff),
        ),
      ).toBe(false);
      await expect(
        quotaFileRepository.findStorageReference({
          identityKeys: [`path:${sourcePoster}`, `path:${retainedSourceTiff}`],
          rawPaths: [sourcePoster, retainedSourceTiff],
        }),
      ).resolves.toBeNull();
      expect(readFileSync(importedFile.path, 'utf8')).toBe('portable image bytes');
      expect(inngest.send).toHaveBeenCalledWith(expect.objectContaining({
        name: 'media/video-thumbnail.generate',
        data: { organizationId: destinationOrg.id, fileId: importedFile.id },
      }));
      const importedBrand = await destination.aIBrandProfile.findFirst({ where: { organizationId: destinationOrg.id } });
      const importedFonts = importedBrand.customFonts as any[];
      expect(importedFonts).toHaveLength(1);
      expect(importedFonts[0]).toMatchObject({
        fileId: 'font-1',
        family: 'Portable Font',
        weights: [400, 700],
        italic: true,
        serverRender: true,
      });
      expect(importedFonts[0].path.startsWith(destinationStorage)).toBe(true);
      expect(readFileSync(importedFonts[0].path, 'utf8')).toBe('portable font bytes');
      expect(JSON.stringify(importedBrand.customFonts)).not.toContain(sourceFont);
      expect(JSON.stringify(importedBrand.customFonts)).not.toContain(missingFont);
      const importedDesign = await destination.design.findFirst({ where: { organizationId: destinationOrg.id } });
      expect(importedDesign.previewFileId).toBeNull();
      expect(importedDesign.createdById).toBe(destinationOwner.id);
      expect(importedDesign.doc.outputs[0].children[0]).toMatchObject({ fileId: importedFile.id, src: importedFile.path });
      expect(importedDesign.doc.outputs[0].children[1]).toMatchObject({ fileId: null, src: null });
      const importedShare = await destination.designShare.findFirst({
        where: { organizationId: destinationOrg.id, designId: importedDesign.id },
        include: { comments: true },
      });
      expect(importedShare.token).not.toBe(sourceShare.token);
      expect(importedShare.token).toMatch(/^[0-9a-f]{64}$/);
      expect(importedShare.enabled).toBe(false);
      expect(importedShare.approvedBy).toBe('Portable Client');
      expect(importedShare.comments).toHaveLength(1);
      expect(importedShare.comments[0]).toMatchObject({ authorName: 'Portable Client', content: 'Portable feedback' });
      const importedCalendarShare = await destination.calendarShare.findUnique({
        where: { organizationId_scopeKey: { organizationId: destinationOrg.id, scopeKey: 'all' } },
      });
      expect(importedCalendarShare.token).not.toBe(sourceCalendarShare.token);
      expect(importedCalendarShare.token).toMatch(/^[0-9a-f]{64}$/);
      expect(importedCalendarShare.enabled).toBe(false);
      expect(importedCalendarShare.scope).toBe('ALL');
      expect(importedCalendarShare.approvalsEnabled).toBe(true);
      expect(await destination.calendarShare.findUnique({ where: { id: existingCalendarShare.id } }))
        .toMatchObject({ token: sourceCalendarShare.token, enabled: true });
      expect(await destination.campaignNoteReaction.count({
        where: { note: { organizationId: destinationOrg.id } },
      })).toBe(2);
      const importedRecentOpens = await destination.designerRecentOpen.findMany({
        where: { organizationId: destinationOrg.id },
      });
      expect(importedRecentOpens).toHaveLength(1);
      expect(importedRecentOpens[0]).toMatchObject({
        userId: destinationOwner.id,
        designId: importedDesign.id,
      });
      expect(await destination.commsUserLink.count({
        where: { organizationId: destinationOrg.id },
      })).toBe(0);
      const importedJob = await destinationRepository.getJob(upload.id);
      expect(importedJob.status).toBe('completed');
      expect(importedJob.archiveKeyCiphertext).toBeNull();
      expect(importedJob.spoolPath).toBeNull();
      expect(await destination.templateStoreSubmission.count({ where: { organizationId: destinationOrg.id } })).toBe(0);
      expect(inngest.send.mock.calls.map(([event]) => event.name)).not.toContain('template-store/submit');
      expect(organizations.inviteTeamMember).toHaveBeenCalledTimes(2);
      expect(importedJob.progress.invitations).toEqual({ sent: 2, skipped: [] });
      expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
        orgId: destinationOrg.id,
        category: 'announcements',
        title: 'Organization import finished',
        link: '/dashboard',
        targetUserIds: [destinationOwner.id],
        channels: { email: false, push: false, inApp: true },
        metadata: { orgImportJobId: upload.id, outcome: 'completed' },
      }));
      expect(importedJob.progress.collapsedRows).toEqual({
        CampaignNoteReaction: 1,
        DesignerRecentOpen: 1,
      });
      expect(importedJob.progress.skippedRows).toEqual({ CommsUserLink: 2 });
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
        action: 'org.import.completed',
        metadata: expect.objectContaining({
          collapsedRows: { CampaignNoteReaction: 1, DesignerRecentOpen: 1 },
          skippedRows: { CommsUserLink: 2 },
        }),
      }));

      await importer.processImport(upload.id);
      expect(await destination.integration.count({ where: { organizationId: destinationOrg.id } })).toBe(1);
      expect(await destination.userOrganization.count({ where: { organizationId: destinationOrg.id } })).toBe(1);

      const rollbackOrg = await destination.organization.create({
        data: {
          name: 'Rollback Destination',
          setupCompletedAt: null,
          storageProviders: { create: { type: 'LOCAL', name: 'Local Storage' } },
        },
      });
      await destination.userOrganization.create({
        data: {
          userId: destinationOwner.id,
          organizationId: rollbackOrg.id,
          roleId: (await destination.appRole.findFirst({ where: { key: 'owner' } })).id,
        },
      });
      const originalCreateMany = destinationRepository.createManyModel.bind(destinationRepository);
      const createMany = vi.spyOn(destinationRepository, 'createManyModel').mockImplementation(async (tx, model, data) => {
        if (model === 'integration') throw new Error('forced import rollback');
        return originalCreateMany(tx, model, data);
      });
      const rollbackUpload = await importer.createUpload(rollbackOrg.id, destinationOwner.id);
      await importer.appendChunk(rollbackOrg.id, destinationOwner.id, rollbackUpload.id, 0, archive.toString('base64'));
      await importer.validateUpload(rollbackOrg.id, destinationOwner.id, rollbackUpload.id, passphrase);
      await importer.processImport(rollbackUpload.id);
      await importer.commitImport(rollbackOrg.id, destinationOwner.id, rollbackUpload.id, passphrase);
      await importer.processImport(rollbackUpload.id);
      createMany.mockRestore();

      expect((await destinationRepository.getJob(rollbackUpload.id)).status).toBe('failed');
      expect((await destination.organization.findUnique({ where: { id: rollbackOrg.id } })).setupCompletedAt).toBeNull();
      expect(await destination.integration.count({ where: { organizationId: rollbackOrg.id } })).toBe(0);
      expect(await destination.file.count({ where: { organizationId: rollbackOrg.id } })).toBe(0);
      expect(await destination.userOrganization.count({ where: { organizationId: rollbackOrg.id } })).toBe(1);

      const nonEmptyOrg = await destination.organization.create({
        data: {
          name: 'Non-empty Destination',
          setupCompletedAt: null,
          storageProviders: { create: { type: 'LOCAL', name: 'Local Storage' } },
        },
      });
      await destination.userOrganization.create({
        data: {
          userId: destinationOwner.id,
          organizationId: nonEmptyOrg.id,
          roleId: (await destination.appRole.findFirst({ where: { key: 'owner' } })).id,
        },
      });
      await destination.file.create({
        data: { organizationId: nonEmptyOrg.id, name: 'existing', path: 'existing-file' },
      });
      await expect(importer.createUpload(nonEmptyOrg.id, destinationOwner.id))
        .rejects.toThrow('empty destination');

      const raceOrg = await destination.organization.create({
        data: {
          name: 'Race Destination',
          setupCompletedAt: null,
          storageProviders: { create: { type: 'LOCAL', name: 'Local Storage' } },
        },
      });
      await destination.userOrganization.create({
        data: {
          userId: destinationOwner.id,
          organizationId: raceOrg.id,
          roleId: (await destination.appRole.findFirst({ where: { key: 'owner' } })).id,
        },
      });
      const originalStageAssets = (importer as any)._stageAssets;
      const stageBrand = vi.spyOn(importer as any, '_stageAssets').mockImplementation(async function (this: any, ...args: any[]) {
        await destination.aIBrandProfile.create({
          data: { organizationId: raceOrg.id, name: 'Intervening Brand' },
        });
        return originalStageAssets.apply(this, args);
      });
      const raceUpload = await importer.createUpload(raceOrg.id, destinationOwner.id);
      await importer.appendChunk(raceOrg.id, destinationOwner.id, raceUpload.id, 0, archive.toString('base64'));
      await importer.validateUpload(raceOrg.id, destinationOwner.id, raceUpload.id, passphrase);
      await importer.processImport(raceUpload.id);
      await importer.commitImport(raceOrg.id, destinationOwner.id, raceUpload.id, passphrase);
      await importer.processImport(raceUpload.id);
      stageBrand.mockRestore();

      const raceJob = await destinationRepository.getJob(raceUpload.id);
      expect(raceJob.status).toBe('failed');
      expect(raceJob.error).toContain('empty destination');
      expect(await destination.aIBrandProfile.count({ where: { organizationId: raceOrg.id } })).toBe(1);
      expect(await destination.integration.count({ where: { organizationId: raceOrg.id } })).toBe(0);
      expect(await destination.file.count({ where: { organizationId: raceOrg.id } })).toBe(0);
      expect((await destination.organization.findUnique({ where: { id: raceOrg.id } })).setupCompletedAt).toBeNull();

      const metadataOrg = await destination.organization.create({
        data: {
          name: 'Metadata Destination',
          setupCompletedAt: null,
          storageProviders: { create: { type: 'LOCAL', name: 'Local Storage' } },
        },
      });
      await destination.userOrganization.create({
        data: {
          userId: destinationOwner.id,
          organizationId: metadataOrg.id,
          roleId: (await destination.appRole.findFirst({ where: { key: 'owner' } })).id,
        },
      });
      const stageMetadata = vi.spyOn(importer as any, '_stageAssets').mockImplementation(async function (this: any, ...args: any[]) {
        await destination.organization.update({
          where: { id: metadataOrg.id },
          data: { name: 'Renamed During Staging' },
        });
        return originalStageAssets.apply(this, args);
      });
      const metadataUpload = await importer.createUpload(metadataOrg.id, destinationOwner.id);
      await importer.appendChunk(metadataOrg.id, destinationOwner.id, metadataUpload.id, 0, archive.toString('base64'));
      await importer.validateUpload(metadataOrg.id, destinationOwner.id, metadataUpload.id, passphrase);
      await importer.processImport(metadataUpload.id);
      await importer.commitImport(metadataOrg.id, destinationOwner.id, metadataUpload.id, passphrase);
      await importer.processImport(metadataUpload.id);
      stageMetadata.mockRestore();

      const metadataJob = await destinationRepository.getJob(metadataUpload.id);
      expect(metadataJob.status).toBe('failed');
      expect(metadataJob.error).toContain('changed while the import was staging');
      const metadataResult = await destination.organization.findUnique({ where: { id: metadataOrg.id } });
      expect(metadataResult.name).toBe('Renamed During Staging');
      expect(metadataResult.setupCompletedAt).toBeNull();
      expect(await destination.integration.count({ where: { organizationId: metadataOrg.id } })).toBe(0);

      const membershipOrg = await destination.organization.create({
        data: {
          name: 'Membership Destination',
          setupCompletedAt: null,
          storageProviders: { create: { type: 'LOCAL', name: 'Local Storage' } },
        },
      });
      await destination.userOrganization.create({
        data: {
          userId: destinationOwner.id,
          organizationId: membershipOrg.id,
          roleId: (await destination.appRole.findFirst({ where: { key: 'owner' } })).id,
        },
      });
      const memberRole = await destination.appRole.findFirst({ where: { key: 'member', isSystem: true } });
      const stageMembership = vi.spyOn(importer as any, '_stageAssets').mockImplementation(async function (this: any, ...args: any[]) {
        await destination.userOrganization.update({
          where: { userId_organizationId: { userId: destinationOwner.id, organizationId: membershipOrg.id } },
          data: { roleId: memberRole.id },
        });
        return originalStageAssets.apply(this, args);
      });
      const membershipUpload = await importer.createUpload(membershipOrg.id, destinationOwner.id);
      await importer.appendChunk(membershipOrg.id, destinationOwner.id, membershipUpload.id, 0, archive.toString('base64'));
      await importer.validateUpload(membershipOrg.id, destinationOwner.id, membershipUpload.id, passphrase);
      await importer.processImport(membershipUpload.id);
      await importer.commitImport(membershipOrg.id, destinationOwner.id, membershipUpload.id, passphrase);
      await importer.processImport(membershipUpload.id);
      stageMembership.mockRestore();

      const membershipJob = await destinationRepository.getJob(membershipUpload.id);
      expect(membershipJob.status).toBe('failed');
      expect(membershipJob.error).toContain('Only an organization owner or admin');
      const membership = await destination.userOrganization.findUnique({
        where: { userId_organizationId: { userId: destinationOwner.id, organizationId: membershipOrg.id } },
      });
      expect(membership.roleId).toBe(memberRole.id);
      expect((await destination.organization.findUnique({ where: { id: membershipOrg.id } })).setupCompletedAt).toBeNull();
      expect(await destination.integration.count({ where: { organizationId: membershipOrg.id } })).toBe(0);

      // Hosted storage quota: an import within the STARTER cap succeeds.
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      const quotaOkOrg = await destination.organization.create({
        data: {
          name: 'Storage Quota OK',
          setupCompletedAt: null,
          storageProviders: { create: { type: 'LOCAL', name: 'Local Storage' } },
        },
      });
      await destination.userOrganization.create({
        data: {
          userId: destinationOwner.id,
          organizationId: quotaOkOrg.id,
          roleId: (await destination.appRole.findFirst({ where: { key: 'owner' } })).id,
        },
      });
      const quotaOkUpload = await importer.createUpload(quotaOkOrg.id, destinationOwner.id);
      await importer.appendChunk(quotaOkOrg.id, destinationOwner.id, quotaOkUpload.id, 0, archive.toString('base64'));
      await importer.validateUpload(quotaOkOrg.id, destinationOwner.id, quotaOkUpload.id, passphrase);
      await importer.processImport(quotaOkUpload.id);
      const writesBeforeOk = destinationAssetWrites;
      await importer.commitImport(quotaOkOrg.id, destinationOwner.id, quotaOkUpload.id, passphrase);
      await importer.processImport(quotaOkUpload.id);
      expect((await destinationRepository.getJob(quotaOkUpload.id)).status).toBe('completed');
      expect(await destination.file.count({ where: { organizationId: quotaOkOrg.id } })).toBe(1);
      expect(destinationAssetWrites).toBeGreaterThan(writesBeforeOk);

      // Hosted storage quota: an over-cap import fails with 402 before staging.
      const quotaOverOrg = await destination.organization.create({
        data: {
          name: 'Storage Quota Over',
          setupCompletedAt: null,
          storageProviders: { create: { type: 'LOCAL', name: 'Local Storage' } },
        },
      });
      await destination.userOrganization.create({
        data: {
          userId: destinationOwner.id,
          organizationId: quotaOverOrg.id,
          roleId: (await destination.appRole.findFirst({ where: { key: 'owner' } })).id,
        },
      });
      await destination.subscription.create({
        data: {
          organizationId: quotaOverOrg.id,
          subscriptionTier: 'STARTER',
          totalChannels: 1,
          limitOverrides: { storage_gb: 0 },
        },
      });
      const quotaOverUpload = await importer.createUpload(quotaOverOrg.id, destinationOwner.id);
      await importer.appendChunk(quotaOverOrg.id, destinationOwner.id, quotaOverUpload.id, 0, archive.toString('base64'));
      await importer.validateUpload(quotaOverOrg.id, destinationOwner.id, quotaOverUpload.id, passphrase);
      await importer.processImport(quotaOverUpload.id);
      const writesBeforeOver = destinationAssetWrites;
      let quotaError: unknown;
      try {
        await importer.commitImport(quotaOverOrg.id, destinationOwner.id, quotaOverUpload.id, passphrase);
      } catch (error) {
        quotaError = error;
      }
      expect(quotaError).toBeInstanceOf(HttpException);
      expect((quotaError as HttpException).getStatus()).toBe(402);
      expect(destinationAssetWrites).toBe(writesBeforeOver);
      const quotaOverJob = await destinationRepository.getJob(quotaOverUpload.id);
      expect(quotaOverJob.status).toBe('ready');
      expect(quotaOverJob.error).toBeNull();
      expect(await destination.file.count({ where: { organizationId: quotaOverOrg.id } })).toBe(0);

      // Hosted storage quota: a cap change while assets are staged is caught by
      // the authoritative check inside the row-insert transaction, the import
      // rolls back, and the staged files are removed.
      const quotaCommitOrg = await destination.organization.create({
        data: {
          name: 'Storage Quota Commit Recheck',
          setupCompletedAt: null,
          storageProviders: { create: { type: 'LOCAL', name: 'Local Storage' } },
        },
      });
      await destination.userOrganization.create({
        data: {
          userId: destinationOwner.id,
          organizationId: quotaCommitOrg.id,
          roleId: (await destination.appRole.findFirst({ where: { key: 'owner' } })).id,
        },
      });
      await destination.subscription.create({
        data: {
          organizationId: quotaCommitOrg.id,
          subscriptionTier: 'STARTER',
          totalChannels: 1,
          limitOverrides: { storage_gb: 1 },
        },
      });
      const quotaCommitUpload = await importer.createUpload(quotaCommitOrg.id, destinationOwner.id);
      await importer.appendChunk(quotaCommitOrg.id, destinationOwner.id, quotaCommitUpload.id, 0, archive.toString('base64'));
      await importer.validateUpload(quotaCommitOrg.id, destinationOwner.id, quotaCommitUpload.id, passphrase);
      await importer.processImport(quotaCommitUpload.id);
      await importer.commitImport(quotaCommitOrg.id, destinationOwner.id, quotaCommitUpload.id, passphrase);
      const originalStageForQuota = (importer as any)._stageAssets;
      let stagedQuotaPaths: string[] = [];
      const stageQuotaChange = vi.spyOn(importer as any, '_stageAssets').mockImplementation(async function (this: any, ...args: any[]) {
        const result = await originalStageForQuota.apply(this, args);
        stagedQuotaPaths = Object.values(result).map((stage: any) => stage.path);
        await destination.subscription.updateMany({
          where: { organizationId: quotaCommitOrg.id },
          data: { limitOverrides: { storage_gb: 0 } },
        });
        return result;
      });
      await importer.processImport(quotaCommitUpload.id);
      stageQuotaChange.mockRestore();

      const quotaCommitJob = await destinationRepository.getJob(quotaCommitUpload.id);
      expect(quotaCommitJob.status).toBe('failed');
      expect(quotaCommitJob.error).toContain('exceeds the hosted storage limit');
      expect(await destination.file.count({ where: { organizationId: quotaCommitOrg.id } })).toBe(0);
      expect(stagedQuotaPaths.length).toBeGreaterThan(0);
      for (const stagedPath of stagedQuotaPaths) expect(existsSync(stagedPath)).toBe(false);
      if (previous.STRIPE_PUBLISHABLE_KEY === undefined) delete process.env.STRIPE_PUBLISHABLE_KEY;
      else process.env.STRIPE_PUBLISHABLE_KEY = previous.STRIPE_PUBLISHABLE_KEY;
    } finally {
      process.env = previous;
      await source.$disconnect();
      await destination.$disconnect();
      await sourceDb.drop();
      await destinationDb.drop();
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);
});
