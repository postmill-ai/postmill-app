import { inject, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { extname, join } from 'path';
import sharp from 'sharp';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { convertTiffToPng } from '@postmill-ai/nestjs-libraries/upload/tiff-conversion';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { FileRepository } from './file.repository';
import {
  storedFileStorageIdentityKeys,
  storedStorageIdentityKeys,
} from './storage-object-path';
import { BackfillService } from '@postmill-ai/nestjs-libraries/database/seeds/backfill.service';
import { FileService } from './file.service';
import { StorageRepository } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.repository';
import { StorageProviderType } from '@prisma/client';

describe('FileRepository historical upload origins (integration)', () => {
  it('returns distinct current, aliased, and deleted historical origins only for the org', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new FileRepository(
      new PrismaRepository<'file' | '$queryRaw'>(prisma as unknown as PrismaService),
      new PrismaRepository<'fileFolder'>(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const orgOne = `upload-origins-one-${suffix}`;
    const orgTwo = `upload-origins-two-${suffix}`;

    try {
      await prisma.organization.createMany({
        data: [{ id: orgOne, name: 'Upload origins one' }, { id: orgTwo, name: 'Upload origins two' }],
      });
      await prisma.file.createMany({
        data: [
          { organizationId: orgOne, name: 'old-1', path: 'https://old.example/uploads/old-1.png' },
          { organizationId: orgOne, name: 'old-2', path: 'https://old.example/uploads/old-2.png', deletedAt: new Date() },
          { organizationId: orgOne, name: 'alias', path: 'https://alias.example/api/uploads/alias.png' },
          { organizationId: orgOne, name: 'relative', path: '/uploads/relative.png' },
          { organizationId: orgTwo, name: 'other', path: 'https://other.example/uploads/other.png' },
        ],
      });

      const origins = await repository.getHistoricalUploadOrigins(orgOne);
      expect(origins.sort()).toEqual(['https://alias.example', 'https://old.example']);
    } finally {
      await prisma.organization.deleteMany({ where: { id: { in: [orgOne, orgTwo] } } });
      await prisma.$disconnect();
    }
  });
});

describe('FileRepository working-asset visibility (integration)', () => {
  it('hides working rows from ordinary queries without breaking owned references or tenant isolation', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new FileRepository(
      new PrismaRepository<'file'>(prisma as unknown as PrismaService),
      new PrismaRepository<'fileFolder'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const orgOne = `file-library-org-one-${suffix}`;
    const orgTwo = `file-library-org-two-${suffix}`;
    const folderId = `file-library-folder-${suffix}`;
    const ids = {
      user: `library-user-${suffix}`,
      internal: `library-internal-${suffix}`,
      preview: `library-preview-${suffix}`,
      ai: `library-ai-${suffix}`,
      deleted: `library-deleted-${suffix}`,
      otherOrg: `library-other-org-${suffix}`,
    };

    try {
      await prisma.organization.createMany({
        data: [{ id: orgOne, name: 'Library org one' }, { id: orgTwo, name: 'Library org two' }],
      });
      await prisma.fileFolder.create({
        data: { id: folderId, organizationId: orgOne, name: 'Design assets' },
      });
      await prisma.file.createMany({
        data: [
          {
            id: ids.user,
            organizationId: orgOne,
            folderId,
            name: 'shared-user.png',
            originalName: 'Shared user photo',
            path: '/uploads/shared-user.png',
            metadata: { source: 'upload' },
          },
          {
            id: ids.internal,
            organizationId: orgOne,
            folderId,
            name: 'shared-paint.png',
            originalName: 'Shared paint working file',
            path: '/uploads/shared-paint.png',
            metadata: { internal: 'design-asset' },
          },
          {
            id: ids.preview,
            organizationId: orgOne,
            folderId,
            name: 'shared-preview.png',
            originalName: 'Shared preview',
            path: '/uploads/shared-preview.png',
            metadata: { internal: 'design-preview' },
          },
          {
            id: ids.ai,
            organizationId: orgOne,
            folderId,
            name: 'shared-ai.png',
            originalName: 'Shared AI working file',
            path: '/uploads/shared-ai.png',
            metadata: { aiDesigner: 'asset' },
          },
          {
            id: ids.deleted,
            organizationId: orgOne,
            folderId,
            name: 'shared-deleted.png',
            path: '/uploads/shared-deleted.png',
            deletedAt: new Date(),
          },
          {
            id: ids.otherOrg,
            organizationId: orgTwo,
            name: 'shared-other-org.png',
            originalName: 'Shared other org photo',
            path: '/uploads/shared-other-org.png',
          },
        ],
      });

      const listed = await repository.getFiles(orgOne, 1, 'Shared');
      expect(listed.results.map((file) => file.id)).toEqual([ids.user]);
      expect(listed.pages).toBe(1);

      const searched = await repository.searchFiles(orgOne, 'Shared', folderId);
      expect(searched.map((file) => file.id)).toEqual([ids.user]);

      const folder = await repository.getFilesByFolder(orgOne, folderId, 1);
      expect(folder.results.map((file) => file.id)).toEqual([ids.user]);
      expect(folder.pages).toBe(1);

      const otherOrgSearch = await repository.searchFiles(orgTwo, 'Shared');
      expect(otherOrgSearch.map((file) => file.id)).toEqual([ids.otherOrg]);

      expect(await repository.getFileById(orgOne, ids.internal)).toMatchObject({ id: ids.internal });
      expect(await repository.getFileById(orgTwo, ids.internal)).toBeNull();
      expect((await repository.getByIds(orgTwo, [ids.internal, ids.otherOrg])).map((file) => file.id))
        .toEqual([ids.otherOrg]);

      await expect(repository.softDeleteFile(orgTwo, ids.internal)).rejects.toThrow();
      expect(await repository.getFileById(orgOne, ids.internal)).toMatchObject({
        id: ids.internal,
        deletedAt: null,
      });
    } finally {
      await prisma.organization.deleteMany({ where: { id: { in: [orgOne, orgTwo] } } });
      await prisma.$disconnect();
    }
  });

  it('finds every live delivery preview page of one design and nothing else', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new FileRepository(
      new PrismaRepository<'file'>(prisma as unknown as PrismaService),
      new PrismaRepository<'fileFolder'>(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const orgId = `delivery-previews-org-${suffix}`;
    const ids = {
      pageOne: `delivery-page-one-${suffix}`,
      pageTwo: `delivery-page-two-${suffix}`,
      otherDesign: `delivery-other-design-${suffix}`,
      deleted: `delivery-deleted-${suffix}`,
      ordinary: `delivery-ordinary-${suffix}`,
    };

    try {
      await prisma.organization.create({ data: { id: orgId, name: 'Delivery previews org' } });
      await prisma.file.createMany({
        data: [
          {
            id: ids.pageOne,
            organizationId: orgId,
            name: 'page-1.png',
            path: '/uploads/delivery/page-1.png',
            createdAt: new Date('2026-01-01T00:00:00.000Z'),
            metadata: {
              aiDesignerDelivery: 'preview',
              designId: 'design-1',
              pageIndex: 0,
            },
          },
          {
            id: ids.pageTwo,
            organizationId: orgId,
            name: 'page-2.png',
            path: '/uploads/delivery/page-2.png',
            createdAt: new Date('2026-01-01T00:00:01.000Z'),
            metadata: {
              aiDesignerDelivery: 'preview',
              designId: 'design-1',
              pageIndex: 1,
            },
          },
          {
            id: ids.otherDesign,
            organizationId: orgId,
            name: 'other-design.png',
            path: '/uploads/delivery/other-design.png',
            metadata: {
              aiDesignerDelivery: 'preview',
              designId: 'design-2',
              pageIndex: 0,
            },
          },
          {
            id: ids.deleted,
            organizationId: orgId,
            name: 'page-1-old.png',
            path: '/uploads/delivery/page-1-old.png',
            deletedAt: new Date('2026-01-02T00:00:00.000Z'),
            metadata: {
              aiDesignerDelivery: 'preview',
              designId: 'design-1',
              pageIndex: 0,
            },
          },
          {
            id: ids.ordinary,
            organizationId: orgId,
            name: 'user-upload.png',
            path: '/uploads/delivery/user-upload.png',
            metadata: { source: 'upload' },
          },
        ],
      });

      const rows = await repository.findAiDesignerDeliveryPreviews(orgId, 'design-1');

      expect(rows).toEqual([
        { id: ids.pageOne, path: '/uploads/delivery/page-1.png' },
        { id: ids.pageTwo, path: '/uploads/delivery/page-2.png' },
      ]);
    } finally {
      await prisma.organization.deleteMany({ where: { id: orgId } });
      await prisma.$disconnect();
    }
  });
});

describe('FileRepository stable pagination (integration)', () => {
  it('breaks ties consistently across pages for every existing sort', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new FileRepository(
      new PrismaRepository<'file'>(prisma as unknown as PrismaService),
      new PrismaRepository<'fileFolder'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const org = `file-sort-org-${suffix}`;
    const ids = ['c', 'a', 'd', 'b'].map((id) => `file-sort-${id}-${suffix}`);
    const createdAt = new Date('2026-01-01T00:00:00.000Z');

    try {
      await prisma.organization.create({ data: { id: org, name: 'File sort org' } });
      await prisma.file.createMany({
        data: ids.map((id) => ({
          id,
          organizationId: org,
          name: 'same-name.png',
          path: `/uploads/${id}.png`,
          type: 'image',
          fileSize: 100,
          createdAt,
        })),
      });

      for (const sort of ['createdAt', 'name', 'size', 'type']) {
        for (const order of ['asc', 'desc']) {
          const expected = [...ids].sort((a, b) =>
            order === 'asc' ? a.localeCompare(b) : b.localeCompare(a)
          );
          const first = await repository.getFiles(
            org, 1, undefined, undefined, undefined, undefined, sort, order, 2
          );
          const second = await repository.getFiles(
            org, 2, undefined, undefined, undefined, undefined, sort, order, 2
          );
          const repeated = await repository.getFiles(
            org, 1, undefined, undefined, undefined, undefined, sort, order, 2
          );

          expect(first.results.map((file) => file.id)).toEqual(expected.slice(0, 2));
          expect(second.results.map((file) => file.id)).toEqual(expected.slice(2));
          expect(repeated.results.map((file) => file.id)).toEqual(expected.slice(0, 2));
        }
      }
    } finally {
      await prisma.organization.deleteMany({ where: { id: org } });
      await prisma.$disconnect();
    }
  });
});

describe('FileRepository folder pagination (integration)', () => {
  it('breaks createdAt ties consistently across pages and repeated requests', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new FileRepository(
      new PrismaRepository<'file'>(prisma as unknown as PrismaService),
      new PrismaRepository<'fileFolder'>(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const org = `file-folder-sort-org-${suffix}`;
    const folderId = `file-folder-sort-${suffix}`;
    const ids = ['c', 'a', 'd', 'b'].map((id) => `file-folder-sort-${id}-${suffix}`);
    const createdAt = new Date('2026-01-01T00:00:00.000Z');

    try {
      await prisma.organization.create({ data: { id: org, name: 'Folder sort org' } });
      await prisma.fileFolder.create({
        data: { id: folderId, organizationId: org, name: 'Tied folder' },
      });
      await prisma.file.createMany({
        data: ids.map((id) => ({
          id,
          organizationId: org,
          folderId,
          name: 'same-name.png',
          path: `/uploads/${id}.png`,
          type: 'image',
          fileSize: 100,
          createdAt,
        })),
      });

      // Folder results sort by createdAt desc; tied rows must fall back to id desc.
      const expected = [...ids].sort((a, b) => b.localeCompare(a));
      const first = await repository.getFilesByFolder(org, folderId, 1, 2);
      const second = await repository.getFilesByFolder(org, folderId, 2, 2);
      const repeated = await repository.getFilesByFolder(org, folderId, 1, 2);

      expect(first.results.map((file) => file.id)).toEqual(expected.slice(0, 2));
      expect(second.results.map((file) => file.id)).toEqual(expected.slice(2));
      expect(repeated.results.map((file) => file.id)).toEqual(expected.slice(0, 2));
    } finally {
      await prisma.organization.deleteMany({ where: { id: org } });
      await prisma.$disconnect();
    }
  });
});

describe('FileRepository source design provenance (integration)', () => {
  it('persists and returns the export-time name only to the owning organization', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new FileRepository(
      new PrismaRepository<'file'>(prisma as unknown as PrismaService),
      new PrismaRepository<'fileFolder'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const orgOne = `design-export-org-one-${suffix}`;
    const orgTwo = `design-export-org-two-${suffix}`;

    try {
      await prisma.organization.createMany({
        data: [{ id: orgOne, name: 'Design export org one' }, { id: orgTwo, name: 'Design export org two' }],
      });
      const saved = await repository.saveFile(
        orgOne,
        'Summer Launch - Feed.png',
        '/uploads/summer-launch-feed.png',
        'Summer Launch - Feed.png',
        undefined,
        1000,
        { source: 'designer', sourceDesignName: 'Summer Launch' },
      );

      expect(await repository.getByIds(orgOne, [saved.id])).toMatchObject([{
        id: saved.id,
        metadata: { source: 'designer', sourceDesignName: 'Summer Launch' },
      }]);
      expect(await repository.getByIds(orgTwo, [saved.id])).toEqual([]);
    } finally {
      await prisma.organization.deleteMany({ where: { id: { in: [orgOne, orgTwo] } } });
      await prisma.$disconnect();
    }
  });
});

describe('FileRepository TIFF uploads (integration)', () => {
  it('stores the converted PNG and lists it under type=image', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new FileRepository(
      new PrismaRepository<'file'>(prisma as unknown as PrismaService),
      new PrismaRepository<'fileFolder'>(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const org = `file-tiff-org-${suffix}`;
    const dir = await mkdtemp(join(tmpdir(), 'postmill-tiff-int-'));
    const previousUploadDirectory = process.env.UPLOAD_DIRECTORY;

    try {
      await prisma.organization.create({ data: { id: org, name: 'File TIFF org' } });
      const tiffPath = join(dir, 'scan.tif');
      const pngPath = join(dir, 'scan.png');
      await sharp({
        create: {
          width: 37,
          height: 21,
          channels: 4,
          background: { r: 1, g: 2, b: 3, alpha: 1 },
        },
      })
        .tiff()
        .toFile(tiffPath);
      const png = await convertTiffToPng(await readFile(tiffPath));
      await writeFile(pngPath, png.data);
      process.env.UPLOAD_DIRECTORY = dir;

      const saved = await repository.saveFile(org, 'scan.png', pngPath, 'scan.tif');
      const listed = await repository.getFiles(org, 1, undefined, undefined, 'image');

      expect(listed.results.map((file) => file.id)).toContain(saved.id);
      const [row] = listed.results.filter((file) => file.id === saved.id);
      expect(extname(row.path)).toBe('.png');
      expect(row).toMatchObject({
        type: 'image',
        metadata: {
          mimeType: 'image/png',
          dimensions: { width: 37, height: 21 },
        },
      });
    } finally {
      if (previousUploadDirectory === undefined) {
        delete process.env.UPLOAD_DIRECTORY;
      } else {
        process.env.UPLOAD_DIRECTORY = previousUploadDirectory;
      }
      await rm(dir, { recursive: true, force: true });
      await prisma.organization.deleteMany({ where: { id: org } });
      await prisma.$disconnect();
    }
  });
});

describe('FileRepository refusal reference lookup (integration)', () => {
  it('fails closed on stale nonempty keys, reconciles poster identities, then finds the legacy poster through indexed names', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new FileRepository(
      new PrismaRepository<'file'>(prisma as unknown as PrismaService),
      new PrismaRepository<'fileFolder'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const org = `file-reference-org-${suffix}`;
    const legacyId = `legacy-poster-${suffix}`;
    const currentId = `current-row-${suffix}`;
    const video = `https://app.example.com/uploads/${org}/video.mp4`;
    const canonicalPoster = `https://app.example.com/uploads/${org}/2026/01/15/poster.jpg`;
    const aliasedPoster = `https://app.example.com/uploads/${org}/2026/01/15/./poster.jpg`;

    try {
      await prisma.organization.create({ data: { id: org, name: 'File reference org' } });
      await prisma.file.createMany({
        data: [
          {
            id: legacyId,
            organizationId: org,
            name: 'video.mp4',
            path: video,
            metadata: { generatedPosterUrl: aliasedPoster },
            // Previous release shape: nonempty path identities without the
            // current schema marker or generated-poster identities.
            storageIdentityKeys: storedStorageIdentityKeys(org, video),
          },
          {
            id: currentId,
            organizationId: org,
            name: 'current.png',
            path: `https://app.example.com/uploads/${org}/current.png`,
            storageIdentityKeys: storedFileStorageIdentityKeys(
              org,
              `https://app.example.com/uploads/${org}/current.png`,
              null,
            ),
          },
        ],
      });

      const candidate = {
        identityKeys: [
          `path:${canonicalPoster}`,
          `key:${org}:2026/01/15/poster.jpg`,
        ],
        rawPaths: [canonicalPoster],
      };

      // The stale nonempty array fails closed as a conservative guard.
      await expect(repository.findStorageReference(candidate)).resolves.toEqual({
        id: legacyId,
        matched: false,
        guard: 'stale-identity',
      });

      await (new BackfillService({} as never) as any).backfillFileStorageIdentityKeys(
        prisma,
      );

      const reconciled = await prisma.file.findUnique({
        where: { id: legacyId },
        select: { storageIdentityKeys: true },
      });
      expect(reconciled?.storageIdentityKeys).toEqual(
        expect.arrayContaining([
          'storage-identity:v5',
          `path:${canonicalPoster}`,
          `key:${org}:2026/01/15/poster.jpg`,
        ]),
      );

      await expect(repository.findStorageReference(candidate)).resolves.toEqual({
        id: legacyId,
        matched: true,
      });
      await expect(
        repository.findStorageReference({
          identityKeys: [`path:https://app.example.com/uploads/${org}/missing.png`],
          rawPaths: [`https://app.example.com/uploads/${org}/missing.png`],
        }),
      ).resolves.toBeNull();
    } finally {
      await prisma.organization.deleteMany({ where: { id: org } });
      await prisma.$disconnect();
    }
  });

  it('fails closed on a v4-marked converted TIFF row missing its original-TIFF identity and reconciles it to v5', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new FileRepository(
      new PrismaRepository<'file'>(prisma as unknown as PrismaService),
      new PrismaRepository<'fileFolder'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const org = `v4-tiff-org-${suffix}`;
    const fileId = `v4-tiff-file-${suffix}`;
    const tiffPath = `https://app.example.com/uploads/${org}/scan.tif`;
    const pngPath = `https://app.example.com/uploads/${org}/scan.png`;
    const v4Keys = storedFileStorageIdentityKeys(org, pngPath, null).map(
      (key) => (key === 'storage-identity:v5' ? 'storage-identity:v4' : key),
    );

    try {
      await prisma.organization.create({ data: { id: org, name: 'V4 TIFF org' } });
      await prisma.file.create({
        data: {
          id: fileId,
          organizationId: org,
          name: 'scan.png',
          path: pngPath,
          metadata: { originalTiffPath: tiffPath },
          storageIdentityKeys: v4Keys,
        },
      });

      const candidate = {
        identityKeys: [`path:${tiffPath}`],
        rawPaths: [tiffPath],
      };

      await expect(repository.findStorageReference(candidate)).resolves.toEqual({
        id: fileId,
        matched: false,
        guard: 'stale-identity',
      });

      await (new BackfillService({} as never) as any).backfillFileStorageIdentityKeys(
        prisma,
      );

      const reconciled = await prisma.file.findUnique({
        where: { id: fileId },
        select: { storageIdentityKeys: true },
      });
      expect(reconciled?.storageIdentityKeys).toEqual(
        expect.arrayContaining([
          'storage-identity:v5',
          `path:${pngPath}`,
          `path:${tiffPath}`,
        ]),
      );
      await expect(repository.findStorageReference(candidate)).resolves.toEqual({
        id: fileId,
        matched: true,
      });
    } finally {
      await prisma.organization.deleteMany({ where: { id: org } });
      await prisma.$disconnect();
    }
  });

  it('finds a generated poster reference on a marker-bearing row through persisted identities', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new FileRepository(
      new PrismaRepository<'file'>(prisma as unknown as PrismaService),
      new PrismaRepository<'fileFolder'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const org = `marker-poster-org-${suffix}`;
    const fileId = `marker-poster-file-${suffix}`;
    const video = `https://app.example.com/uploads/${org}/video.mp4`;
    const poster = `https://app.example.com/uploads/${org}/2026/01/15/poster.jpg`;

    try {
      await prisma.organization.create({
        data: { id: org, name: 'Marker poster org' },
      });
      await prisma.file.create({
        data: {
          id: fileId,
          organizationId: org,
          name: 'video.mp4',
          path: video,
          metadata: { generatedPosterUrl: poster },
          storageIdentityKeys: storedFileStorageIdentityKeys(
            org,
            video,
            null,
            poster,
          ),
        },
      });

      await expect(
        repository.findStorageReference({
          identityKeys: [`path:${poster}`],
          rawPaths: [],
        }),
      ).resolves.toEqual({ id: fileId, matched: true });
      await expect(
        repository.findReferencedStoragePaths(org, 'another-file', [poster]),
      ).resolves.toEqual({ referencedPaths: new Set([poster]), guard: null });
    } finally {
      await prisma.organization.deleteMany({ where: { id: org } });
      await prisma.$disconnect();
    }
  });

  it('keeps equal basenames in different directories and organizations disjoint in the indexed guard', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new FileRepository(
      new PrismaRepository<'file'>(prisma as unknown as PrismaService),
      new PrismaRepository<'fileFolder'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const orgA = `scoped-ref-org-a-${suffix}`;
    const orgB = `scoped-ref-org-b-${suffix}`;
    const fileA = `scoped-ref-file-a-${suffix}`;
    const fileADirB = `scoped-ref-file-a-dir-b-${suffix}`;
    const fileB = `scoped-ref-file-b-${suffix}`;
    const pathA = `/uploads/${orgA}/dir-a/shared.png`;
    const pathADirB = `/uploads/${orgA}/dir-b/shared.png`;
    const pathB = `/uploads/${orgB}/dir-a/shared.png`;

    try {
      await prisma.organization.createMany({
        data: [
          { id: orgA, name: 'Scoped ref org A' },
          { id: orgB, name: 'Scoped ref org B' },
        ],
      });
      await prisma.file.createMany({
        data: [
          {
            id: fileADirB,
            organizationId: orgA,
            name: 'shared.png',
            path: pathADirB,
            storageIdentityKeys: storedFileStorageIdentityKeys(
              orgA,
              pathADirB,
              null,
            ),
          },
          {
            id: fileB,
            organizationId: orgB,
            name: 'shared.png',
            path: pathB,
            storageIdentityKeys: storedFileStorageIdentityKeys(
              orgB,
              pathB,
              null,
            ),
          },
          {
            id: fileA,
            organizationId: orgA,
            name: 'shared.png',
            path: pathA,
            storageIdentityKeys: storedFileStorageIdentityKeys(
              orgA,
              pathA,
              null,
            ),
          },
        ],
      });

      const scanA = await repository.findReferencedStoragePaths(
        orgA,
        fileA,
        [pathA],
      );
      expect(scanA).toEqual({ referencedPaths: new Set(), guard: null });
      const scanADirB = await repository.findReferencedStoragePaths(
        orgA,
        fileADirB,
        [pathADirB],
      );
      expect(scanADirB).toEqual({ referencedPaths: new Set(), guard: null });
    } finally {
      await prisma.organization.deleteMany({ where: { id: { in: [orgA, orgB] } } });
      await prisma.$disconnect();
    }
  });
});

describe('FileRepository guard scoping (integration)', () => {
  it('does not let an unresolved row in another organization block deleteFile', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new FileRepository(
      new PrismaRepository<'file'>(prisma as unknown as PrismaService),
      new PrismaRepository<'fileFolder'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const orgA = `guard-scope-org-a-${suffix}`;
    const orgB = `guard-scope-org-b-${suffix}`;
    const fileA = `guard-scope-file-a-${suffix}`;
    const fileB = `guard-scope-file-b-${suffix}`;
    const pathA = `/uploads/${orgA}/blocker.png`;
    const pathB = `/uploads/${orgB}/target.png`;

    try {
      await prisma.organization.createMany({
        data: [
          { id: orgA, name: 'Guard scope org A' },
          { id: orgB, name: 'Guard scope org B' },
        ],
      });
      await prisma.file.createMany({
        data: [
          {
            id: fileA,
            organizationId: orgA,
            name: 'blocker.png',
            path: pathA,
            storageIdentityKeys: ['storage-identity:v5', 'unresolved'],
          },
          {
            id: fileB,
            organizationId: orgB,
            name: 'target.png',
            path: pathB,
            storageIdentityKeys: storedFileStorageIdentityKeys(
              orgB,
              pathB,
              null,
            ),
          },
        ],
      });

      const removeFile = vi.fn().mockResolvedValue(undefined);
      const storageService = {
        resolveAdapterForFile: vi.fn().mockResolvedValue({
          adapter: { type: 'LOCAL', removeFile },
          configId: null,
        }),
        resolveStorageConfigIdsForPaths: vi.fn().mockResolvedValue(new Map()),
        isOrgStoragePath: vi.fn().mockResolvedValue(true),
      };
      const service = new FileService(repository, storageService as any);

      await expect(service.deleteFile(orgB, fileB)).resolves.toMatchObject({
        id: fileB,
      });

      expect(removeFile).toHaveBeenCalledWith(pathB);
      await expect(
        prisma.file.findUnique({ where: { id: fileB } })
      ).resolves.toBeNull();
      await expect(
        prisma.file.findUnique({ where: { id: fileA } })
      ).resolves.toMatchObject({ id: fileA });
    } finally {
      await prisma.organization.deleteMany({
        where: { id: { in: [orgA, orgB] } },
      });
      await prisma.$disconnect();
    }
  });

  it('keeps failing closed for an ambiguous unresolved row in the same shared bucket', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const endpoint = 'https://acct.r2.cloudflarestorage.com';
    const bucket = 'shared-bucket';
    const storageRepository = new StorageRepository(
      new PrismaRepository<'storageProviderConfig'>(
        prisma as unknown as PrismaService,
      ),
      new PrismaRepository<'fileFolder'>(prisma as unknown as PrismaService),
      new PrismaRepository<'file'>(prisma as unknown as PrismaService),
      new PrismaRepository<'organization'>(
        prisma as unknown as PrismaService,
      ),
    );
    const repository = new FileRepository(
      new PrismaRepository<'file'>(prisma as unknown as PrismaService),
      new PrismaRepository<'fileFolder'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
      storageRepository,
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const orgA = `shared-bucket-guard-org-a-${suffix}`;
    const orgB = `shared-bucket-guard-org-b-${suffix}`;
    const fileA = `shared-bucket-guard-file-a-${suffix}`;
    const fileB = `shared-bucket-guard-file-b-${suffix}`;
    const configA = `shared-bucket-guard-cfg-a-${suffix}`;
    const configB = `shared-bucket-guard-cfg-b-${suffix}`;
    const pathA = `${endpoint}/${bucket}/dir-a/ambiguous.png`;
    const pathB = `${endpoint}/${bucket}/dir-b/target.png`;
    const configMetadata = {
      type: StorageProviderType.S3,
      bucket,
      endpoint,
    };

    try {
      await prisma.organization.createMany({
        data: [
          { id: orgA, name: 'Shared bucket guard org A' },
          { id: orgB, name: 'Shared bucket guard org B' },
        ],
      });
      await prisma.storageProviderConfig.createMany({
        data: [
          {
            id: configA,
            organizationId: orgA,
            type: StorageProviderType.S3,
            name: 'Shared bucket A',
            bucket,
            endpoint,
          },
          {
            id: configB,
            organizationId: orgB,
            type: StorageProviderType.S3,
            name: 'Shared bucket B',
            bucket,
            endpoint,
          },
        ],
      });
      await prisma.file.createMany({
        data: [
          {
            id: fileA,
            organizationId: orgA,
            name: 'ambiguous.png',
            path: pathA,
            storageProviderId: configA,
            storageIdentityKeys: ['storage-identity:v5', 'unresolved'],
          },
          {
            id: fileB,
            organizationId: orgB,
            name: 'target.png',
            path: pathB,
            storageProviderId: configB,
            storageIdentityKeys: storedFileStorageIdentityKeys(
              orgB,
              pathB,
              null,
              null,
              { storageProviderId: configB, storageConfig: configMetadata },
            ),
          },
        ],
      });

      const removeFile = vi.fn().mockResolvedValue(undefined);
      const storageService = {
        resolveAdapterForFile: vi.fn().mockResolvedValue({
          adapter: { type: 'S3', removeFile },
          configId: configB,
        }),
        resolveStorageConfigIdsForPaths: vi.fn().mockResolvedValue(new Map()),
        getStorageIdentityMetadataForConfigs: vi
          .fn()
          .mockResolvedValue(new Map([[configB, configMetadata]])),
      };
      const service = new FileService(repository, storageService as any);

      await expect(service.deleteFile(orgB, fileB)).rejects.toMatchObject({
        status: 503,
      });

      expect(removeFile).not.toHaveBeenCalled();
      await expect(
        prisma.file.findUnique({ where: { id: fileB } })
      ).resolves.toMatchObject({ id: fileB });
    } finally {
      await prisma.organization.deleteMany({
        where: { id: { in: [orgA, orgB] } },
      });
      await prisma.$disconnect();
    }
  });

  it('keeps failing closed for an unresolved legacy row with NULL provenance in another org on the same shared bucket', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const endpoint = 'https://acct.r2.cloudflarestorage.com';
    const bucket = 'shared-bucket';
    const storageRepository = new StorageRepository(
      new PrismaRepository<'storageProviderConfig'>(
        prisma as unknown as PrismaService,
      ),
      new PrismaRepository<'fileFolder'>(prisma as unknown as PrismaService),
      new PrismaRepository<'file'>(prisma as unknown as PrismaService),
      new PrismaRepository<'organization'>(
        prisma as unknown as PrismaService,
      ),
    );
    const repository = new FileRepository(
      new PrismaRepository<'file'>(prisma as unknown as PrismaService),
      new PrismaRepository<'fileFolder'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
      storageRepository,
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const orgA = `shared-bucket-guard-org-a-${suffix}`;
    const orgB = `shared-bucket-guard-org-b-${suffix}`;
    const fileA = `shared-bucket-guard-file-a-${suffix}`;
    const fileB = `shared-bucket-guard-file-b-${suffix}`;
    const configA = `shared-bucket-guard-cfg-a-${suffix}`;
    const configB = `shared-bucket-guard-cfg-b-${suffix}`;
    const pathA = `${endpoint}/${bucket}/dir-a/ambiguous.png`;
    const pathB = `${endpoint}/${bucket}/dir-b/target.png`;
    const configMetadata = {
      type: StorageProviderType.S3,
      bucket,
      endpoint,
    };

    try {
      await prisma.organization.createMany({
        data: [
          { id: orgA, name: 'Shared bucket guard org A' },
          { id: orgB, name: 'Shared bucket guard org B' },
        ],
      });
      await prisma.storageProviderConfig.createMany({
        data: [
          {
            id: configA,
            organizationId: orgA,
            type: StorageProviderType.S3,
            name: 'Shared bucket A',
            bucket,
            endpoint,
          },
          {
            id: configB,
            organizationId: orgB,
            type: StorageProviderType.S3,
            name: 'Shared bucket B',
            bucket,
            endpoint,
          },
        ],
      });
      await prisma.file.createMany({
        data: [
          {
            id: fileA,
            organizationId: orgA,
            name: 'ambiguous.png',
            path: pathA,
            storageProviderId: null,
            storageIdentityKeys: ['storage-identity:v5', 'unresolved'],
          },
          {
            id: fileB,
            organizationId: orgB,
            name: 'target.png',
            path: pathB,
            storageProviderId: configB,
            storageIdentityKeys: storedFileStorageIdentityKeys(
              orgB,
              pathB,
              null,
              null,
              { storageProviderId: configB, storageConfig: configMetadata },
            ),
          },
        ],
      });

      const removeFile = vi.fn().mockResolvedValue(undefined);
      const storageService = {
        resolveAdapterForFile: vi.fn().mockResolvedValue({
          adapter: { type: 'S3', removeFile },
          configId: configB,
        }),
        resolveStorageConfigIdsForPaths: vi.fn().mockResolvedValue(new Map()),
        getStorageIdentityMetadataForConfigs: vi
          .fn()
          .mockResolvedValue(new Map([[configB, configMetadata]])),
      };
      const service = new FileService(repository, storageService as any);

      await expect(service.deleteFile(orgB, fileB)).rejects.toMatchObject({
        status: 503,
      });

      expect(removeFile).not.toHaveBeenCalled();
      await expect(
        prisma.file.findUnique({ where: { id: fileB } })
      ).resolves.toMatchObject({ id: fileB });
    } finally {
      await prisma.organization.deleteMany({
        where: { id: { in: [orgA, orgB] } },
      });
      await prisma.$disconnect();
    }
  });
});
