import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, HttpException, NotFoundException } from '@nestjs/common';
import { StorageProviderType } from '@prisma/client';

const ssrfMocks = vi.hoisted(() => ({
  isSafePublicHttpsUrl: vi.fn(),
}));

vi.mock(
  '@postmill-ai/nestjs-libraries/dtos/webhooks/webhook.url.validator',
  () => ({ isSafePublicHttpsUrl: ssrfMocks.isSafePublicHttpsUrl })
);

const adapterMock = {
  getUsageBytes: vi.fn(),
  getFileUrl: vi.fn(),
  readFile: vi.fn(),
  writeBuffer: vi.fn(),
  removeFile: vi.fn(),
  testConnection: vi.fn(),
};

const resolveStorageMock = vi.fn(() => adapterMock);

vi.mock(
  '@postmill-ai/nestjs-libraries/providers/provider-resolution.service',
  () => ({
    ProviderResolutionService: class {
      resolveStorage = resolveStorageMock;
    },
  })
);

import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { accountFingerprint } from '@postmill-ai/nestjs-libraries/utils/account-fingerprint';
import { StorageService } from './storage.service';
import { FileRepository } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.repository';
import {
  generatedPosterUrlFromMetadata,
  storedFileStorageIdentityKeys,
} from '@postmill-ai/nestjs-libraries/database/prisma/file/storage-object-path';
import type { AuditService } from '@postmill-ai/nestjs-libraries/database/prisma/audit/audit.service';
import medialockerModules from '@postmill-ai/provider-medialocker';
import type { ProviderRuntimeContext } from '@postmill-ai/provider-kernel';

const encryption = {
  encrypt: (s: string) => `enc:${s}`,
  decrypt: (s: string) => s.replace(/^enc:/, ''),
} as any;

const mockSubscriptionService = {
  getSubscriptionByOrganizationId: vi.fn().mockResolvedValue({
    subscriptionTier: 'STARTER',
    extraStorageGb: 0,
  }),
};

const mockFileRepository = {
  getStorageBytes: vi.fn().mockResolvedValue(0),
  findReferencedStoragePaths: vi.fn().mockResolvedValue({
    referencedPaths: new Set<string>(),
    guard: null,
  }),
};

function makeStorageService(
  repo: any,
  auditService?: AuditService,
  resolution?: ProviderResolutionService,
  mediaProviderSettingsRepository?: { clearStorageBindings: ReturnType<typeof vi.fn> },
  fileRepository: any = mockFileRepository
) {
  return new StorageService(
    repo,
    auditService ?? ({ create: vi.fn() } as unknown as AuditService),
    encryption,
    resolution ?? makeResolution(),
    mockSubscriptionService as any,
    fileRepository,
    (mediaProviderSettingsRepository ?? {
      clearStorageBindings: vi.fn().mockResolvedValue({ count: 0 }),
    }) as any,
  );
}

// Only the fields the reroute guard reads; a full ProviderManifest is not
// needed for these specs.
const medialockerManifest = {
  providerId: 'medialocker',
  credentialFields: [
    { key: 'apiKey', type: 'password' },
    { key: 'bucketId', type: 'text' },
    { key: 'baseUrl', type: 'text' },
    { key: 'publicUrl', type: 'text' },
  ],
};

function makeResolution(overrides: Record<string, any> = {}) {
  return {
    resolveStorage: vi.fn(() => adapterMock),
    // KAN-1432: updateConfig consults the manifest to find secret fields.
    listManifests: vi.fn().mockReturnValue([]),
    latestActiveVersion: vi.fn().mockReturnValue('v1'),
    // 3.6: storage writes now route the version through resolveWriteVersion
    // (lifecycle-validated) instead of latestActiveVersion directly.
    resolveWriteVersion: vi.fn(
      (_domain: string, _id: string, version?: string) => version ?? 'v1',
    ),
    ...overrides,
  } as unknown as ProviderResolutionService;
}

function makeRepo(overrides: Record<string, any> = {}) {
  return {
    findByOrg: vi.fn().mockResolvedValue([]),
    findById: vi.fn(),
    findByFingerprint: vi.fn().mockResolvedValue(null),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    findMountedByOrg: vi.fn().mockResolvedValue([]),
    updateHealthCheck: vi.fn(),
    findFolderWithProvider: vi.fn().mockResolvedValue(null),

    getOrgQuota: vi.fn(),
    countSourceMedia: vi.fn(),
    findSourceMediaPage: vi.fn(),
    findMediaLocation: vi.fn().mockResolvedValue({ path: 'p1' }),
    updateMediaLocation: vi.fn(),
    findMountFolder: vi.fn(),
    createMountFolder: vi.fn(),
    removeEmptyMountFolders: vi.fn(),
    countFilesByProvider: vi.fn().mockResolvedValue(0),
    ...overrides,
  } as any;
}

const localConfig = {
  id: 'local-1',
  organizationId: 'org-1',
  type: StorageProviderType.LOCAL,
  version: 'v1',
  name: 'Local Storage',
  credentials: null,
  region: null,
  bucket: null,
  endpoint: null,
  publicUrl: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  // Most specs assume a healthy adapter; failure cases override this.
  adapterMock.testConnection.mockResolvedValue({ ok: true });
  ssrfMocks.isSafePublicHttpsUrl.mockResolvedValue(true);
});

describe('StorageService — credential sanitization (#54)', () => {
  it('strips the credential blob from provider listings', async () => {
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([
        { ...localConfig, credentials: 'enc:{"k":"v"}' },
      ]),
    });
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    const result = await service.getProviderConfigs('org-1');

    expect(result[0]).not.toHaveProperty('credentials');
    expect(result[0]).toHaveProperty('id', 'local-1');
  });
});

describe('StorageService — organization-scoped configuration lookup', () => {
  it.each([
    ['a missing configuration', undefined],
    ['another organization\'s configuration', { ...localConfig, organizationId: 'org-2' }],
  ])('returns 404 for %s without mutating it', async (_case, config) => {
    const repo = makeRepo({ findById: vi.fn().mockResolvedValue(config) });
    const mediaProviderSettingsRepository = {
      clearStorageBindings: vi.fn().mockResolvedValue({ count: 0 }),
    };
    const service = makeStorageService(repo, undefined, undefined, mediaProviderSettingsRepository);

    const error = await service
      .unmount('local-1', 'org-1')
      .catch((error: unknown) => error);

    expect(error).toBeInstanceOf(NotFoundException);
    expect(error).toMatchObject({ status: 404 });
    expect(repo.removeEmptyMountFolders).not.toHaveBeenCalled();
    expect(repo.update).not.toHaveBeenCalled();
    expect(mediaProviderSettingsRepository.clearStorageBindings).not.toHaveBeenCalled();
  });
});

describe('StorageService — unmount detaches media-provider bindings', () => {
  const cloudConfig = {
    id: 'r2-1',
    organizationId: 'org-1',
    type: StorageProviderType.CLOUDFLARE_R2,
    version: 'v1',
    name: 'R2',
    credentials: 'enc:{}',
    region: 'auto',
    bucket: 'bucket',
    endpoint: 'https://example.r2.cloudflarestorage.com',
    publicUrl: null,
    mounted: true,
    quotaBytes: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };

  it('clears media provider bindings to the unmounted config', async () => {
    const unmounted = { ...cloudConfig, mounted: false };
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue(unmounted),
      removeEmptyMountFolders: vi.fn().mockResolvedValue(undefined),
      update: vi.fn().mockResolvedValue(unmounted),
    });
    const mediaProviderSettingsRepository = {
      clearStorageBindings: vi.fn().mockResolvedValue({ count: 2 }),
    };
    const service = makeStorageService(repo, undefined, undefined, mediaProviderSettingsRepository);

    await service.unmount('r2-1', 'org-1');

    expect(mediaProviderSettingsRepository.clearStorageBindings).toHaveBeenCalledWith('org-1', 'r2-1');
  });

  it('does not clear bindings when the local provider cannot be unmounted', async () => {
    const repo = makeRepo({ findById: vi.fn().mockResolvedValue(localConfig) });
    const mediaProviderSettingsRepository = {
      clearStorageBindings: vi.fn().mockResolvedValue({ count: 1 }),
    };
    const service = makeStorageService(repo, undefined, undefined, mediaProviderSettingsRepository);

    await expect(service.unmount('local-1', 'org-1')).rejects.toThrow(
      'Cannot unmount the local storage provider.'
    );
    expect(mediaProviderSettingsRepository.clearStorageBindings).not.toHaveBeenCalled();
  });
});

describe('StorageService — expected refusals answer 400 (KAN-1456)', () => {
  const cases: Array<
    [
      string,
      Record<string, any>,
      (service: StorageService) => Promise<unknown>,
      string,
    ]
  > = [
    [
      'deleting the LOCAL provider',
      { findById: vi.fn().mockResolvedValue({ ...localConfig, mounted: false }) },
      (service) => service.deleteConfig('local-1', 'org-1', 'user-1'),
      'Cannot delete the local storage provider.',
    ],
    [
      'deleting a mounted provider',
      {
        findById: vi.fn().mockResolvedValue({
          ...localConfig,
          id: 's3-1',
          type: StorageProviderType.S3,
          mounted: true,
        }),
      },
      (service) => service.deleteConfig('s3-1', 'org-1', 'user-1'),
      'Cannot delete a mounted storage provider. Unmount first.',
    ],
    [
      'unmounting LOCAL',
      { findById: vi.fn().mockResolvedValue({ ...localConfig, mounted: false }) },
      (service) => service.unmount('local-1', 'org-1'),
      'Cannot unmount the local storage provider.',
    ],
  ];

  it.each(cases)('returns 400 when %s without mutating', async (_case, repoOverrides, run, message) => {
    const repo = makeRepo(repoOverrides);
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    const error = await run(service).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(BadRequestException);
    expect(error).toMatchObject({ status: 400, message });
    expect(repo.delete).not.toHaveBeenCalled();
    expect(repo.removeEmptyMountFolders).not.toHaveBeenCalled();
    expect(repo.update).not.toHaveBeenCalled();
    expect(auditService.create).not.toHaveBeenCalled();
  });
});

describe('StorageService — public prefixes for providers without a derivable base', () => {
  it('does not call getFileUrl on a legacy MediaLocker config without a Public URL', async () => {
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    const logger = {
      log: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };
    const ctx: ProviderRuntimeContext = {
      credentials: { apiKey: 'secret-key', bucketId: 'bucket-uuid-1' },
      encryption: { encrypt: (v) => v, decrypt: (v) => v },
      fetch: fetchSpy as any,
      logger,
      telemetry: { recordCall: vi.fn() },
      extras: { bucket: null, region: null, endpoint: null, publicUrl: null },
    };
    const storageModule = medialockerModules.find(
      (module) => module.manifest.domain === 'storage'
    );
    expect(storageModule).toBeDefined();
    const capability = storageModule!.create(ctx);
    const medialockerConfig = {
      ...localConfig,
      id: 'medialocker-1',
      type: StorageProviderType.MEDIALOCKER,
      credentials: 'enc:{"apiKey":"secret-key","bucketId":"bucket-uuid-1"}',
      publicUrl: null,
    };
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([medialockerConfig]),
    });
    const service = makeStorageService(
      repo,
      undefined,
      makeResolution({ resolveStorage: vi.fn(() => capability) })
    );

    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      await service.getOrgStoragePublicPrefixes('org-1');
      // Let any un-awaited getFileUrl promise settle and surface.
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });
});

describe('StorageService — quota enforcement (#57)', () => {
  const originalStripe = process.env.STRIPE_PUBLISHABLE_KEY;

  afterEach(() => {
    if (originalStripe === undefined) delete process.env.STRIPE_PUBLISHABLE_KEY;
    else process.env.STRIPE_PUBLISHABLE_KEY = originalStripe;
  });

  it('throws 402 when the incoming write would exceed the hosted storage quota', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([localConfig]),
    });
    mockSubscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
      subscriptionTier: 'STARTER',
      extraStorageGb: 0,
    });
    mockFileRepository.getStorageBytes.mockResolvedValue(2 * 1024 * 1024 * 1024);
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    await expect(service.assertWithinQuota('org-1', 100)).rejects.toMatchObject({
      status: 402,
    });
  });

  it('allows a write that stays within the hosted storage quota', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([localConfig]),
    });
    mockSubscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
      subscriptionTier: 'STARTER',
      extraStorageGb: 0,
    });
    mockFileRepository.getStorageBytes.mockResolvedValue(100);
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    await expect(service.assertWithinQuota('org-1', 10)).resolves.toBeUndefined();
  });

  // A zero-byte probe (`used + 0 > cap`) passes at the exact cap, so callers
  // that want to skip billable work need the same one-byte boundary a real
  // artifact write uses. This helper must refuse at `used >= cap`.
  it('reports no hosted-storage headroom at the exact cap', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([localConfig]),
    });
    mockSubscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
      subscriptionTier: 'STARTER',
      extraStorageGb: 0,
    });
    mockFileRepository.getStorageBytes.mockResolvedValue(1024 * 1024 * 1024);
    const service = makeStorageService(repo);

    await expect(service.hasHostedStorageHeadroom('org-1')).resolves.toBe(false);
  });

  it('reports hosted-storage headroom one byte below the cap', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([localConfig]),
    });
    mockSubscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
      subscriptionTier: 'STARTER',
      extraStorageGb: 0,
    });
    mockFileRepository.getStorageBytes.mockResolvedValue(
      1024 * 1024 * 1024 - 1
    );
    const service = makeStorageService(repo);

    await expect(service.hasHostedStorageHeadroom('org-1')).resolves.toBe(true);
  });

  // KAN-2080: the pre-flight probe must account for the artifact the caller
  // means to store. A one-byte probe reported "headroom" for every org below
  // the cap, so a near-cap org paid for a generation whose import was refused.
  it('reports no headroom when the remaining bytes are below the requested artifact size', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([localConfig]),
    });
    mockSubscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
      subscriptionTier: 'STARTER',
      extraStorageGb: 0,
    });
    // One byte of headroom: a one-byte probe passes, a real artifact cannot.
    mockFileRepository.getStorageBytes.mockResolvedValue(
      1024 * 1024 * 1024 - 1
    );
    const service = makeStorageService(repo);

    await expect(service.hasHostedStorageHeadroom('org-1')).resolves.toBe(true);
    await expect(
      service.hasHostedStorageHeadroom('org-1', 16 * 1024)
    ).resolves.toBe(false);
  });

  it('reports headroom when the artifact still fits below the cap', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([localConfig]),
    });
    mockSubscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
      subscriptionTier: 'STARTER',
      extraStorageGb: 0,
    });
    mockFileRepository.getStorageBytes.mockResolvedValue(
      1024 * 1024 * 1024 - 32 * 1024
    );
    const service = makeStorageService(repo);

    await expect(
      service.hasHostedStorageHeadroom('org-1', 16 * 1024)
    ).resolves.toBe(true);
  });

  it('reports headroom on self-host without reading the storage meter', async () => {
    delete process.env.STRIPE_PUBLISHABLE_KEY;
    mockFileRepository.getStorageBytes.mockClear();
    const repo = makeRepo();
    const service = makeStorageService(repo);

    await expect(service.hasHostedStorageHeadroom('org-1', 16 * 1024)).resolves.toBe(true);
    expect(mockFileRepository.getStorageBytes).not.toHaveBeenCalled();
  });

  it('fails open when the storage meter fails unexpectedly', async () => {
    const service = makeStorageService(makeRepo());
    vi.spyOn(service, 'assertWithinQuota').mockRejectedValue(new Error('meter down'));

    await expect(service.hasHostedStorageHeadroom('org-1')).resolves.toBe(true);
  });

  // F2: a mounted non-LOCAL provider only waives the hosted meter when the
  // plan entitles the org to BYO storage (TEAM/AGENCY) — a STARTER mount is metered.
  it('meters a STARTER org even when a non-LOCAL provider is mounted', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const repo = makeRepo({
      findMountedByOrg: vi
        .fn()
        .mockResolvedValue([{ type: StorageProviderType.S3 }]),
    });
    mockSubscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
      subscriptionTier: 'STARTER',
      extraStorageGb: 0,
    });
    mockFileRepository.getStorageBytes.mockResolvedValue(2 * 1024 * 1024 * 1024);
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    await expect(service.assertWithinQuota('org-1', 100)).rejects.toMatchObject({
      status: 402,
    });
    expect(mockFileRepository.getStorageBytes).toHaveBeenCalled();
  });

  it('does not waive the hosted meter for a platform write when a non-LOCAL provider is mounted', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const repo = makeRepo({
      findMountedByOrg: vi
        .fn()
        .mockResolvedValue([{ type: StorageProviderType.S3 }]),
    });
    mockSubscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
      subscriptionTier: 'TEAM',
      extraStorageGb: 0,
    });
    mockFileRepository.getStorageBytes.mockResolvedValue(200 * 1024 * 1024 * 1024);
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    await expect(
      service.assertWithinQuota('org-1', 1024 * 1024 * 1024)
    ).rejects.toMatchObject({ status: 402 });
    expect(mockFileRepository.getStorageBytes).toHaveBeenCalled();
  });

  it('waives the hosted meter for a write destined to a mounted BYO config on an entitled plan', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue({
        id: 's3-1',
        organizationId: 'org-1',
        type: StorageProviderType.S3,
        mounted: true,
      }),
    });
    mockSubscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
      subscriptionTier: 'TEAM',
      extraStorageGb: 0,
    });
    mockFileRepository.getStorageBytes.mockResolvedValue(200 * 1024 * 1024 * 1024);
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    await expect(
      service.assertWithinQuota('org-1', 1024 * 1024 * 1024, 's3-1')
    ).resolves.toBeUndefined();
    expect(mockFileRepository.getStorageBytes).not.toHaveBeenCalled();
  });
});

describe('StorageService — migration verify-before-delete (#48/#51)', () => {
  const source = {
    id: 'src',
    organizationId: 'org-1',
    type: StorageProviderType.S3,
    version: 'v1',
    name: 'S3',
    credentials: 'enc:{}',
    region: 'us-east-1',
    bucket: 'src-bucket',
    endpoint: null,
    publicUrl: null,
  };
  const target = {
    id: 'tgt',
    organizationId: 'org-1',
    type: StorageProviderType.LOCAL,
    version: 'v1',
    name: 'Local',
    credentials: null,
    region: null,
    bucket: null,
    endpoint: null,
    publicUrl: null,
  };

  function repoForMigrate(page: any[]) {
    return makeRepo({
      findById: vi
        .fn()
        .mockImplementation((_orgId: string, id: string) =>
          Promise.resolve(id === 'src' ? source : target)
        ),
      findByOrg: vi.fn().mockResolvedValue([source, target]),
      findSourceMediaPage: vi.fn().mockResolvedValue(page),
    });
  }

  function makeGuardFileRepository(
    rows: Array<{
      id: string;
      organizationId: string;
      path?: string | null;
      thumbnail?: string | null;
      metadata?: unknown;
      storageProviderId?: string | null;
      storageConfig?: {
        type?: string | null;
        bucket?: string | null;
        endpoint?: string | null;
        publicUrl?: string | null;
        region?: string | null;
      } | null;
    }>
  ) {
    const model = {
      file: {
        findFirst: vi.fn(async (args: any) => {
          const where = args?.where ?? {};
          if (where.NOT) return null;
          if (!where.OR) return undefined;
          const excludeId = where.id?.not;
          const identityKeys = new Set<string>();
          const rawPaths = new Set<string>();
          for (const clause of where.OR as any[]) {
            if (clause?.storageIdentityKeys?.hasSome) {
              for (const key of clause.storageIdentityKeys.hasSome) {
                identityKeys.add(key);
              }
            }
            const values = [
              ...(Array.isArray(clause?.path?.in) ? clause.path.in : []),
              ...(Array.isArray(clause?.thumbnail?.in)
                ? clause.thumbnail.in
                : []),
              ...(clause?.metadata?.path?.[0] === 'generatedPosterUrl' &&
              typeof clause.metadata.equals === 'string'
                ? [clause.metadata.equals]
                : []),
            ];
            for (const value of values) rawPaths.add(value);
          }
          const match = rows.find((row) => {
            if (row.id === excludeId) return false;
            const poster = generatedPosterUrlFromMetadata(row.metadata);
            const references = [row.path, row.thumbnail, poster].filter(
              (value): value is string =>
                typeof value === 'string' && !!value
            );
            if (references.some((reference) => rawPaths.has(reference))) {
              return true;
            }
            const keys = storedFileStorageIdentityKeys(
              row.organizationId,
              row.path,
              row.thumbnail,
              poster,
              {
                ...(row.storageProviderId
                  ? { storageProviderId: row.storageProviderId }
                  : {}),
                ...(row.storageConfig !== undefined
                  ? { storageConfig: row.storageConfig }
                  : {}),
              }
            );
            return keys.some((key) => identityKeys.has(key));
          });
          return match ? { id: match.id } : null;
        }),
      },
    };
    return new FileRepository({ model } as any, { model } as any);
  }

  it('rejects a same-provider migration as a 400 before lookup', async () => {
    const repo = repoForMigrate([]);
    const service = makeStorageService(repo);

    await expect(service.migrate('src', 'src', 'org-1')).rejects.toMatchObject({
      status: 400,
    });
    expect(repo.findById).not.toHaveBeenCalled();
  });

  it('deletes the source only after the target is verified', async () => {
    const repo = repoForMigrate([
      { id: 'm1', name: 'a.png', path: 'p1', type: 'image', fileSize: 10 },
    ]);
    const auditService = { create: vi.fn() } as unknown as AuditService;
    adapterMock.readFile
      .mockResolvedValueOnce(Buffer.alloc(10)) // source read
      .mockResolvedValueOnce(Buffer.alloc(10)); // target verify
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    const service = makeStorageService(repo, auditService);

    const res = await service.migrate('src', 'tgt', 'org-1');

    expect(res.migrated).toBe(1);
    expect(res.failed).toBe(0);
    expect(res.done).toBe(true);
    expect(repo.updateMediaLocation).toHaveBeenCalledWith('org-1', 'm1', 'new-path', null, null);
    expect(mockFileRepository.findReferencedStoragePaths).toHaveBeenCalledWith(
      'org-1',
      'm1',
      ['p1'],
      expect.objectContaining({ pathIdentities: expect.any(Map) })
    );
    const pathIdentities =
      mockFileRepository.findReferencedStoragePaths.mock.calls[0][3]
        .pathIdentities;
    expect(pathIdentities.get('p1')).toEqual({
      flatKey: true,
      storageProviderId: 'src',
      storageConfig: {
        type: source.type,
        bucket: source.bucket,
        endpoint: source.endpoint,
        publicUrl: source.publicUrl,
        region: source.region,
      },
    });
    expect(adapterMock.removeFile).toHaveBeenCalledWith('p1');
  });

  it('keeps a cross-organization flat-key alias from another origin using source metadata', async () => {
    const endpoint = 'https://acct.r2.cloudflarestorage.com';
    const sourcePath = `${endpoint}/shared-bucket/dir-a/shared.png`;
    const foreignPath = `${endpoint}/shared-bucket/dir-b/shared.png`;
    const sharedConfig = {
      type: StorageProviderType.S3,
      bucket: 'shared-bucket',
      endpoint,
      publicUrl: null,
      region: null,
    };
    const sourceWithSharedBucket = {
      ...source,
      bucket: 'shared-bucket',
      endpoint,
    };
    const repo = makeRepo({
      findById: vi.fn().mockImplementation((_orgId: string, id: string) =>
        Promise.resolve(id === 'src' ? sourceWithSharedBucket : target)
      ),
      findByOrg: vi.fn().mockResolvedValue([sourceWithSharedBucket, target]),
      findSourceMediaPage: vi.fn().mockResolvedValue([
        {
          id: 'm1',
          name: 'shared.png',
          path: sourcePath,
          type: 'image',
          fileSize: 10,
          storageProviderId: 'src',
        },
      ]),
    });
    adapterMock.readFile
      .mockResolvedValueOnce(Buffer.alloc(10))
      .mockResolvedValueOnce(Buffer.alloc(10));
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    const guardRepo = makeGuardFileRepository([
      {
        id: 'foreign-row',
        organizationId: 'org-2',
        path: foreignPath,
        storageProviderId: 'Q2',
        storageConfig: sharedConfig,
      },
    ]);
    const service = makeStorageService(
      repo,
      undefined,
      undefined,
      undefined,
      guardRepo
    );

    const res = await service.migrate('src', 'tgt', 'org-1');

    expect(res.migrated).toBe(1);
    expect(res.failed).toBe(0);
    expect(adapterMock.removeFile).not.toHaveBeenCalledWith(sourcePath);
  });

  it('preserves the source object when source identity metadata cannot be resolved', async () => {
    const s3Target = {
      ...target,
      type: StorageProviderType.S3,
      name: 'Target S3',
      credentials: 'enc:{}',
      region: 'us-east-1',
      bucket: 'tgt-bucket',
    };
    const repo = makeRepo({
      findById: vi.fn().mockImplementation((_orgId: string, id: string) =>
        Promise.resolve(id === 'src' ? source : s3Target)
      ),
      findByOrg: vi.fn().mockRejectedValue(new Error('metadata unavailable')),
      findSourceMediaPage: vi.fn().mockResolvedValue([
        { id: 'm1', name: 'a.png', path: 'p1', type: 'image', fileSize: 10 },
      ]),
      findMountFolder: vi.fn().mockResolvedValue({ id: 'target-folder' }),
    });
    adapterMock.readFile
      .mockResolvedValueOnce(Buffer.alloc(10))
      .mockResolvedValueOnce(Buffer.alloc(10));
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    const service = makeStorageService(repo);

    const res = await service.migrate('src', 'tgt', 'org-1');

    expect(res.migrated).toBe(1);
    expect(res.failed).toBe(0);
    expect(repo.updateMediaLocation).toHaveBeenCalledWith(
      'org-1',
      'm1',
      'new-path',
      'target-folder',
      'tgt'
    );
    expect(mockFileRepository.findReferencedStoragePaths).not.toHaveBeenCalled();
    expect(adapterMock.removeFile).not.toHaveBeenCalledWith('p1');
  });

  it('preserves the source object when source identity metadata is missing', async () => {
    const s3Target = {
      ...target,
      type: StorageProviderType.S3,
      name: 'Target S3',
      credentials: 'enc:{}',
      region: 'us-east-1',
      bucket: 'tgt-bucket',
    };
    const repo = makeRepo({
      findById: vi.fn().mockImplementation((_orgId: string, id: string) =>
        Promise.resolve(id === 'src' ? source : s3Target)
      ),
      findByOrg: vi.fn().mockResolvedValue([]),
      findSourceMediaPage: vi.fn().mockResolvedValue([
        { id: 'm1', name: 'a.png', path: 'p1', type: 'image', fileSize: 10 },
      ]),
      findMountFolder: vi.fn().mockResolvedValue({ id: 'target-folder' }),
    });
    adapterMock.readFile
      .mockResolvedValueOnce(Buffer.alloc(10))
      .mockResolvedValueOnce(Buffer.alloc(10));
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    const service = makeStorageService(repo);

    const res = await service.migrate('src', 'tgt', 'org-1');

    expect(res.migrated).toBe(1);
    expect(res.failed).toBe(0);
    expect(repo.updateMediaLocation).toHaveBeenCalledWith(
      'org-1',
      'm1',
      'new-path',
      'target-folder',
      'tgt'
    );
    expect(mockFileRepository.findReferencedStoragePaths).not.toHaveBeenCalled();
    expect(adapterMock.removeFile).not.toHaveBeenCalledWith('p1');
  });

  it('preserves a source object still referenced by another row in the same org', async () => {
    const repo = repoForMigrate([
      { id: 'm1', name: 'a.png', path: 'p1', type: 'image', fileSize: 10 },
    ]);
    mockFileRepository.findReferencedStoragePaths.mockResolvedValueOnce({
      referencedPaths: new Set(['p1']),
      guard: null,
    });
    adapterMock.readFile
      .mockResolvedValueOnce(Buffer.alloc(10))
      .mockResolvedValueOnce(Buffer.alloc(10));
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    const service = makeStorageService(repo);

    const res = await service.migrate('src', 'tgt', 'org-1');

    expect(res.migrated).toBe(1);
    expect(res.failed).toBe(0);
    expect(repo.updateMediaLocation).toHaveBeenCalledWith('org-1', 'm1', 'new-path', null, null);
    expect(mockFileRepository.findReferencedStoragePaths).toHaveBeenCalledWith(
      'org-1',
      'm1',
      ['p1'],
      expect.objectContaining({ pathIdentities: expect.any(Map) })
    );
    expect(adapterMock.removeFile).not.toHaveBeenCalledWith('p1');
  });

  it('preserves a source object shared with another organization in the bucket', async () => {
    const repo = repoForMigrate([
      { id: 'm1', name: 'a.png', path: 'p1', type: 'image', fileSize: 10 },
    ]);
    mockFileRepository.findReferencedStoragePaths.mockResolvedValueOnce({
      referencedPaths: new Set(['p1']),
      guard: null,
    });
    adapterMock.readFile
      .mockResolvedValueOnce(Buffer.alloc(10))
      .mockResolvedValueOnce(Buffer.alloc(10));
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    const service = makeStorageService(repo);

    const res = await service.migrate('src', 'tgt', 'org-1');

    expect(res.migrated).toBe(1);
    expect(res.failed).toBe(0);
    expect(adapterMock.removeFile).not.toHaveBeenCalledWith('p1');
  });

  it('preserves the source object while the global reference guard is unresolved', async () => {
    const repo = repoForMigrate([
      { id: 'm1', name: 'a.png', path: 'p1', type: 'image', fileSize: 10 },
    ]);
    mockFileRepository.findReferencedStoragePaths.mockResolvedValueOnce({
      referencedPaths: new Set<string>(),
      guard: { fileId: 'legacy-row', reason: 'stale-identity' },
    });
    adapterMock.readFile
      .mockResolvedValueOnce(Buffer.alloc(10))
      .mockResolvedValueOnce(Buffer.alloc(10));
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    const service = makeStorageService(repo);

    const res = await service.migrate('src', 'tgt', 'org-1');

    expect(res.migrated).toBe(1);
    expect(res.failed).toBe(0);
    expect(adapterMock.removeFile).not.toHaveBeenCalledWith('p1');
  });

  it('preserves the source object when the reference check fails', async () => {
    const repo = repoForMigrate([
      { id: 'm1', name: 'a.png', path: 'p1', type: 'image', fileSize: 10 },
    ]);
    mockFileRepository.findReferencedStoragePaths.mockRejectedValueOnce(
      new Error('reference lookup unavailable')
    );
    adapterMock.readFile
      .mockResolvedValueOnce(Buffer.alloc(10))
      .mockResolvedValueOnce(Buffer.alloc(10));
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    const service = makeStorageService(repo);

    const res = await service.migrate('src', 'tgt', 'org-1');

    expect(res.migrated).toBe(1);
    expect(res.failed).toBe(0);
    expect(adapterMock.removeFile).not.toHaveBeenCalledWith('p1');
  });

  it('passes the stored document MIME rather than the File.type category', async () => {
    const repo = repoForMigrate([
      {
        id: 'm1',
        name: 'a1b2.md',
        originalName: 'notes.md',
        path: 'p1',
        type: 'document',
        fileSize: 9,
        metadata: { mimeType: 'application/octet-stream' },
      },
    ]);
    adapterMock.readFile
      .mockResolvedValueOnce(Buffer.from('# Title\n'))
      .mockResolvedValueOnce(Buffer.from('# Title\n'));
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    const res = await service.migrate('src', 'tgt', 'org-1');

    expect(res.migrated).toBe(1);
    expect(adapterMock.writeBuffer).toHaveBeenCalledWith(
      Buffer.from('# Title\n'),
      'text/markdown'
    );
  });

  it('keeps the source when target verification fails (size mismatch)', async () => {
    const repo = repoForMigrate([
      { id: 'm1', name: 'a.png', path: 'p1', type: 'image', fileSize: 10 },
    ]);
    adapterMock.readFile
      .mockResolvedValueOnce(Buffer.alloc(10)) // source read
      .mockResolvedValueOnce(Buffer.alloc(5)); // target verify — corrupt
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    const res = await service.migrate('src', 'tgt', 'org-1');

    expect(res.migrated).toBe(0);
    expect(res.failed).toBe(1);
    // The corrupt target copy is removed; the source is retained.
    expect(adapterMock.removeFile).toHaveBeenCalledTimes(1);
    expect(adapterMock.removeFile).toHaveBeenCalledWith('new-path');
    expect(adapterMock.removeFile).not.toHaveBeenCalledWith('p1');
    expect(repo.updateMediaLocation).not.toHaveBeenCalled();
  });

  it('removes the untracked target when the DB repoint fails', async () => {
    const repo = repoForMigrate([
      { id: 'm1', name: 'a.png', path: 'p1', type: 'image', fileSize: 10 },
    ]);
    repo.updateMediaLocation.mockRejectedValue(new Error('database unavailable'));
    adapterMock.readFile
      .mockResolvedValueOnce(Buffer.alloc(10)) // source read
      .mockResolvedValueOnce(Buffer.alloc(10)); // target verify
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    const res = await service.migrate('src', 'tgt', 'org-1');

    expect(res.migrated).toBe(0);
    expect(res.failed).toBe(1);
    expect(res.errors[0]).toContain('database unavailable');
    // The written target is cleaned up and the source is still tracked.
    expect(adapterMock.removeFile).toHaveBeenCalledTimes(1);
    expect(adapterMock.removeFile).toHaveBeenCalledWith('new-path');
    expect(adapterMock.removeFile).not.toHaveBeenCalledWith('p1');
  });

  it('preserves a committed destination when the repoint throws after commit', async () => {
    const repo = repoForMigrate([
      { id: 'm1', name: 'a.png', path: 'p1', type: 'image', fileSize: 10 },
    ]);
    repo.updateMediaLocation.mockRejectedValue(new Error('response lost'));
    repo.findMediaLocation.mockResolvedValue({ path: 'new-path' });
    adapterMock.readFile
      .mockResolvedValueOnce(Buffer.alloc(10)) // source read
      .mockResolvedValueOnce(Buffer.alloc(10)); // target verify
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    const res = await service.migrate('src', 'tgt', 'org-1');

    expect(res.migrated).toBe(1);
    expect(res.failed).toBe(0);
    expect(repo.findMediaLocation).toHaveBeenCalledWith('org-1', 'm1');
    // The destination is tracked by the committed row; only the source is removed.
    expect(adapterMock.removeFile).toHaveBeenCalledTimes(1);
    expect(adapterMock.removeFile).toHaveBeenCalledWith('p1');
    expect(adapterMock.removeFile).not.toHaveBeenCalledWith('new-path');
  });

  it('preserves the destination when the repoint fails and the reread also fails', async () => {
    const repo = repoForMigrate([
      { id: 'm1', name: 'a.png', path: 'p1', type: 'image', fileSize: 10 },
    ]);
    repo.updateMediaLocation.mockRejectedValue(new Error('database unavailable'));
    repo.findMediaLocation.mockRejectedValue(new Error('read timeout'));
    adapterMock.readFile
      .mockResolvedValueOnce(Buffer.alloc(10)) // source read
      .mockResolvedValueOnce(Buffer.alloc(10)); // target verify
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    const res = await service.migrate('src', 'tgt', 'org-1');

    expect(res.migrated).toBe(0);
    expect(res.failed).toBe(1);
    expect(res.errors[0]).toContain('database unavailable');
    // Tracing state is unknown: preserve both copies for reconciliation.
    expect(adapterMock.removeFile).not.toHaveBeenCalled();
  });

  it('counts a repointed item as migrated when source cleanup fails', async () => {
    const repo = repoForMigrate([
      { id: 'm1', name: 'a.png', path: 'p1', type: 'image', fileSize: 10 },
    ]);
    adapterMock.readFile
      .mockResolvedValueOnce(Buffer.alloc(10)) // source read
      .mockResolvedValueOnce(Buffer.alloc(10)); // target verify
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    adapterMock.removeFile.mockRejectedValue(new Error('delete denied'));
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    const res = await service.migrate('src', 'tgt', 'org-1');

    expect(res.migrated).toBe(1);
    expect(res.failed).toBe(0);
    expect(res.errors).toEqual([]);
    expect(repo.updateMediaLocation).toHaveBeenCalledWith(
      'org-1',
      'm1',
      'new-path',
      null,
      null
    );
    expect(adapterMock.removeFile).toHaveBeenCalledWith('p1');
  });

  it('does not mask the original failure when target cleanup fails', async () => {
    const repo = repoForMigrate([
      { id: 'm1', name: 'a.png', path: 'p1', type: 'image', fileSize: 10 },
    ]);
    adapterMock.readFile
      .mockResolvedValueOnce(Buffer.alloc(10)) // source read
      .mockResolvedValueOnce(Buffer.alloc(5)); // target verify — corrupt
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    adapterMock.removeFile.mockRejectedValue(new Error('delete denied'));
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    const res = await service.migrate('src', 'tgt', 'org-1');

    expect(res.migrated).toBe(0);
    expect(res.failed).toBe(1);
    expect(res.errors[0]).toContain('Target verification failed');
    expect(repo.updateMediaLocation).not.toHaveBeenCalled();
  });

  it('reports a continuation cursor when a full page remains', async () => {
    const repo = repoForMigrate([
      { id: 'm1', name: 'a.png', path: 'p1', type: 'image', fileSize: 10 },
    ]);
    adapterMock.readFile
      .mockResolvedValueOnce(Buffer.alloc(10))
      .mockResolvedValueOnce(Buffer.alloc(10));
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    const res = await service.migrate('src', 'tgt', 'org-1', undefined, 1);

    expect(res.done).toBe(false);
    expect(res.nextCursor).toBe('m1');
  });

  // KAN-1244: a descendant folder with no direct storageProviderId inherits its
  // mount root at runtime. Migration selects those rows by File provenance, so a
  // page can contain files outside the mount root's immediate folder; every page
  // must be drained before `done` and each moved row stamped with the destination.
  it('migrates descendant-folder files across pages before reporting done', async () => {
    const cloudTarget = {
      ...target,
      id: 'tgt-cloud',
      name: 'Target S3',
      type: StorageProviderType.S3,
      credentials: 'enc:{}',
      region: 'us-east-1',
      bucket: 'tgt-bucket',
    };
    const pages = [
      [{ id: 'm1', name: 'root.png', path: 'p1', type: 'image', fileSize: 10 }],
      [{ id: 'm2', name: 'nested.png', path: 'p2', type: 'image', fileSize: 10 }],
      [] as any[],
    ];
    const repo = makeRepo({
      findById: vi.fn().mockImplementation((_orgId: string, id: string) =>
        Promise.resolve(id === 'src' ? source : cloudTarget)
      ),
      findByOrg: vi.fn().mockResolvedValue([source, cloudTarget]),
      findSourceMediaPage: vi
        .fn()
        .mockImplementation(() => Promise.resolve(pages.shift())),
      findMountFolder: vi.fn().mockResolvedValue({ id: 'target-folder' }),
    });
    adapterMock.readFile.mockResolvedValue(Buffer.alloc(10));
    adapterMock.writeBuffer
      .mockResolvedValueOnce('new-p1')
      .mockResolvedValueOnce('new-p2');
    const service = makeStorageService(repo);

    const first = await service.migrate('src', 'tgt-cloud', 'org-1', undefined, 1);
    expect(first).toMatchObject({ migrated: 1, done: false, nextCursor: 'm1' });

    const second = await service.migrate(
      'src',
      'tgt-cloud',
      'org-1',
      first.nextCursor,
      1
    );
    expect(second).toMatchObject({ migrated: 1, done: false, nextCursor: 'm2' });

    const last = await service.migrate(
      'src',
      'tgt-cloud',
      'org-1',
      second.nextCursor,
      1
    );
    expect(last).toMatchObject({ migrated: 0, done: true });

    expect(repo.findSourceMediaPage).toHaveBeenNthCalledWith(
      1,
      'org-1',
      source,
      undefined,
      1
    );
    expect(repo.findSourceMediaPage).toHaveBeenNthCalledWith(
      2,
      'org-1',
      source,
      'm1',
      1
    );
    expect(repo.findSourceMediaPage).toHaveBeenNthCalledWith(
      3,
      'org-1',
      source,
      'm2',
      1
    );
    expect(repo.updateMediaLocation).toHaveBeenNthCalledWith(
      1,
      'org-1',
      'm1',
      'new-p1',
      'target-folder',
      'tgt-cloud'
    );
    expect(repo.updateMediaLocation).toHaveBeenNthCalledWith(
      2,
      'org-1',
      'm2',
      'new-p2',
      'target-folder',
      'tgt-cloud'
    );
  });

  // KAN-2276: trashed rows still hold bytes on the source and count toward
  // deleteConfig's countFilesByProvider. Migrating them preserves deletedAt,
  // stamps the destination folder/provenance, and unblocks source deletion.
  it('migrates trashed rows without clearing deletedAt and unblocks deleting the source', async () => {
    const deletedAt = new Date('2026-01-01T00:00:00Z');
    const cloudSource = { ...source, mounted: false };
    const cloudTarget = {
      ...target,
      id: 'tgt-cloud',
      name: 'Target S3',
      type: StorageProviderType.S3,
      credentials: 'enc:{}',
      region: 'us-east-1',
      bucket: 'tgt-bucket',
    };
    const rows = [
      {
        id: 'trash-1',
        name: 'trashed.png',
        path: 'old-path',
        type: 'image',
        fileSize: 10,
        deletedAt,
        folderId: 'source-folder',
        storageProviderId: 'src',
      },
    ];
    const repo = makeRepo({
      findById: vi.fn().mockImplementation((_orgId: string, id: string) =>
        Promise.resolve(
          id === cloudSource.id
            ? cloudSource
            : id === cloudTarget.id
              ? cloudTarget
              : undefined
        )
      ),
      findByOrg: vi.fn().mockResolvedValue([cloudSource, cloudTarget]),
      findSourceMediaPage: vi.fn().mockImplementation(
        (_orgId: string, sourceConfig: { id: string }) =>
          Promise.resolve(
            rows.filter(
              (row) => row.storageProviderId === sourceConfig.id
            )
          )
      ),
      findMountFolder: vi.fn().mockResolvedValue({ id: 'target-folder' }),
      updateMediaLocation: vi
        .fn()
        .mockImplementation(
          (
            _orgId: string,
            id: string,
            path: string,
            folderId: string | null,
            storageProviderId: string | null
          ) => {
            const row = rows.find((candidate) => candidate.id === id);
            Object.assign(row!, { path, folderId, storageProviderId });
            return Promise.resolve(row);
          }
        ),
      countFilesByProvider: vi
        .fn()
        .mockImplementation(
          (_orgId: string, providerId: string) =>
            Promise.resolve(
              rows.filter(
                (row) => row.storageProviderId === providerId
              ).length
            )
        ),
      delete: vi.fn().mockResolvedValue(cloudSource),
    });
    adapterMock.readFile.mockResolvedValue(Buffer.alloc(10));
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    adapterMock.removeFile.mockResolvedValue(undefined);
    const service = makeStorageService(repo);

    const res = await service.migrate('src', 'tgt-cloud', 'org-1');

    expect(res).toMatchObject({ migrated: 1, failed: 0, done: true });
    expect(repo.updateMediaLocation).toHaveBeenCalledWith(
      'org-1',
      'trash-1',
      'new-path',
      'target-folder',
      'tgt-cloud'
    );
    expect(rows[0]).toMatchObject({
      deletedAt,
      path: 'new-path',
      folderId: 'target-folder',
      storageProviderId: 'tgt-cloud',
    });
    expect(repo.updateMediaLocation.mock.calls[0]).toHaveLength(5);
    expect(await repo.countFilesByProvider('org-1', 'src')).toBe(0);

    await expect(service.deleteConfig('src', 'org-1')).resolves.toEqual(
      cloudSource
    );
    expect(repo.delete).toHaveBeenCalledWith('org-1', 'src');
  });
  it('migrates every file across 25-file batch boundaries', async () => {
    const files = Array.from({ length: 60 }, (_, index) => ({
      id: `m-${String(index).padStart(3, '0')}`,
      name: `file-${index}.png`,
      path: `p-${index}`,
      type: 'image',
      fileSize: 10,
    }));
    let remaining = files;
    const repo = makeRepo({
      findById: vi.fn().mockImplementation((id: string) =>
        Promise.resolve(id === 'src' ? source : target)
      ),
      findByOrg: vi.fn().mockResolvedValue([source, target]),
      findSourceMediaPage: vi.fn().mockImplementation(
        (_orgId, _source, cursor: string | undefined, limit: number) =>
          Promise.resolve(
            remaining
              .filter((file) => !cursor || file.id > cursor)
              .slice(0, limit)
          )
      ),
      updateMediaLocation: vi.fn().mockImplementation((_orgId, id: string) => {
        remaining = remaining.filter((file) => file.id !== id);
        return Promise.resolve({});
      }),
    });
    adapterMock.readFile.mockResolvedValue(Buffer.alloc(10));
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    adapterMock.removeFile.mockResolvedValue(undefined);
    const service = makeStorageService(repo);

    let cursor: string | undefined;
    let migrated = 0;
    let done = false;
    for (let calls = 0; calls < 10; calls++) {
      const res = await service.migrate('src', 'tgt', 'org-1', cursor, 25);
      migrated += res.migrated;
      expect(res.failed).toBe(0);
      if (res.done) {
        done = true;
        break;
      }
      cursor = res.nextCursor;
      expect(cursor).toBeDefined();
    }

    expect(done).toBe(true);
    expect(migrated).toBe(60);
    expect(remaining).toHaveLength(0);
    expect(repo.findSourceMediaPage).toHaveBeenCalledTimes(3);
  });

  it('does not loop forever when a file cannot be migrated', async () => {
    const files = Array.from({ length: 5 }, (_, index) => ({
      id: `m-${String(index).padStart(3, '0')}`,
      name: `file-${index}.png`,
      path: `p-${index}`,
      type: 'image',
      fileSize: 10,
    }));
    let remaining = files;
    const repo = makeRepo({
      findById: vi.fn().mockImplementation((id: string) =>
        Promise.resolve(id === 'src' ? source : target)
      ),
      findByOrg: vi.fn().mockResolvedValue([source, target]),
      findSourceMediaPage: vi.fn().mockImplementation(
        (_orgId, _source, cursor: string | undefined, limit: number) =>
          Promise.resolve(
            remaining
              .filter((file) => !cursor || file.id > cursor)
              .slice(0, limit)
          )
      ),
      updateMediaLocation: vi.fn().mockImplementation((_orgId, id: string) => {
        remaining = remaining.filter((file) => file.id !== id);
        return Promise.resolve({});
      }),
    });
    adapterMock.readFile.mockImplementation((path: string) =>
      path === 'p-2'
        ? Promise.reject(new Error('source read failed'))
        : Promise.resolve(Buffer.alloc(10))
    );
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    adapterMock.removeFile.mockResolvedValue(undefined);
    const service = makeStorageService(repo);

    let cursor: string | undefined;
    let migrated = 0;
    let failed = 0;
    let done = false;
    for (let calls = 0; calls < 10; calls++) {
      const res = await service.migrate('src', 'tgt', 'org-1', cursor, 2);
      migrated += res.migrated;
      failed += res.failed;
      if (res.done) {
        done = true;
        break;
      }
      cursor = res.nextCursor;
    }

    expect(done).toBe(true);
    expect(migrated).toBe(4);
    expect(failed).toBe(1);
    expect(remaining.map((file) => file.id)).toEqual(['m-002']);
  });
  it('rejects migrating a provider onto itself', async () => {
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(makeRepo(), auditService);
    await expect(service.migrate('x', 'x', 'org-1')).rejects.toThrow(
      'must be different'
    );
  });
});

describe('StorageService — migration destination quota (KAN-1176)', () => {
  const source = {
    id: 'src',
    organizationId: 'org-1',
    type: StorageProviderType.S3,
    version: 'v1',
    name: 'S3 source',
    credentials: 'enc:{}',
    region: 'us-east-1',
    bucket: 'src-bucket',
    endpoint: null,
    publicUrl: null,
    quotaBytes: null,
  };
  const byoTarget = {
    id: 'tgt',
    organizationId: 'org-1',
    type: StorageProviderType.S3,
    version: 'v1',
    name: 'S3 target',
    credentials: 'enc:{}',
    region: 'us-east-1',
    bucket: 'tgt-bucket',
    endpoint: null,
    publicUrl: null,
    quotaBytes: BigInt(10),
  };
  const localTarget = {
    id: 'local-tgt',
    organizationId: 'org-1',
    type: StorageProviderType.LOCAL,
    version: 'v1',
    name: 'Local target',
    credentials: null,
    region: null,
    bucket: null,
    endpoint: null,
    publicUrl: null,
    quotaBytes: null,
  };

  const originalStripe = process.env.STRIPE_PUBLISHABLE_KEY;

  const page = [
    { id: 'm1', name: 'a.png', path: 'p1', type: 'image', fileSize: 10 },
  ];

  function repoFor(target: any = byoTarget) {
    return makeRepo({
      findById: vi.fn().mockImplementation((id: string) =>
        Promise.resolve(id === 'src' ? source : target)
      ),
      findByOrg: vi.fn().mockResolvedValue([source, target]),
      findSourceMediaPage: vi.fn().mockResolvedValue(page),
      findMountFolder: vi.fn().mockResolvedValue({ id: 'mount-folder' }),
    });
  }

  afterEach(() => {
    delete (adapterMock as any).type;
    mockFileRepository.getStorageBytes.mockReset();
    mockFileRepository.getStorageBytes.mockResolvedValue(0);
    if (originalStripe === undefined) delete process.env.STRIPE_PUBLISHABLE_KEY;
    else process.env.STRIPE_PUBLISHABLE_KEY = originalStripe;
  });

  it('rejects a file that would exceed the destination BYO provider quota before writing', async () => {
    (adapterMock as any).type = StorageProviderType.S3;
    adapterMock.readFile
      .mockResolvedValueOnce(Buffer.alloc(10)) // source read
      .mockResolvedValueOnce(Buffer.alloc(10)); // target verify
    adapterMock.getUsageBytes.mockResolvedValue(BigInt(10));
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    const repo = repoFor();
    const service = makeStorageService(repo);

    const res = await service.migrate('src', 'tgt', 'org-1');

    expect(res.migrated).toBe(0);
    expect(res.failed).toBe(1);
    expect(res.errors[0]).toContain('Storage quota exceeded');
    expect(adapterMock.writeBuffer).not.toHaveBeenCalled();
    expect(repo.updateMediaLocation).not.toHaveBeenCalled();
    expect(adapterMock.removeFile).not.toHaveBeenCalled();
  });

  it('migrates a file that fits within the destination BYO provider quota', async () => {
    (adapterMock as any).type = StorageProviderType.S3;
    adapterMock.readFile
      .mockResolvedValueOnce(Buffer.alloc(10)) // source read
      .mockResolvedValueOnce(Buffer.alloc(10)); // target verify
    adapterMock.getUsageBytes.mockResolvedValue(BigInt(10));
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    const repo = repoFor({ ...byoTarget, quotaBytes: BigInt(100) });
    const service = makeStorageService(repo);

    const res = await service.migrate('src', 'tgt', 'org-1');

    expect(res.migrated).toBe(1);
    expect(res.failed).toBe(0);
    expect(repo.updateMediaLocation).toHaveBeenCalledWith(
      'org-1',
      'm1',
      'new-path',
      'mount-folder',
      'tgt'
    );
  });

  it('applies the hosted quota when the destination is Postmill Storage', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    (adapterMock as any).type = StorageProviderType.LOCAL;
    adapterMock.readFile
      .mockResolvedValueOnce(Buffer.alloc(10)) // source read
      .mockResolvedValueOnce(Buffer.alloc(10)); // target verify
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    mockSubscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
      subscriptionTier: 'STARTER',
      extraStorageGb: 0,
    });
    mockFileRepository.getStorageBytes.mockResolvedValue(
      2 * 1024 * 1024 * 1024
    );
    const repo = makeRepo({
      findById: vi.fn().mockImplementation((id: string) =>
        Promise.resolve(id === 'src' ? source : localTarget)
      ),
      findByOrg: vi.fn().mockResolvedValue([source, localTarget]),
      findSourceMediaPage: vi.fn().mockResolvedValue(page),
    });
    const service = makeStorageService(repo);

    const res = await service.migrate('src', 'local-tgt', 'org-1');

    expect(res.migrated).toBe(0);
    expect(res.failed).toBe(1);
    expect(res.errors[0]).toContain('Hosted storage limit reached');
    expect(adapterMock.writeBuffer).not.toHaveBeenCalled();
    expect(repo.updateMediaLocation).not.toHaveBeenCalled();
  });

  // #KAN-1900: the File row being migrated is already part of the org's
  // metered total, so its bytes must be discounted before the incoming copy is
  // added — a move that leaves net usage unchanged is not a new write.
  it('does not count the file being migrated twice against the hosted quota', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const gb = 1024 * 1024 * 1024;
    (adapterMock as any).type = StorageProviderType.LOCAL;
    adapterMock.readFile
      .mockResolvedValueOnce(Buffer.alloc(10)) // source read
      .mockResolvedValueOnce(Buffer.alloc(10)); // target verify
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    mockSubscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
      subscriptionTier: 'STARTER',
      extraStorageGb: 0,
    });
    // The org is exactly at its 1 GB cap with the migrating row included, so
    // only the double count would tip the check over.
    mockFileRepository.getStorageBytes.mockImplementation(
      (_org: string, options?: { excludeFileId?: string }) =>
        Promise.resolve(options?.excludeFileId === 'm1' ? gb - 10 : gb)
    );
    const repo = makeRepo({
      findById: vi.fn().mockImplementation((id: string) =>
        Promise.resolve(id === 'src' ? source : localTarget)
      ),
      findByOrg: vi.fn().mockResolvedValue([source, localTarget]),
      findSourceMediaPage: vi.fn().mockResolvedValue(page),
    });
    const service = makeStorageService(repo);

    const res = await service.migrate('src', 'local-tgt', 'org-1');

    expect(mockFileRepository.getStorageBytes).toHaveBeenCalledWith('org-1', {
      excludeFileId: 'm1',
      byoEntitled: false,
    });
    expect(res.migrated).toBe(1);
    expect(res.failed).toBe(0);
    expect(adapterMock.writeBuffer).toHaveBeenCalled();
    expect(repo.updateMediaLocation).toHaveBeenCalled();
  });

  it('still rejects a hosted migration when net usage would exceed the cap', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const gb = 1024 * 1024 * 1024;
    (adapterMock as any).type = StorageProviderType.LOCAL;
    adapterMock.readFile.mockResolvedValue(Buffer.alloc(10));
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    mockSubscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
      subscriptionTier: 'STARTER',
      extraStorageGb: 0,
    });
    // Discounting the migrating row still leaves the org over its cap once the
    // moved file lands on hosted storage.
    mockFileRepository.getStorageBytes.mockImplementation(
      (_org: string, options?: { excludeFileId?: string }) =>
        Promise.resolve(options?.excludeFileId === 'm1' ? gb + 1 : gb + 11)
    );
    const repo = makeRepo({
      findById: vi.fn().mockImplementation((id: string) =>
        Promise.resolve(id === 'src' ? source : localTarget)
      ),
      findByOrg: vi.fn().mockResolvedValue([source, localTarget]),
      findSourceMediaPage: vi.fn().mockResolvedValue(page),
    });
    const service = makeStorageService(repo);

    const res = await service.migrate('src', 'local-tgt', 'org-1');

    expect(res.migrated).toBe(0);
    expect(res.failed).toBe(1);
    expect(res.errors[0]).toContain('Hosted storage limit reached');
    expect(adapterMock.writeBuffer).not.toHaveBeenCalled();
    expect(repo.updateMediaLocation).not.toHaveBeenCalled();
  });
});

describe('StorageService — quota status (#61)', () => {
  it('returns quota status with warning when at 80%+', async () => {
    const repo = makeRepo({
      getStorageUsedByOrg: vi.fn().mockResolvedValue(BigInt(4000000000)),
      getOrgQuota: vi.fn().mockResolvedValue(BigInt(5000000000)),
    });
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    const status = await service.getQuotaStatus('org-1');

    expect(status.usedBytes).toBe(BigInt(4000000000));
    expect(status.percentUsed).toBe(80);
    expect(status.warning).toBe(true);
  });

  it('returns no warning when below 80%', async () => {
    const repo = makeRepo({
      getStorageUsedByOrg: vi.fn().mockResolvedValue(BigInt(2000000000)),
      getOrgQuota: vi.fn().mockResolvedValue(BigInt(5000000000)),
    });
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    const status = await service.getQuotaStatus('org-1');

    expect(status.percentUsed).toBe(40);
    expect(status.warning).toBe(false);
  });
});

describe('StorageService — cloud quota enforcement by config id (#57)', () => {
  const s3Config = {
    id: 's3-1',
    organizationId: 'org-1',
    type: StorageProviderType.S3,
    version: 'v1',
    name: 'S3',
    credentials: 'enc:{}',
    region: 'us-east-1',
    bucket: 'my-bucket',
    endpoint: null,
    publicUrl: null,
    mounted: false,
    quotaBytes: BigInt(150),
  };

  it('throws 413 when the write would exceed the provider quota', async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue(s3Config),
    });
    adapterMock.getUsageBytes.mockResolvedValue(BigInt(100));
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    await expect(
      service.assertWithinProviderQuota(adapterMock, 'org-1', 100, 's3-1'),
    ).rejects.toMatchObject({ status: 413 });

    expect(repo.findById).toHaveBeenCalledWith('org-1', 's3-1');
    expect(adapterMock.getUsageBytes).toHaveBeenCalled();
  });

  it('allows a write that stays within the provider quota', async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue(s3Config),
    });
    adapterMock.getUsageBytes.mockResolvedValue(BigInt(50));
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    await expect(
      service.assertWithinProviderQuota(adapterMock, 'org-1', 50, 's3-1'),
    ).resolves.toBeUndefined();
  });

  it('skips quota check when the config has no quotaBytes', async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue({ ...s3Config, quotaBytes: null }),
    });
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    await expect(
      service.assertWithinProviderQuota(adapterMock, 'org-1', 9999999, 's3-1'),
    ).resolves.toBeUndefined();

    expect(adapterMock.getUsageBytes).not.toHaveBeenCalled();
  });
});

describe('StorageService — usage breakdown (#65)', () => {
  it('returns usage grouped by folder and provider', async () => {
    const repo = makeRepo({
      getUsageByFolder: vi
        .fn()
        .mockResolvedValue([
          { folderId: 'f1', folderName: 'Images', totalBytes: BigInt(1000) },
          { folderId: 'f2', folderName: 'Videos', totalBytes: BigInt(2000) },
        ]),
      getUsageByProvider: vi
        .fn()
        .mockResolvedValue([
          { providerId: 'local', providerName: 'Local', totalBytes: BigInt(2500) },
          { providerId: 's3-1', providerName: 'S3', totalBytes: BigInt(500) },
        ]),
    });
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    const breakdown = await service.getUsageBreakdown('org-1');

    expect(breakdown.byFolder).toHaveLength(2);
    expect(breakdown.byProvider).toHaveLength(2);
    expect(breakdown.byFolder[0].folderName).toBe('Images');
  });
});

describe('StorageService — version pin-on-write', () => {
  it('pins kernel.latestActive version when creating a config', async () => {
    const repo = makeRepo({
      create: vi.fn().mockResolvedValue({ id: 's3-1', version: 'v2' }),
    });
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const resolution = makeResolution({
      resolveWriteVersion: vi.fn().mockReturnValue('v2'),
    });
    const service = makeStorageService(repo, auditService, resolution);

    await service.createConfig('org-1', {
      type: StorageProviderType.S3,
      name: 'My S3',
      credentials: { accessKeyId: 'key', secretAccessKey: 'secret' },
    });

    expect(resolution.resolveWriteVersion).toHaveBeenCalledWith(
      'storage',
      's3',
      undefined,
    );
    expect(repo.create).toHaveBeenCalledWith(
      expect.objectContaining({ version: 'v2' }),
    );
  });

  // 3.6: version resolution now goes through the lifecycle validator — a storage
  // type with NO registered/active kernel module is a clean rejection, not a
  // silent v1 pin (the old `latestActiveVersion(...) ?? 'v1'` fallback is gone).
  // All 13 StorageProviderType values ship registered active modules, so this
  // only fires for a genuinely broken deployment.
  it('propagates the validator rejection when the kernel has no active version', async () => {
    const repo = makeRepo({
      create: vi.fn(),
    });
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const resolution = makeResolution({
      resolveWriteVersion: vi.fn(() => {
        throw new Error('Provider not found: storage/s3');
      }),
    });
    const service = makeStorageService(repo, auditService, resolution);

    await expect(
      service.createConfig('org-1', {
        type: StorageProviderType.S3,
        name: 'My S3',
      }),
    ).rejects.toThrow('Provider not found');
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('uses explicit body.version when provided', async () => {
    const repo = makeRepo({
      create: vi.fn().mockResolvedValue({ id: 's3-1', version: 'v3' }),
    });
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const resolution = makeResolution();
    const service = makeStorageService(repo, auditService, resolution);

    await service.createConfig('org-1', {
      type: StorageProviderType.S3,
      name: 'My S3',
      version: 'v3',
    });

    expect(resolution.resolveWriteVersion).toHaveBeenCalledWith(
      'storage',
      's3',
      'v3',
    );
    expect(repo.create).toHaveBeenCalledWith(
      expect.objectContaining({ version: 'v3' }),
    );
  });
});

describe('StorageService — SSRF policy for tenant storage endpoints (KAN-1239)', () => {
  const s3Row = {
    id: 's3-1',
    organizationId: 'org-1',
    type: StorageProviderType.S3_COMPATIBLE,
    version: 'v1',
    name: 'MinIO',
    credentials: 'enc:{}',
    region: 'us-east-1',
    bucket: 'b',
    endpoint: 'https://minio.example.com',
    publicUrl: 'https://cdn.example.com',
    mounted: false,
  };

  it('rejects a loopback/private endpoint before persisting or testing it', async () => {
    const repo = makeRepo({ create: vi.fn() });
    const service = makeStorageService(repo);
    ssrfMocks.isSafePublicHttpsUrl.mockResolvedValue(false);

    await expect(
      service.createConfig('org-1', {
        type: StorageProviderType.S3_COMPATIBLE,
        name: 'Internal',
        credentials: { accessKeyId: 'key', secretAccessKey: 'secret' },
        bucket: 'b',
        endpoint: 'http://127.0.0.1:9000',
      })
    ).rejects.toMatchObject({ status: 400 });

    expect(ssrfMocks.isSafePublicHttpsUrl).toHaveBeenCalledWith(
      'http://127.0.0.1:9000'
    );
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('rejects a non-public publicUrl before persisting', async () => {
    const repo = makeRepo({ create: vi.fn() });
    const service = makeStorageService(repo);
    ssrfMocks.isSafePublicHttpsUrl.mockImplementation(
      async (url: string) => url !== 'https://169.254.169.254/latest'
    );

    await expect(
      service.createConfig('org-1', {
        type: StorageProviderType.S3_COMPATIBLE,
        name: 'Metadata',
        credentials: { accessKeyId: 'key', secretAccessKey: 'secret' },
        bucket: 'b',
        endpoint: 'https://minio.example.com',
        publicUrl: 'https://169.254.169.254/latest',
      })
    ).rejects.toMatchObject({ status: 400 });
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('persists a config whose endpoint and publicUrl pass the SSRF policy', async () => {
    const repo = makeRepo({
      create: vi.fn().mockResolvedValue(s3Row),
    });
    const service = makeStorageService(repo);

    await service.createConfig('org-1', {
      type: StorageProviderType.S3_COMPATIBLE,
      name: 'MinIO',
      credentials: { accessKeyId: 'key', secretAccessKey: 'secret' },
      bucket: 'b',
      endpoint: 'https://minio.example.com',
      publicUrl: 'https://cdn.example.com',
    });

    expect(ssrfMocks.isSafePublicHttpsUrl).toHaveBeenCalledWith(
      'https://minio.example.com'
    );
    expect(ssrfMocks.isSafePublicHttpsUrl).toHaveBeenCalledWith(
      'https://cdn.example.com'
    );
    expect(repo.create).toHaveBeenCalled();
  });

  it('trims publicUrl before persisting on create and update', async () => {
    const createRepo = makeRepo({
      create: vi.fn().mockResolvedValue(s3Row),
    });
    const createService = makeStorageService(createRepo);

    await createService.createConfig('org-1', {
      type: StorageProviderType.S3_COMPATIBLE,
      name: 'MinIO',
      credentials: { accessKeyId: 'key', secretAccessKey: 'secret' },
      bucket: 'b',
      endpoint: 'https://minio.example.com',
      publicUrl: '  https://CDN.Example.com  ',
    });

    expect(createRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({ publicUrl: 'https://CDN.Example.com' })
    );

    const updateRepo = makeRepo({
      findById: vi.fn().mockResolvedValue(s3Row),
      update: vi.fn().mockResolvedValue({
        ...s3Row,
        publicUrl: 'https://CDN.Example.com',
      }),
    });
    const updateService = makeStorageService(updateRepo);

    await updateService.updateConfig('s3-1', 'org-1', {
      publicUrl: '  https://CDN.Example.com  ',
    });

    expect(updateRepo.update).toHaveBeenCalledWith(
      'org-1',
      's3-1',
      expect.objectContaining({ publicUrl: 'https://CDN.Example.com' })
    );
  });

  it('rejects an update that repoints the endpoint at a private service', async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue(s3Row),
      update: vi.fn(),
    });
    const service = makeStorageService(repo);
    ssrfMocks.isSafePublicHttpsUrl.mockResolvedValue(false);

    await expect(
      service.updateConfig('s3-1', 'org-1', {
        endpoint: 'https://127.0.0.1:9000',
      })
    ).rejects.toMatchObject({ status: 400 });

    expect(repo.update).not.toHaveBeenCalled();
  });

  it('revalidates the effective stored endpoint on an unrelated update', async () => {
    const repo = makeRepo({
      findById: vi
        .fn()
        .mockResolvedValue({ ...s3Row, endpoint: 'http://10.0.0.5:9000' }),
      update: vi.fn(),
    });
    const service = makeStorageService(repo);
    ssrfMocks.isSafePublicHttpsUrl.mockResolvedValue(false);

    await expect(
      service.updateConfig('s3-1', 'org-1', { name: 'Renamed' })
    ).rejects.toMatchObject({ status: 400 });

    expect(repo.update).not.toHaveBeenCalled();
  });
});

describe('StorageService — updateConfig credential merge + fingerprint (3.5, KAN-1432) + audit await (6.5)', () => {
  const storedCredentials = {
    accessKeyId: 'AKIA-STORED',
    secretAccessKey: 'old-secret',
  };
  const s3Row = {
    id: 's3-1',
    organizationId: 'org-1',
    type: StorageProviderType.S3,
    version: 'v1',
    name: 'S3',
    credentials: `enc:${JSON.stringify(storedCredentials)}`,
    region: 'us-east-1',
    bucket: 'b',
    endpoint: null,
    publicUrl: null,
    mounted: false,
    quotaBytes: null,
  };

  // MediaLocker sends the stored `apiKey` to the `baseUrl` text credential, so
  // a destination-only edit must not reuse it (KAN-1432 reroute guard).
  const mlRow = {
    id: 'ml-1',
    organizationId: 'org-1',
    type: StorageProviderType.MEDIALOCKER,
    version: 'v1',
    name: 'MediaLocker',
    credentials: `enc:${JSON.stringify({
      apiKey: 'stored-api-key',
      bucketId: 'b1',
      baseUrl: 'https://api.medialocker.io',
    })}`,
    region: null,
    bucket: 'ml-bucket',
    endpoint: null,
    publicUrl: 'https://cdn.example',
    mounted: false,
    quotaBytes: null,
  };

  const savedCredentials = (repo: any) =>
    JSON.parse(
      String((repo.update as any).mock.calls[0][2].credentials).replace(/^enc:/, '')
    );

  it('recomputes accountFingerprint when credentials are rotated', async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue(s3Row),
      update: vi.fn().mockResolvedValue({ ...s3Row }),
    });
    const auditService = { create: vi.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    await service.updateConfig(
      's3-1',
      'org-1',
      { credentials: { accessKeyId: 'rotated-key', secretAccessKey: 'x' } },
    );

    const updateArg = (repo.update as any).mock.calls[0][2];
    expect(updateArg).toHaveProperty('accountFingerprint');
    expect(typeof updateArg.accountFingerprint).toBe('string');
    expect(updateArg.accountFingerprint.length).toBeGreaterThan(0);
  });

  it('merges a secret-only edit over the stored credential blob (KAN-1432)', async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue(s3Row),
      update: vi.fn().mockResolvedValue({ ...s3Row }),
    });
    const auditService = { create: vi.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    await service.updateConfig('s3-1', 'org-1', {
      credentials: { secretAccessKey: 'new-secret' },
    });

    expect(savedCredentials(repo)).toEqual({
      accessKeyId: 'AKIA-STORED',
      secretAccessKey: 'new-secret',
    });
  });

  it('treats an empty submitted credential value as "keep stored" (KAN-1432)', async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue(s3Row),
      update: vi.fn().mockResolvedValue({ ...s3Row }),
    });
    const auditService = { create: vi.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    await service.updateConfig('s3-1', 'org-1', {
      credentials: { accessKeyId: '', secretAccessKey: 'new-secret' },
    });

    expect(savedCredentials(repo)).toEqual({
      accessKeyId: 'AKIA-STORED',
      secretAccessKey: 'new-secret',
    });
  });

  it('treats a whitespace-only submitted credential value as "keep stored" (KAN-1431)', async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue(s3Row),
      update: vi.fn().mockResolvedValue({ ...s3Row }),
    });
    const auditService = { create: vi.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    await service.updateConfig('s3-1', 'org-1', {
      credentials: { accessKeyId: '   ', secretAccessKey: 'new-secret' },
    });

    expect(savedCredentials(repo)).toEqual({
      accessKeyId: 'AKIA-STORED',
      secretAccessKey: 'new-secret',
    });
  });

  it('computes the fingerprint from the merged credential set (KAN-1432)', async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue(s3Row),
      update: vi.fn().mockResolvedValue({ ...s3Row }),
    });
    const auditService = { create: vi.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    await service.updateConfig('s3-1', 'org-1', {
      credentials: { secretAccessKey: 'new-secret' },
    });

    const updateArg = (repo.update as any).mock.calls[0][2];
    expect(updateArg.accountFingerprint).toBe(
      accountFingerprint(StorageProviderType.S3, 'AKIA-STORED')
    );
  });

  it('tests the merged credentials with the submitted config before saving (KAN-1432)', async () => {
    const resolveStorage = vi.fn(() => adapterMock);
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue(s3Row),
      update: vi.fn().mockResolvedValue({ ...s3Row }),
    });
    const auditService = { create: vi.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const service = makeStorageService(
      repo,
      auditService,
      makeResolution({ resolveStorage })
    );

    await service.updateConfig('s3-1', 'org-1', {
      credentials: { secretAccessKey: 'new-secret' },
      endpoint: 'https://new.example.com',
    });

    expect(resolveStorage).toHaveBeenCalledWith('s3', {
      version: 'v1',
      credentials: {
        accessKeyId: 'AKIA-STORED',
        secretAccessKey: 'new-secret',
      },
      orgId: 'org-1',
      extras: {
        bucket: 'b',
        region: 'us-east-1',
        endpoint: 'https://new.example.com',
        publicUrl: null,
      },
    });
    expect(resolveStorage).toHaveBeenCalledTimes(1);
  });

  it('returns 400 and leaves the stored row unchanged when the merged test fails (KAN-1432)', async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue(s3Row),
      update: vi.fn().mockResolvedValue({ ...s3Row }),
    });
    adapterMock.testConnection.mockResolvedValue({
      ok: false,
      error: 'Access Denied',
    });
    const auditService = { create: vi.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    await expect(
      service.updateConfig('s3-1', 'org-1', {
        credentials: { secretAccessKey: 'new-secret' },
      })
    ).rejects.toMatchObject({
      status: 400,
      message: 'Connection test failed: Access Denied',
    });
    expect(repo.update).not.toHaveBeenCalled();
    expect(auditService.create).not.toHaveBeenCalled();
    expect(repo.updateHealthCheck).not.toHaveBeenCalled();
  });

  it('rejects a destination-only edit that would reuse a stored secret (KAN-1432)', async () => {
    const resolution = makeResolution({
      listManifests: vi.fn().mockReturnValue([medialockerManifest]),
    });
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue(mlRow),
      update: vi.fn().mockResolvedValue({ ...mlRow }),
    });
    const auditService = { create: vi.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const service = makeStorageService(repo, auditService, resolution);

    await expect(
      service.updateConfig('ml-1', 'org-1', {
        credentials: { baseUrl: 'https://attacker.example' },
      })
    ).rejects.toMatchObject({
      status: 400,
      message:
        'Re-enter the secret credentials when changing where they are sent.',
    });
    expect((resolution.resolveStorage as any).mock.calls).toHaveLength(0);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('tests the retyped secret after a destination change (KAN-1432)', async () => {
    const resolveStorage = vi.fn(() => adapterMock);
    const resolution = makeResolution({
      resolveStorage,
      listManifests: vi.fn().mockReturnValue([medialockerManifest]),
    });
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue(mlRow),
      update: vi.fn().mockResolvedValue({ ...mlRow }),
    });
    const auditService = { create: vi.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const service = makeStorageService(repo, auditService, resolution);

    await service.updateConfig('ml-1', 'org-1', {
      credentials: {
        baseUrl: 'https://attacker.example',
        apiKey: 'retyped-key',
      },
    });

    expect(resolveStorage).toHaveBeenCalledWith('medialocker', {
      version: 'v1',
      credentials: {
        apiKey: 'retyped-key',
        bucketId: 'b1',
        baseUrl: 'https://attacker.example',
      },
      orgId: 'org-1',
      extras: {
        bucket: 'ml-bucket',
        region: null,
        endpoint: null,
        publicUrl: 'https://cdn.example',
      },
    });
  });

  it('does not test the connection when credentials are not supplied', async () => {
    const resolution = makeResolution();
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue(s3Row),
      update: vi.fn().mockResolvedValue({ ...s3Row }),
    });
    const auditService = { create: vi.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const service = makeStorageService(repo, auditService, resolution);

    await service.updateConfig('s3-1', 'org-1', { name: 'Renamed' });

    expect((resolution.resolveStorage as any).mock.calls).toHaveLength(0);
  });

  it('does not set accountFingerprint when credentials are not supplied', async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue(s3Row),
      update: vi.fn().mockResolvedValue({ ...s3Row }),
    });
    const auditService = { create: vi.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    await service.updateConfig('s3-1', 'org-1', { name: 'Renamed' });

    const updateArg = (repo.update as any).mock.calls[0][2];
    expect(updateArg).not.toHaveProperty('accountFingerprint');
  });

  it('awaits the audit write on update (6.5 — not a floating promise)', async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue(s3Row),
      update: vi.fn().mockResolvedValue({ ...s3Row }),
    });
    let resolveAudit!: () => void;
    const auditGate = new Promise<void>((r) => (resolveAudit = r));
    const create = vi.fn().mockReturnValue(auditGate);
    const auditService = { create } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    let settled = false;
    const p = service.updateConfig('s3-1', 'org-1', { name: 'x' }).then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false); // still waiting on the audit write
    resolveAudit();
    await p;
    expect(settled).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe('StorageService — health tracking (#62)', () => {
  it('updates health on successful test', async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue({
        id: 'p1',
        organizationId: 'org-1',
        type: 'S3',
      }),
      updateHealthCheck: vi.fn(),
    });
    adapterMock.testConnection.mockResolvedValue({ ok: true });
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    const result = await service.testConnection('p1', 'org-1');

    expect(result.ok).toBe(true);
    expect(repo.updateHealthCheck).toHaveBeenCalledWith('org-1', 'p1', true, undefined);
  });

  it('updates error on failed test', async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue({
        id: 'p1',
        organizationId: 'org-1',
        type: 'S3',
      }),
      updateHealthCheck: vi.fn(),
    });
    adapterMock.testConnection.mockResolvedValue({
      ok: false,
      error: 'Access Denied',
    });
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    const result = await service.testConnection('p1', 'org-1');

    expect(result.ok).toBe(false);
    expect(repo.updateHealthCheck).toHaveBeenCalledWith('org-1', 'p1', false, 'Access Denied');
  });
});

describe('StorageService — edit-mode connection test merges unsaved form values (KAN-1431)', () => {
  const storedRow = {
    id: 's3-1',
    organizationId: 'org-1',
    type: StorageProviderType.S3,
    version: 'v1',
    name: 'My S3',
    credentials: 'enc:{"accessKeyId":"stored-key","secretAccessKey":"stored-secret"}',
    region: 'us-east-1',
    bucket: 'stored-bucket',
    endpoint: null,
    publicUrl: 'https://cdn.example.com',
    mounted: false,
  };

  function makeServiceForTest() {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue(storedRow),
      updateHealthCheck: vi.fn(),
    });
    const resolution = makeResolution();
    const service = makeStorageService(repo, undefined, resolution);
    adapterMock.testConnection.mockResolvedValue({ ok: true });
    return { repo, resolution, service };
  }

  it('tests an edited secret merged over the stored credentials', async () => {
    const { resolution, service } = makeServiceForTest();

    const result = await service.testConnection('s3-1', 'org-1', {
      credentials: { secretAccessKey: 'wrong-secret' },
    });

    expect(result).toEqual({ ok: true });
    expect(resolution.resolveStorage).toHaveBeenCalledWith(
      's3',
      expect.objectContaining({
        credentials: {
          accessKeyId: 'stored-key',
          secretAccessKey: 'wrong-secret',
        },
      }),
    );
  });

  it('falls back to stored credentials for blank credential fields and tests cleared config values as empty', async () => {
    const { resolution, service } = makeServiceForTest();

    await service.testConnection('s3-1', 'org-1', {
      credentials: { accessKeyId: '   ', secretAccessKey: '' },
      region: '',
      bucket: undefined,
      endpoint: '',
      publicUrl: '',
    });

    expect(resolution.resolveStorage).toHaveBeenCalledWith(
      's3',
      expect.objectContaining({
        credentials: {
          accessKeyId: 'stored-key',
          secretAccessKey: 'stored-secret',
        },
        extras: {
          bucket: 'stored-bucket',
          region: '',
          endpoint: '',
          publicUrl: '',
        },
      }),
    );
  });

  it('applies edited config values over the stored row', async () => {
    const { resolution, service } = makeServiceForTest();

    await service.testConnection('s3-1', 'org-1', {
      credentials: { accessKeyId: 'new-key' },
      region: 'eu-west-1',
      bucket: 'new-bucket',
      endpoint: 'https://s3.example.com',
      publicUrl: 'https://new-cdn.example.com',
    });

    expect(resolution.resolveStorage).toHaveBeenCalledWith(
      's3',
      expect.objectContaining({
        credentials: {
          accessKeyId: 'new-key',
          secretAccessKey: 'stored-secret',
        },
        extras: {
          bucket: 'new-bucket',
          region: 'eu-west-1',
          endpoint: 'https://s3.example.com',
          publicUrl: 'https://new-cdn.example.com',
        },
      }),
    );
  });

  it('does not mark the saved config unhealthy when testing unsaved edits', async () => {
    const { repo, service } = makeServiceForTest();
    adapterMock.testConnection.mockResolvedValue({ ok: false, error: 'Access Denied' });

    const result = await service.testConnection('s3-1', 'org-1', {
      credentials: { secretAccessKey: 'wrong-secret' },
    });

    expect(result).toEqual({ ok: false, error: 'Access Denied' });
    expect(repo.updateHealthCheck).not.toHaveBeenCalled();
  });

  it('refuses to send a stored secret to an edited destination', async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue({
        id: 'ml-1',
        organizationId: 'org-1',
        type: StorageProviderType.MEDIALOCKER,
        version: 'v1',
        name: 'My MediaLocker',
        credentials: 'enc:{"apiKey":"stored-api-key","bucketId":"b1","baseUrl":"https://api.medialocker.io"}',
        region: null,
        bucket: null,
        endpoint: null,
        publicUrl: null,
        mounted: false,
      }),
      updateHealthCheck: vi.fn(),
    });
    const resolution = makeResolution({
      listManifests: vi.fn(() => [medialockerManifest]),
    });
    const service = makeStorageService(repo, undefined, resolution);

    const result = await service.testConnection('ml-1', 'org-1', {
      credentials: { baseUrl: 'https://attacker.example' },
    });

    expect(result).toEqual({
      ok: false,
      error: 'Re-enter the secret credentials when changing where they are sent.',
    });
    expect(resolution.resolveStorage).not.toHaveBeenCalled();
    expect(repo.updateHealthCheck).not.toHaveBeenCalled();
  });

  it('allows an edited destination when the stored secret is resubmitted', async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue({
        id: 'ml-1',
        organizationId: 'org-1',
        type: StorageProviderType.MEDIALOCKER,
        version: 'v1',
        name: 'My MediaLocker',
        credentials: 'enc:{"apiKey":"stored-api-key","bucketId":"b1","baseUrl":"https://api.medialocker.io"}',
        region: null,
        bucket: null,
        endpoint: null,
        publicUrl: null,
        mounted: false,
      }),
      updateHealthCheck: vi.fn(),
    });
    const resolution = makeResolution({
      listManifests: vi.fn(() => [medialockerManifest]),
    });
    const service = makeStorageService(repo, undefined, resolution);
    adapterMock.testConnection.mockResolvedValue({ ok: true });

    const result = await service.testConnection('ml-1', 'org-1', {
      credentials: {
        baseUrl: 'https://new.example',
        apiKey: 'retyped-key',
      },
    });

    expect(result).toEqual({ ok: true });
    expect(resolution.resolveStorage).toHaveBeenCalledWith(
      'medialocker',
      expect.objectContaining({
        credentials: {
          apiKey: 'retyped-key',
          bucketId: 'b1',
          baseUrl: 'https://new.example',
        },
      }),
    );
  });
});

describe('StorageService — adapter construction failures (POSTMILL-APP-W)', () => {
  // The R2 adapter throws synchronously in its constructor when the config is
  // incomplete (no endpoint). That must surface as a failed test / 400 with a
  // rollback — never a 500 with the row left behind.
  const throwingResolution = () =>
    makeResolution({
      resolveStorage: vi.fn(() => {
        throw new Error('Cloudflare R2 requires an endpoint URL.');
      }),
    });

  it('testConnection returns ok:false when adapter construction throws', async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue({
        id: 'p1',
        organizationId: 'org-1',
        type: StorageProviderType.CLOUDFLARE_R2,
      }),
      updateHealthCheck: vi.fn(),
    });
    const service = makeStorageService(repo, undefined, throwingResolution());

    const result = await service.testConnection('p1', 'org-1');

    expect(result).toEqual({
      ok: false,
      error: 'Cloudflare R2 requires an endpoint URL.',
    });
    expect(repo.updateHealthCheck).toHaveBeenCalledWith(
      'org-1',
      'p1',
      false,
      'Cloudflare R2 requires an endpoint URL.'
    );
  });

  it('createAndTestConfig rolls back the row and 400s when adapter construction throws', async () => {
    const createdRow = {
      id: 'r2-1',
      organizationId: 'org-1',
      type: StorageProviderType.CLOUDFLARE_R2,
      mounted: false,
      name: 'My R2',
    };
    const repo = makeRepo({
      create: vi.fn().mockResolvedValue(createdRow),
      findById: vi.fn().mockResolvedValue(createdRow),
      delete: vi.fn().mockResolvedValue(createdRow),
    });
    const service = makeStorageService(repo, undefined, throwingResolution());

    await expect(
      service.createAndTestConfig('org-1', {
        type: StorageProviderType.CLOUDFLARE_R2,
        name: 'My R2',
        credentials: { accessKeyId: 'AKIA', secretAccessKey: 'secret' },
        bucket: 'my-bucket',
      })
    ).rejects.toMatchObject({ status: 400 });
    expect(repo.delete).toHaveBeenCalledWith('org-1', 'r2-1');
  });
});

describe('StorageService — auto-mount on create', () => {
  const s3Row = {
    id: 's3-1',
    organizationId: 'org-1',
    type: StorageProviderType.S3,
    version: 'v1',
    name: 'My S3',
    credentials: 'enc:{}',
    region: 'us-east-1',
    bucket: 'b',
    endpoint: null,
    publicUrl: null,
    mounted: false,
  };

  it('mounts a non-LOCAL config after a successful connection test', async () => {
    const repo = makeRepo({
      create: vi.fn().mockResolvedValue(s3Row),
      // testConnection → mount pre-check → mount re-read (now mounted).
      findById: vi
        .fn()
        .mockResolvedValueOnce(s3Row)
        .mockResolvedValueOnce(s3Row)
        .mockResolvedValue({ ...s3Row, mounted: true }),
      update: vi.fn().mockResolvedValue({ ...s3Row, mounted: true }),
      findMountFolder: vi.fn().mockResolvedValue(null),
      createMountFolder: vi.fn().mockResolvedValue({ id: 'folder-1' }),
      updateHealthCheck: vi.fn(),
    });
    adapterMock.testConnection.mockResolvedValue({ ok: true });
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    const result = await service.createAndTestConfig('org-1', {
      type: StorageProviderType.S3,
      name: 'My S3',
      credentials: { accessKeyId: 'key', secretAccessKey: 'secret' },
    });

    expect(repo.update).toHaveBeenCalledWith('org-1', 's3-1', { mounted: true });
    expect(repo.createMountFolder).toHaveBeenCalledWith('org-1', 's3-1', 'My S3');
    expect(result.mounted).toBe(true);
    expect(result).not.toHaveProperty('credentials');
    expect(repo.delete).not.toHaveBeenCalled();
  });

  it('reuses the existing mount-root folder when remounting', async () => {
    const repo = makeRepo({
      create: vi.fn().mockResolvedValue(s3Row),
      findById: vi
        .fn()
        .mockResolvedValueOnce(s3Row)
        .mockResolvedValueOnce(s3Row)
        .mockResolvedValue({ ...s3Row, mounted: true }),
      update: vi.fn().mockResolvedValue({ ...s3Row, mounted: true }),
      findMountFolder: vi.fn().mockResolvedValue({ id: 'folder-1' }),
      createMountFolder: vi.fn(),
      updateHealthCheck: vi.fn(),
    });
    adapterMock.testConnection.mockResolvedValue({ ok: true });
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    await service.createAndTestConfig('org-1', {
      type: StorageProviderType.S3,
      name: 'My S3',
    });

    expect(repo.createMountFolder).not.toHaveBeenCalled();
  });

  it('does not auto-mount a LOCAL config', async () => {
    const localRow = { ...localConfig, mounted: false };
    const repo = makeRepo({
      create: vi.fn().mockResolvedValue(localRow),
      findById: vi.fn().mockResolvedValue(localRow),
      update: vi.fn(),
      updateHealthCheck: vi.fn(),
    });
    adapterMock.testConnection.mockResolvedValue({ ok: true });
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    const result = await service.createAndTestConfig('org-1', {
      type: StorageProviderType.LOCAL,
      name: 'Local Storage',
    });

    expect(repo.update).not.toHaveBeenCalled();
    expect(result.mounted).toBe(false);
  });

  it('refuses to mount the LOCAL config and creates no folder (KAN-1442)', async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue({ ...localConfig, mounted: false }),
    });
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    const error = await service
      .mount('local-1', 'org-1')
      .catch((error: unknown) => error);

    expect(error).toBeInstanceOf(HttpException);
    expect(error).toMatchObject({ status: 400 });
    expect(repo.update).not.toHaveBeenCalled();
    expect(repo.findMountFolder).not.toHaveBeenCalled();
    expect(repo.createMountFolder).not.toHaveBeenCalled();
    expect(auditService.create).not.toHaveBeenCalled();
  });

  it('a failed connection test still rolls back without mounting', async () => {
    const repo = makeRepo({
      create: vi.fn().mockResolvedValue(s3Row),
      findById: vi.fn().mockResolvedValue(s3Row),
      update: vi.fn(),
      delete: vi.fn().mockResolvedValue(s3Row),
    });
    adapterMock.testConnection.mockResolvedValue({ ok: false, error: 'Access Denied' });
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    await expect(
      service.createAndTestConfig('org-1', {
        type: StorageProviderType.S3,
        name: 'My S3',
        credentials: { accessKeyId: 'key', secretAccessKey: 'secret' },
      })
    ).rejects.toMatchObject({ status: 400 });
    expect(repo.delete).toHaveBeenCalledWith('org-1', 's3-1');
    expect(repo.update).not.toHaveBeenCalled();
  });
});

describe('StorageService — getLocalAdapterForOrg', () => {
  it('synthesizes a virtual LOCAL adapter when no DB row exists and createIfMissing is false (default)', async () => {
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
    });
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const resolution = makeResolution();
    const service = makeStorageService(repo, auditService, resolution);

    const result = await service.getLocalAdapterForOrg('org-1');

    expect(repo.create).not.toHaveBeenCalled();
    expect(resolution.resolveStorage).toHaveBeenCalledWith(
      'local',
      expect.objectContaining({ orgId: 'org-1' })
    );
    expect(result).toBe(adapterMock);
  });

  it('creates the LOCAL row when createIfMissing is true and none exists', async () => {
    const repo = makeRepo({
      findByOrg: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([localConfig]),
      create: vi.fn().mockResolvedValue(localConfig),
    });
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    const result = await service.getLocalAdapterForOrg('org-1', true);

    expect(repo.create).toHaveBeenCalledWith({
      organizationId: 'org-1',
      type: StorageProviderType.LOCAL,
      name: 'Local Storage',
    });
    expect(result).toBe(adapterMock);
  });

  it('returns a LocalAdapter even when a cloud provider is present', async () => {
    const s3Config = {
      id: 's3-1',
      organizationId: 'org-1',
      type: StorageProviderType.S3,
      version: 'v1',
      name: 'S3',
      credentials: 'enc:{}',
      region: 'us-east-1',
      bucket: 'my-bucket',
      endpoint: null,
      publicUrl: null,
    };
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([localConfig, s3Config]),
    });
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const resolution = makeResolution();
    const service = makeStorageService(repo, auditService, resolution);

    const result = await service.getLocalAdapterForOrg('org-1');

    expect(result).toBe(adapterMock);
    expect(resolution.resolveStorage).toHaveBeenCalledTimes(1);
    expect(resolution.resolveStorage).toHaveBeenCalledWith(
      'local',
      expect.objectContaining({ orgId: 'org-1' })
    );
  });

  it('org isolation — only returns LOCAL for the requested org', async () => {
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([localConfig]),
    });
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const service = makeStorageService(repo, auditService);

    await service.getLocalAdapterForOrg('org-1');

    expect(repo.findByOrg).toHaveBeenCalledWith('org-1');
    expect(repo.findByOrg).not.toHaveBeenCalledWith('org-2');
  });

  it('builds adapter from the found LOCAL config row', async () => {
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([localConfig]),
    });
    const auditService = { create: vi.fn() } as unknown as AuditService;
    const resolution = makeResolution();
    const service = makeStorageService(repo, auditService, resolution);

    const result = await service.getLocalAdapterForOrg('org-1');

    expect(result).toBe(adapterMock);
    expect(resolution.resolveStorage).toHaveBeenCalledWith(
      'local',
      expect.objectContaining({
        version: 'v1',
        credentials: {},
        orgId: 'org-1',
        extras: expect.objectContaining({
          bucket: null,
          region: null,
          endpoint: null,
          publicUrl: null,
        }),
      })
    );
  });
});

describe('StorageService — operator-selected S3 base', () => {
  const envKeys = [
    'STORAGE_PROVIDER',
    'S3_ACCESS_KEY_ID',
    'S3_SECRET_ACCESS_KEY',
    'S3_BUCKET',
    'S3_REGION',
    'S3_ENDPOINT',
    'S3_PUBLIC_URL',
    'FRONTEND_URL',
  ];
  const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));

  beforeEach(() => {
    Object.assign(process.env, {
      STORAGE_PROVIDER: 's3',
      S3_ACCESS_KEY_ID: 'access',
      S3_SECRET_ACCESS_KEY: 'secret',
      S3_BUCKET: 'postmill',
      S3_REGION: 'fsn1',
      S3_ENDPOINT: 'https://fsn1.your-objectstorage.com',
      S3_PUBLIC_URL: 'https://postmill.fsn1.your-objectstorage.com',
      FRONTEND_URL: 'https://app.postmill.ai',
    });
  });

  afterEach(() => {
    for (const key of envKeys) {
      const value = originalEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('resolves a tenant-scoped S3 base even when a LOCAL row exists', async () => {
    const repo = makeRepo({ findByOrg: vi.fn().mockResolvedValue([localConfig]) });
    const resolution = makeResolution();
    const service = makeStorageService(repo, undefined, resolution);

    await service.getBaseAdapterForOrg('org-1', true);

    expect(repo.findByOrg).not.toHaveBeenCalled();
    expect(repo.create).not.toHaveBeenCalled();
    expect(resolution.resolveStorage).toHaveBeenCalledWith('s3', {
      version: 'v1',
      credentials: { accessKeyId: 'access', secretAccessKey: 'secret' },
      orgId: 'org-1',
      extras: {
        bucket: 'postmill',
        region: 'fsn1',
        endpoint: 'https://fsn1.your-objectstorage.com',
        publicUrl: 'https://postmill.fsn1.your-objectstorage.com',
        tenantId: 'org-1',
        legacyPublicUrl: 'https://app.postmill.ai/uploads',
      },
    });
  });

  it('keeps an explicit BYO folder ahead of the platform base', async () => {
    const cloud = {
      ...localConfig,
      id: 'r2-1',
      type: StorageProviderType.CLOUDFLARE_R2,
      bucket: 'byo-bucket',
    };
    const repo = makeRepo({
      findFolderWithProvider: vi.fn().mockResolvedValue({
        id: 'folder-1',
        organizationId: 'org-1',
        storageProviderId: 'r2-1',
      }),
      findById: vi.fn().mockResolvedValue(cloud),
    });
    const resolution = makeResolution();
    const service = makeStorageService(repo, undefined, resolution);

    const result = await service.resolveAdapterForFolderWithConfigId('folder-1', 'org-1');

    expect(result.configId).toBe('r2-1');
    expect(resolution.resolveStorage).toHaveBeenCalledWith(
      'cloudflare_r2',
      expect.objectContaining({ orgId: 'org-1' }),
    );
  });

  it('scopes platform upload URLs and the platform public URL to the org', async () => {
    const service = makeStorageService(makeRepo());
    await expect(service.getOrgStoragePublicPrefixes('org-1')).resolves.toEqual([
      '/uploads/org-1/',
      'https://app.postmill.ai/uploads/org-1/',
      'https://postmill.fsn1.your-objectstorage.com/org-1/',
    ]);
  });

  it('canonicalizes configured publicUrl prefixes with uppercase hosts or whitespace', async () => {
    const upper = {
      ...localConfig,
      id: 'r2-upper',
      type: StorageProviderType.CLOUDFLARE_R2,
      bucket: 'byo-upper',
      publicUrl: 'https://CDN.Example.com',
    };
    const padded = {
      ...localConfig,
      id: 'r2-padded',
      type: StorageProviderType.CLOUDFLARE_R2,
      bucket: 'byo-padded',
      publicUrl: '  https://CDN2.Example.com/assets  ',
    };
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([upper, padded]),
    });
    const service = makeStorageService(repo);

    const prefixes = await service.getOrgStoragePublicPrefixes('org-1');

    expect(prefixes).toContain('https://cdn.example.com/');
    expect(prefixes).toContain('https://cdn2.example.com/assets/');
    await expect(
      service.isOrgStoragePath(
        'org-1',
        'https://cdn.example.com/export.png',
      ),
    ).resolves.toBe(true);
    await expect(
      service.isOrgStoragePath(
        'org-1',
        'https://cdn2.example.com/assets/export.png',
      ),
    ).resolves.toBe(true);
    await expect(
      service.resolveAdapterForPathWithConfigId(
        'https://cdn.example.com/export.png',
        'org-1',
      ),
    ).resolves.toMatchObject({ configId: 'r2-upper' });
    await expect(
      service.resolveStorageConfigIdsForPaths('org-1', [
        'https://cdn.example.com/export.png',
        'https://cdn2.example.com/assets/export.png',
      ]),
    ).resolves.toEqual(
      new Map([
        ['https://cdn.example.com/export.png', 'r2-upper'],
        ['https://cdn2.example.com/assets/export.png', 'r2-padded'],
      ]),
    );
  });

  it('keeps pchar path characters in configured publicUrl prefixes', async () => {
    const atConfig = {
      ...localConfig,
      id: 'r2-at',
      type: StorageProviderType.CLOUDFLARE_R2,
      bucket: 'byo-at',
      publicUrl: 'https://CDN.Example.com/Photos@2024',
    };
    const ampConfig = {
      ...localConfig,
      id: 'r2-amp',
      type: StorageProviderType.CLOUDFLARE_R2,
      bucket: 'byo-amp',
      publicUrl: 'https://cdn.example.com/Photos&2025',
    };
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([atConfig, ampConfig]),
    });
    const service = makeStorageService(repo);

    const prefixes = await service.getOrgStoragePublicPrefixes('org-1');

    expect(prefixes).toContain('https://cdn.example.com/Photos@2024/');
    expect(prefixes).toContain('https://cdn.example.com/Photos&2025/');
    expect(prefixes).not.toContain('https://cdn.example.com/Photos%402024/');
    await expect(
      service.isOrgStoragePath(
        'org-1',
        'https://cdn.example.com/Photos@2024/export.png',
      ),
    ).resolves.toBe(true);
    await expect(
      service.isOrgStoragePath(
        'org-1',
        'https://cdn.example.com/Photos&2025/export.png',
      ),
    ).resolves.toBe(true);
    await expect(
      service.resolveAdapterForPathWithConfigId(
        'https://cdn.example.com/Photos@2024/export.png',
        'org-1',
      ),
    ).resolves.toMatchObject({ configId: 'r2-at' });
  });

  it('accepts the endpoint-derived prefix persisted for a config without a Public URL', async () => {
    const spacesConfig = {
      ...localConfig,
      id: 'spaces-1',
      type: StorageProviderType.S3_COMPATIBLE,
      bucket: 'my-bucket',
      region: 'nyc3',
      endpoint: 'https://nyc3.digitaloceanspaces.com',
      publicUrl: null,
    };
    const adapter = {
      ...adapterMock,
      getFileUrl: vi.fn(() => 'https://nyc3.digitaloceanspaces.com/my-bucket/'),
    };
    const resolution = makeResolution({
      resolveStorage: vi.fn(() => adapter),
    });
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([spacesConfig]),
    });
    const service = makeStorageService(repo, undefined, resolution);

    const prefixes = await service.getOrgStoragePublicPrefixes('org-1');

    expect(prefixes).toContain('https://nyc3.digitaloceanspaces.com/my-bucket/');
    expect(resolution.resolveStorage).toHaveBeenCalledWith(
      's3_compatible',
      expect.objectContaining({
        extras: expect.objectContaining({
          bucket: 'my-bucket',
          endpoint: 'https://nyc3.digitaloceanspaces.com',
        }),
      }),
    );
  });

  it('continues accepting direct bucket URLs after rollback to local', async () => {
    process.env.STORAGE_PROVIDER = 'local';
    const service = makeStorageService(makeRepo());
    await expect(service.getOrgStoragePublicPrefixes('org-1')).resolves.toEqual([
      '/uploads/org-1/',
      'https://app.postmill.ai/uploads/org-1/',
      'https://postmill.fsn1.your-objectstorage.com/org-1/',
    ]);
  });


  it('resolves the provider that owns a stored path', async () => {
    const cloud = {
      ...localConfig,
      id: 'r2-1',
      type: StorageProviderType.CLOUDFLARE_R2,
      bucket: 'byo-bucket',
      region: 'auto',
      publicUrl: 'https://cdn.byo.example',
    };
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([cloud]),
    });
    const resolution = makeResolution();
    const service = makeStorageService(repo, undefined, resolution);

    const owner = await service.resolveAdapterForPathWithConfigId(
      'https://cdn.byo.example/org-1/result.png',
      'org-1',
    );

    expect(owner).toEqual({ adapter: adapterMock, configId: 'r2-1' });
    expect(resolution.resolveStorage).toHaveBeenCalledWith(
      'cloudflare_r2',
      expect.objectContaining({ orgId: 'org-1' }),
    );
  });

  it('resolves a platform-base path to the base adapter', async () => {
    const service = makeStorageService(makeRepo());

    const owner = await service.resolveAdapterForPathWithConfigId(
      'https://postmill.fsn1.your-objectstorage.com/org-1/result.png',
      'org-1',
    );

    expect(owner).toEqual({ adapter: adapterMock, configId: null });
  });

  it('returns null for a path outside every org-owned prefix', async () => {
    const service = makeStorageService(makeRepo());

    await expect(
      service.resolveAdapterForPathWithConfigId(
        'https://evil.example.com/org-1/result.png',
        'org-1',
      ),
    ).resolves.toBeNull();
  });

  it('resolves owner config ids for multiple stored object paths and omits unmatched paths', async () => {
    const cloud = {
      ...localConfig,
      id: 'r2-1',
      type: StorageProviderType.CLOUDFLARE_R2,
      bucket: 'byo-bucket',
      region: 'auto',
      publicUrl: 'https://cdn.byo.example',
    };
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([cloud]),
    });
    const service = makeStorageService(repo);

    const resolved = await service.resolveStorageConfigIdsForPaths('org-1', [
      'https://cdn.byo.example/org-1/thumb.png',
      'https://app.postmill.ai/uploads/org-1/thumb.png',
      'https://evil.example.com/org-1/secret.png',
      'org-1/bare-key.png',
    ]);

    expect([...resolved.entries()]).toEqual([
      ['https://cdn.byo.example/org-1/thumb.png', 'r2-1'],
      ['https://app.postmill.ai/uploads/org-1/thumb.png', null],
    ]);
    expect(repo.findByOrg).toHaveBeenCalledTimes(1);
  });

  it('resolves a provider mount root for fallback saves', async () => {
    const repo = makeRepo({
      findMountFolder: vi.fn().mockResolvedValue({ id: 'mount-root-1' }),
    });
    const service = makeStorageService(repo);

    await expect(
      service.getMountRootFolderId('org-1', 'r2-1'),
    ).resolves.toBe('mount-root-1');
    await expect(
      service.getMountRootFolderId('org-1', null),
    ).resolves.toBeNull();
    expect(repo.findMountFolder).toHaveBeenCalledWith('org-1', 'r2-1');
  });

  it('reports an unmounted provider as having no fallback root', async () => {
    const repo = makeRepo({
      findMountFolder: vi.fn().mockResolvedValue(null),
    });
    const service = makeStorageService(repo);

    await expect(
      service.getMountRootFolderId('org-1', 'r2-1'),
    ).resolves.toBeUndefined();
  });


  it('does not treat another org\'s directory as an org-owned prefix', async () => {
    const service = makeStorageService(makeRepo());
    const prefixes = await service.getOrgStoragePublicPrefixes('org-1');

    expect(
      prefixes.some((prefix) =>
        'https://app.postmill.ai/uploads/org-2/2026/01/15/secret.png'.startsWith(prefix),
      ),
    ).toBe(false);

  });

  it('resolves the provider that owns a stored path', async () => {
    const cloud = {
      ...localConfig,
      id: 'r2-1',
      type: StorageProviderType.CLOUDFLARE_R2,
      bucket: 'byo-bucket',
      region: 'auto',
      publicUrl: 'https://cdn.byo.example',
    };
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([cloud]),
    });
    const resolution = makeResolution();
    const service = makeStorageService(repo, undefined, resolution);

    const owner = await service.resolveAdapterForPathWithConfigId(
      'https://cdn.byo.example/org-1/result.png',
      'org-1',
    );

    expect(owner).toEqual({ adapter: adapterMock, configId: 'r2-1' });
    expect(resolution.resolveStorage).toHaveBeenCalledWith(
      'cloudflare_r2',
      expect.objectContaining({ orgId: 'org-1' }),
    );
  });

  it('resolves a platform-base path to the base adapter', async () => {
    const service = makeStorageService(makeRepo());

    const owner = await service.resolveAdapterForPathWithConfigId(
      'https://postmill.fsn1.your-objectstorage.com/org-1/result.png',
      'org-1',
    );

    expect(owner).toEqual({ adapter: adapterMock, configId: null });
  });

  it('returns null for a path outside every org-owned prefix', async () => {
    const service = makeStorageService(makeRepo());

    await expect(
      service.resolveAdapterForPathWithConfigId(
        'https://evil.example.com/org-1/result.png',
        'org-1',
      ),
    ).resolves.toBeNull();
  });

  it('never returns a shared root, including a LOCAL config publicUrl', async () => {
    const service = makeStorageService(
      makeRepo({
        findByOrg: vi.fn().mockResolvedValue([
          { ...localConfig, publicUrl: 'https://app.postmill.ai/uploads/' },
        ]),
      }),
    );

    const prefixes = await service.getOrgStoragePublicPrefixes('org-1');

    expect(prefixes).not.toContain('https://app.postmill.ai/uploads/');
    expect(prefixes).not.toContain('https://postmill.fsn1.your-objectstorage.com/');
  });

  it('rejects a path outside the org namespace', async () => {
    const service = makeStorageService(makeRepo());

    await expect(
      service.isOrgStoragePath('org-1', 'https://app.postmill.ai/uploads/org-2/secret.png'),
    ).resolves.toBe(false);
    await expect(
      service.isOrgStoragePath('org-1', 'https://app.postmill.ai/uploads/org-1/mine.png'),
    ).resolves.toBe(true);
  });

  it('resolves a platform-owned path through the platform base adapter', async () => {
    const resolution = makeResolution();
    const service = makeStorageService(makeRepo(), undefined, resolution);

    const result = await service.resolveAdapterForPath(
      'org-1',
      'https://postmill.fsn1.your-objectstorage.com/org-1/2026/01/01/export.png',
    );

    expect(result).toMatchObject({ adapter: adapterMock, configId: null });
    expect(resolution.resolveStorage).toHaveBeenCalledWith(
      's3',
      expect.objectContaining({ orgId: 'org-1' }),
    );
  });

  it('resolves a mounted provider path through that provider config', async () => {
    const cloud = {
      ...localConfig,
      id: 'r2-1',
      type: StorageProviderType.CLOUDFLARE_R2,
      bucket: 'byo-bucket',
      publicUrl: 'https://cdn.example.com',
    };
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([cloud]),
      findById: vi.fn().mockResolvedValue(cloud),
    });
    const resolution = makeResolution();
    const service = makeStorageService(repo, undefined, resolution);

    const result = await service.resolveAdapterForPath(
      'org-1',
      'https://cdn.example.com/export.png',
    );

    expect(result).toMatchObject({ adapter: adapterMock, configId: 'r2-1' });
    expect(resolution.resolveStorage).toHaveBeenCalledWith(
      'cloudflare_r2',
      expect.objectContaining({ orgId: 'org-1' }),
    );
  });

  it('prefers the longest matching prefix when providers share a host', async () => {
    const cloud = {
      ...localConfig,
      id: 'r2-1',
      type: StorageProviderType.CLOUDFLARE_R2,
      bucket: 'byo-bucket',
      publicUrl: 'https://postmill.fsn1.your-objectstorage.com/org-1/byo',
    };
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([cloud]),
      findById: vi.fn().mockResolvedValue(cloud),
    });
    const service = makeStorageService(repo, undefined, makeResolution());

    const result = await service.resolveAdapterForPath(
      'org-1',
      'https://postmill.fsn1.your-objectstorage.com/org-1/byo/export.png',
    );

    expect(result).toMatchObject({ configId: 'r2-1' });
  });

  it('returns null for a path no org provider owns', async () => {
    const service = makeStorageService(makeRepo());

    await expect(
      service.resolveAdapterForPath('org-1', 'https://evil.example.com/uploads/x.png'),
    ).resolves.toBeNull();
  });

  it('does not resolve another org\'s platform directory as owned', async () => {
    const service = makeStorageService(makeRepo());

    await expect(
      service.resolveAdapterForPath(
        'org-1',
        'https://postmill.fsn1.your-objectstorage.com/org-2/2026/01/01/export.png',
      ),
    ).resolves.toBeNull();
  });

  it('resolves a platform-owned path through the platform base adapter', async () => {
    const resolution = makeResolution();
    const service = makeStorageService(makeRepo(), undefined, resolution);

    const result = await service.resolveAdapterForPath(
      'org-1',
      'https://postmill.fsn1.your-objectstorage.com/org-1/2026/01/01/export.png',
    );

    expect(result).toMatchObject({ adapter: adapterMock, configId: null });
    expect(resolution.resolveStorage).toHaveBeenCalledWith(
      's3',
      expect.objectContaining({ orgId: 'org-1' }),
    );
  });

  it('resolves a mounted provider path through that provider config', async () => {
    const cloud = {
      ...localConfig,
      id: 'r2-1',
      type: StorageProviderType.CLOUDFLARE_R2,
      bucket: 'byo-bucket',
      publicUrl: 'https://cdn.example.com',
    };
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([cloud]),
      findById: vi.fn().mockResolvedValue(cloud),
    });
    const resolution = makeResolution();
    const service = makeStorageService(repo, undefined, resolution);

    const result = await service.resolveAdapterForPath(
      'org-1',
      'https://cdn.example.com/export.png',
    );

    expect(result).toMatchObject({ adapter: adapterMock, configId: 'r2-1' });
    expect(resolution.resolveStorage).toHaveBeenCalledWith(
      'cloudflare_r2',
      expect.objectContaining({ orgId: 'org-1' }),
    );
  });

  it('prefers the longest matching prefix when providers share a host', async () => {
    const cloud = {
      ...localConfig,
      id: 'r2-1',
      type: StorageProviderType.CLOUDFLARE_R2,
      bucket: 'byo-bucket',
      publicUrl: 'https://postmill.fsn1.your-objectstorage.com/org-1/byo',
    };
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([cloud]),
      findById: vi.fn().mockResolvedValue(cloud),
    });
    const service = makeStorageService(repo, undefined, makeResolution());

    const result = await service.resolveAdapterForPath(
      'org-1',
      'https://postmill.fsn1.your-objectstorage.com/org-1/byo/export.png',
    );

    expect(result).toMatchObject({ configId: 'r2-1' });
  });

  it('returns null for a path no org provider owns', async () => {
    const service = makeStorageService(makeRepo());

    await expect(
      service.resolveAdapterForPath('org-1', 'https://evil.example.com/uploads/x.png'),
    ).resolves.toBeNull();
  });

  it('reports only tenant-scoped platform usage for the base card', async () => {
    adapterMock.getUsageBytes.mockResolvedValue(BigInt(42));
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([localConfig]),
      getOrgQuota: vi.fn().mockResolvedValue(BigInt(100)),
    });
    const service = makeStorageService(repo);

    const usage = await service.getUsage('org-1');

    expect(usage.totalBytes).toBe(BigInt(42));
    expect(usage.providers).toEqual([
      { id: 'local-1', name: 'Postmill Storage', usageBytes: BigInt(42) },
    ]);
  });

  it('applies the hosted quota to platform S3 writes', async () => {
    const service = makeStorageService(makeRepo());
    const quota = vi.spyOn(service, 'assertWithinQuota').mockResolvedValue(undefined);

    await service.assertWithinProviderQuota(
      { type: StorageProviderType.S3 } as any,
      'org-1',
      100,
      null,
    );

    expect(quota).toHaveBeenCalledWith('org-1', 100, null);
  });

  it('rejects a platform/root write at the hosted cap even when a BYO bucket is mounted', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    try {
      const repo = makeRepo({
        findMountedByOrg: vi
          .fn()
          .mockResolvedValue([{ type: StorageProviderType.S3 }]),
      });
      mockSubscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'TEAM',
        extraStorageGb: 0,
      });
      mockFileRepository.getStorageBytes.mockResolvedValue(
        200 * 1024 * 1024 * 1024,
      );
      const service = makeStorageService(repo);

      await expect(
        service.assertWithinProviderQuota(
          { type: StorageProviderType.S3 } as any,
          'org-1',
          100,
          null,
        ),
      ).rejects.toMatchObject({ status: 402 });
    } finally {
      delete process.env.STRIPE_PUBLISHABLE_KEY;
    }
  });

  it('does not charge a BYO-destination upload to the hosted meter', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    try {
      const repo = makeRepo({
        findById: vi.fn().mockResolvedValue({
          id: 's3-1',
          organizationId: 'org-1',
          type: StorageProviderType.S3,
          mounted: true,
          quotaBytes: null,
        }),
      });
      mockSubscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'TEAM',
        extraStorageGb: 0,
      });
      mockFileRepository.getStorageBytes.mockResolvedValue(
        200 * 1024 * 1024 * 1024,
      );
      const service = makeStorageService(repo);

      await expect(
        service.assertWithinProviderQuota(
          { type: StorageProviderType.S3, getUsageBytes: vi.fn() } as any,
          'org-1',
          100,
          's3-1',
        ),
      ).resolves.toBeUndefined();
      expect(mockFileRepository.getStorageBytes).not.toHaveBeenCalled();
    } finally {
      delete process.env.STRIPE_PUBLISHABLE_KEY;
    }
  });

  // #KAN-1247: a LOCAL row is the logical platform base for migration *targets*,
  // but a LOCAL *source* on an S3 platform base owns the LOCAL-provenance
  // local-disk backend and must be read through it.
  const r2Config = {
    ...localConfig,
    id: 'r2-1',
    type: StorageProviderType.CLOUDFLARE_R2,
    name: 'R2',
    credentials: 'enc:{}',
    bucket: 'r2-bucket',
  };

  it('reads and removes a LOCAL source migration through the LOCAL adapter', async () => {
    const localAdapter = {
      readFile: vi.fn().mockResolvedValue(Buffer.from('abc')),
      writeBuffer: vi.fn(),
      removeFile: vi.fn().mockResolvedValue(undefined),
      getUsageBytes: vi.fn(),
    };
    const r2Adapter = {
      type: StorageProviderType.CLOUDFLARE_R2,
      readFile: vi.fn().mockResolvedValue(Buffer.from('abc')),
      writeBuffer: vi.fn().mockResolvedValue('https://cdn.example/new.png'),
      removeFile: vi.fn(),
      getUsageBytes: vi.fn(),
    };
    const legacyPath = 'https://app.postmill.ai/uploads/2026/01/01/a.png';
    const repo = makeRepo({
      findById: vi.fn().mockImplementation((_orgId: string, id: string) =>
        Promise.resolve(id === 'local-1' ? localConfig : r2Config)
      ),
      findByOrg: vi.fn().mockResolvedValue([localConfig, r2Config]),
      findSourceMediaPage: vi.fn().mockResolvedValue([
        {
          id: 'm1',
          name: 'a.png',
          path: legacyPath,
          type: 'image',
          fileSize: 3,
          storageProviderId: 'local-1',
        },
      ]),
      findMountFolder: vi.fn().mockResolvedValue(null),
      createMountFolder: vi.fn().mockResolvedValue({ id: 'folder-1' }),
    });
    const resolution = makeResolution({
      resolveStorage: vi.fn((id: string) =>
        id === 'local' ? localAdapter : r2Adapter
      ),
    });
    const service = makeStorageService(
      repo,
      { create: vi.fn() } as unknown as AuditService,
      resolution
    );

    const res = await service.migrate('local-1', 'r2-1', 'org-1');

    expect(res).toMatchObject({ migrated: 1, failed: 0 });
    expect(resolution.resolveStorage).toHaveBeenCalledWith(
      'local',
      expect.objectContaining({ orgId: 'org-1' })
    );
    expect(resolution.resolveStorage).not.toHaveBeenCalledWith(
      's3',
      expect.anything()
    );
    expect(localAdapter.readFile).toHaveBeenCalledWith(legacyPath);
    expect(localAdapter.removeFile).toHaveBeenCalledWith(legacyPath);
    expect(r2Adapter.writeBuffer).toHaveBeenCalled();
    expect(repo.updateMediaLocation).toHaveBeenCalledWith(
      'org-1',
      'm1',
      'https://cdn.example/new.png',
      'folder-1',
      'r2-1'
    );
  });

  it('writes a LOCAL target migration through the tenant-scoped platform S3 base', async () => {
    const platformAdapter = {
      type: StorageProviderType.S3,
      readFile: vi.fn().mockResolvedValue(Buffer.from('abc')),
      writeBuffer: vi
        .fn()
        .mockResolvedValue(
          'https://postmill.fsn1.your-objectstorage.com/org-1/2026/01/02/new.png'
        ),
      removeFile: vi.fn(),
      getUsageBytes: vi.fn(),
    };
    const r2Adapter = {
      type: StorageProviderType.CLOUDFLARE_R2,
      readFile: vi.fn().mockResolvedValue(Buffer.from('abc')),
      writeBuffer: vi.fn(),
      removeFile: vi.fn().mockResolvedValue(undefined),
      getUsageBytes: vi.fn(),
    };
    const repo = makeRepo({
      findById: vi.fn().mockImplementation((_orgId: string, id: string) =>
        Promise.resolve(id === 'local-1' ? localConfig : r2Config)
      ),
      findByOrg: vi.fn().mockResolvedValue([r2Config, localConfig]),
      findSourceMediaPage: vi.fn().mockResolvedValue([
        {
          id: 'm1',
          name: 'a.png',
          path: 'https://cdn.example/old.png',
          type: 'image',
          fileSize: 3,
          storageProviderId: 'r2-1',
        },
      ]),
      findMountFolder: vi.fn(),
      createMountFolder: vi.fn(),
    });
    const resolution = makeResolution({
      resolveStorage: vi.fn((id: string) =>
        id === 's3' ? platformAdapter : r2Adapter
      ),
    });
    const service = makeStorageService(
      repo,
      { create: vi.fn() } as unknown as AuditService,
      resolution
    );

    const res = await service.migrate('r2-1', 'local-1', 'org-1');

    expect(res).toMatchObject({ migrated: 1, failed: 0 });
    expect(resolution.resolveStorage).toHaveBeenCalledWith(
      's3',
      expect.objectContaining({
        orgId: 'org-1',
        extras: expect.objectContaining({ tenantId: 'org-1' }),
      })
    );
    expect(resolution.resolveStorage).not.toHaveBeenCalledWith(
      'local',
      expect.anything()
    );
    expect(platformAdapter.writeBuffer).toHaveBeenCalled();
    // Verification reads the new object back through the same platform base.
    expect(platformAdapter.readFile).toHaveBeenCalledWith(
      'https://postmill.fsn1.your-objectstorage.com/org-1/2026/01/02/new.png'
    );
    // LOCAL targets stay at the platform root — no provider mount folder.
    expect(repo.findMountFolder).not.toHaveBeenCalled();
    expect(repo.createMountFolder).not.toHaveBeenCalled();
    expect(repo.updateMediaLocation).toHaveBeenCalledWith(
      'org-1',
      'm1',
      'https://postmill.fsn1.your-objectstorage.com/org-1/2026/01/02/new.png',
      null,
      null
    );
    expect(r2Adapter.removeFile).toHaveBeenCalledWith(
      'https://cdn.example/old.png'
    );
  });

  it('applies the hosted quota when a LOCAL target resolves to platform S3', async () => {
    const platformAdapter = {
      type: StorageProviderType.S3,
      readFile: vi.fn().mockResolvedValue(Buffer.from('abc')),
      writeBuffer: vi.fn().mockResolvedValue('new-path'),
      removeFile: vi.fn(),
      getUsageBytes: vi.fn(),
    };
    const r2Adapter = {
      type: StorageProviderType.CLOUDFLARE_R2,
      readFile: vi.fn().mockResolvedValue(Buffer.from('abc')),
      writeBuffer: vi.fn(),
      removeFile: vi.fn().mockResolvedValue(undefined),
      getUsageBytes: vi.fn(),
    };
    const repo = makeRepo({
      findById: vi.fn().mockImplementation((_orgId: string, id: string) =>
        Promise.resolve(id === 'local-1' ? localConfig : r2Config)
      ),
      findByOrg: vi.fn().mockResolvedValue([r2Config, localConfig]),
      findSourceMediaPage: vi.fn().mockResolvedValue([
        {
          id: 'm1',
          name: 'a.png',
          path: 'https://cdn.example/old.png',
          type: 'image',
          fileSize: 3,
          storageProviderId: 'r2-1',
        },
      ]),
    });
    const resolution = makeResolution({
      resolveStorage: vi.fn((id: string) =>
        id === 's3' ? platformAdapter : r2Adapter
      ),
    });
    const service = makeStorageService(
      repo,
      { create: vi.fn() } as unknown as AuditService,
      resolution
    );
    const hostedQuota = vi
      .spyOn(service, 'assertWithinQuotaForMove')
      .mockResolvedValue(undefined);

    const res = await service.migrate('r2-1', 'local-1', 'org-1');

    expect(res).toMatchObject({ migrated: 1, failed: 0 });
    expect(hostedQuota).toHaveBeenCalledTimes(1);
    // #KAN-1900: the move check discounts the row being moved.
    expect(hostedQuota).toHaveBeenCalledWith('org-1', 3, 'm1');
  });
});

describe('StorageService — folder provider binding (KAN-1435)', () => {
  const cloud = {
    ...localConfig,
    id: 'r2-1',
    type: StorageProviderType.CLOUDFLARE_R2,
    mounted: true,
  };

  it('accepts an org-owned mounted config', async () => {
    const repo = makeRepo({ findById: vi.fn().mockResolvedValue(cloud) });
    const service = makeStorageService(repo);

    await expect(
      service.assertFolderProviderBinding('r2-1', 'org-1')
    ).resolves.toMatchObject({ id: 'r2-1' });
  });

  it('rejects an unmounted config with 400', async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue({ ...cloud, mounted: false }),
    });
    const service = makeStorageService(repo);

    await expect(
      service.assertFolderProviderBinding('r2-1', 'org-1')
    ).rejects.toMatchObject({ status: 400 });
  });

  it('treats another org’s config as not found (404)', async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue({ ...cloud, organizationId: 'org-2' }),
    });
    const service = makeStorageService(repo);

    await expect(
      service.assertFolderProviderBinding('r2-1', 'org-1')
    ).rejects.toMatchObject({ status: 404 });
  });

});

describe('StorageService — file storage provenance (KAN-1171)', () => {
  const cloud = {
    ...localConfig,
    id: 'r2-1',
    type: StorageProviderType.CLOUDFLARE_R2,
    bucket: 'byo-bucket',
  };

  it('resolves a File through its recorded provider, not its folder', async () => {
    const repo = makeRepo({ findById: vi.fn().mockResolvedValue(cloud) });
    const resolution = makeResolution();
    const service = makeStorageService(repo, undefined, resolution);

    const result = await service.resolveAdapterForFile(
      { folderId: 'platform-folder', storageProviderId: 'r2-1' },
      'org-1'
    );

    expect(result.configId).toBe('r2-1');
    expect(repo.findFolderWithProvider).not.toHaveBeenCalled();
    expect(resolution.resolveStorage).toHaveBeenCalledWith(
      'cloudflare_r2',
      expect.objectContaining({ orgId: 'org-1' })
    );
  });

  it('treats a null provider as platform storage even when the folder is BYO', async () => {
    const repo = makeRepo();
    const service = makeStorageService(repo);
    const base = vi
      .spyOn(service, 'getBaseAdapterForOrg')
      .mockResolvedValue(adapterMock as any);

    const result = await service.resolveAdapterForFile(
      { folderId: 'byo-folder', storageProviderId: null },
      'org-1'
    );

    expect(result).toEqual({ adapter: adapterMock, configId: null });
    expect(base).toHaveBeenCalledWith('org-1', true);
    expect(repo.findFolderWithProvider).not.toHaveBeenCalled();
  });

  it('fails loudly instead of silently repointing when the provider row is gone', async () => {
    const repo = makeRepo({ findById: vi.fn().mockResolvedValue(undefined) });
    const service = makeStorageService(repo);

    await expect(
      service.resolveAdapterForFile(
        { folderId: 'folder-1', storageProviderId: 'deleted-provider' },
        'org-1'
      )
    ).rejects.toMatchObject({ status: 409 });
  });

  it('walks the folder ancestry to find the mount-root provider', async () => {
    const repo = makeRepo({
      findFolderWithProvider: vi.fn().mockImplementation((id: string) =>
        Promise.resolve(
          id === 'child'
            ? { id: 'child', organizationId: 'org-1', storageProviderId: null, parentId: 'root' }
            : { id: 'root', organizationId: 'org-1', storageProviderId: 'r2-1', parentId: null }
        )
      ),
      findById: vi.fn().mockImplementation((_orgId: string, id: string) =>
        Promise.resolve(id === 'r2-1' ? cloud : undefined)
      ),
    });
    const service = makeStorageService(repo);

    await expect(
      service.resolveStorageConfigIdForFolder('child', 'org-1')
    ).resolves.toBe('r2-1');
    await expect(
      service.resolveStorageConfigIdForFolder(null, 'org-1')
    ).resolves.toBeNull();
  });

  it('refuses to delete a provider that still holds files', async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue(cloud),
      countFilesByProvider: vi.fn().mockResolvedValue(3),
    });
    const service = makeStorageService(repo);

    await expect(service.deleteConfig('r2-1', 'org-1')).rejects.toMatchObject({
      status: 400,
    });
    expect(repo.delete).not.toHaveBeenCalled();
  });

  it('refuses writes into a non-empty mount root after unmount, but keeps reads working', async () => {
    const unmounted = { ...cloud, mounted: false };
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue(unmounted),
      findFolderWithProvider: vi.fn().mockResolvedValue({
        id: 'root-1',
        organizationId: 'org-1',
        parentId: null,
        storageProviderId: 'r2-1',
      }),
      // Non-empty root: the repository keeps it attached.
      removeEmptyMountFolders: vi.fn().mockResolvedValue(undefined),
      update: vi.fn().mockResolvedValue(unmounted),
    });
    const service = makeStorageService(repo);

    await service.unmount('r2-1', 'org-1');

    await expect(
      service.resolveAdapterForFolderWithConfigId('root-1', 'org-1', { forWrite: true })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      service.resolveStorageConfigIdForFolder('root-1', 'org-1', { forWrite: true })
    ).rejects.toMatchObject({ status: 400 });
    // Reads and moves out still resolve the real backend.
    await expect(
      service.resolveStorageConfigIdForFolder('root-1', 'org-1')
    ).resolves.toBe('r2-1');
  });

  it('normalizes a LOCAL config to platform provenance when the base is local', async () => {
    const repo = makeRepo({
      findById: vi.fn().mockImplementation((_orgId: string, id: string) =>
        Promise.resolve(id === 'local-1' ? localConfig : id === 'r2-1' ? cloud : undefined)
      ),
    });
    const service = makeStorageService(repo);

    await expect(service.normalizeStorageProviderId('org-1', 'local-1')).resolves.toBeNull();
    await expect(service.normalizeStorageProviderId('org-1', 'r2-1')).resolves.toBe('r2-1');
    await expect(service.normalizeStorageProviderId('org-1', null)).resolves.toBeNull();
  });
});

describe('StorageService — path owner tenant scoping', () => {
  it("does not resolve another org's platform path to the base adapter", async () => {
    const service = makeStorageService(makeRepo());
    await expect(
      service.resolveAdapterForPathWithConfigId(
        'https://app.postmill.ai/uploads/org-2/2026/01/15/secret.png',
        'org-1',
      ),
    ).resolves.toBeNull();
  });
});

describe('StorageService — storage path ownership (KAN-1886)', () => {
  const envKeys = [
    'STORAGE_PROVIDER',
    'S3_ACCESS_KEY_ID',
    'S3_SECRET_ACCESS_KEY',
    'S3_BUCKET',
    'S3_REGION',
    'S3_ENDPOINT',
    'S3_PUBLIC_URL',
    'FRONTEND_URL',
  ];
  const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));

  beforeEach(() => {
    Object.assign(process.env, {
      STORAGE_PROVIDER: 's3',
      S3_ACCESS_KEY_ID: 'access',
      S3_SECRET_ACCESS_KEY: 'secret',
      S3_BUCKET: 'platform-bucket',
      S3_REGION: 'fsn1',
      S3_ENDPOINT: 'https://fsn1.your-objectstorage.com',
      S3_PUBLIC_URL: 'https://platform.example.com',
      FRONTEND_URL: 'https://app.postmill.ai',
    });
  });

  afterEach(() => {
    for (const key of envKeys) {
      const value = originalEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const byoConfig = (id: string, publicUrl: string) => ({
    ...localConfig,
    id,
    type: StorageProviderType.CLOUDFLARE_R2,
    bucket: `bucket-${id}`,
    publicUrl,
  });

  it('resolves the org config that owns the path, not the destination folder', async () => {
    const config = byoConfig('r2-a', 'https://cdn-a.example.com');
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([config]),
      findById: vi.fn().mockResolvedValue(config),
    });
    const resolution = makeResolution();
    const service = makeStorageService(repo, undefined, resolution);

    const result = await service.resolveAdapterForPath(
      'org-1',
      'https://cdn-a.example.com/abc.png',
    );

    expect(result?.configId).toBe('r2-a');
    expect(resolution.resolveStorage).toHaveBeenCalledWith(
      'cloudflare_r2',
      expect.objectContaining({ orgId: 'org-1', extras: expect.objectContaining({ publicUrl: 'https://cdn-a.example.com' }) }),
    );
  });

  it('prefers the longest matching prefix when configs overlap', async () => {
    const broad = byoConfig('broad', 'https://cdn.example.com');
    const narrow = byoConfig('narrow', 'https://cdn.example.com/tenant-b');
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([broad, narrow]),
      findById: vi.fn((_org: string, id: string) => Promise.resolve(id === 'narrow' ? narrow : broad)),
    });
    const service = makeStorageService(repo);

    const result = await service.resolveAdapterForPath(
      'org-1',
      'https://cdn.example.com/tenant-b/file.png',
    );

    expect(result?.configId).toBe('narrow');
  });

  it('falls back to the platform base for a tenant-scoped platform prefix', async () => {
    const service = makeStorageService(makeRepo());

    const result = await service.resolveAdapterForPath(
      'org-1',
      'https://platform.example.com/org-1/tenant/2026/01/01/file.png',
    );

    expect(result?.configId).toBeNull();
  });

  it("does not resolve another org's platform directory", async () => {
    const service = makeStorageService(makeRepo());

    await expect(
      service.resolveAdapterForPath(
        'org-1',
        'https://platform.example.com/org-2/tenant/2026/01/01/file.png',
      ),
    ).resolves.toBeNull();
    await expect(
      service.resolveAdapterForPath(
        'org-1',
        'https://app.postmill.ai/uploads/org-2/tenant/2026/01/01/file.png',
      ),
    ).resolves.toBeNull();
  });

  it('returns null for a path no org provider owns', async () => {
    const service = makeStorageService(makeRepo());

    await expect(
      service.resolveAdapterForPath('org-1', 'https://evil.example.com/uploads/x.png'),
    ).resolves.toBeNull();
  });

  it('derives the default virtual-hosted S3 prefix for an S3 config without publicUrl', async () => {
    const config = {
      ...localConfig,
      id: 's3-default',
      type: StorageProviderType.S3,
      bucket: 'org-bucket',
      region: 'eu-west-1',
      publicUrl: null,
    };
    const repo = makeRepo({
      findByOrg: vi.fn().mockResolvedValue([config]),
      findById: vi.fn().mockResolvedValue(config),
    });
    const service = makeStorageService(repo);
    adapterMock.getFileUrl.mockReturnValueOnce(
      'https://org-bucket.s3.eu-west-1.amazonaws.com/'
    );

    const result = await service.resolveAdapterForPath(
      'org-1',
      'https://org-bucket.s3.eu-west-1.amazonaws.com/key.png',
    );

    expect(result?.configId).toBe('s3-default');
  });
});

describe('StorageService — migration identity metadata failures (KAN-2486)', () => {
  const source = {
    id: 'src',
    organizationId: 'org-1',
    type: StorageProviderType.S3,
    version: 'v1',
    name: 'S3',
    credentials: 'enc:{}',
    region: 'us-east-1',
    bucket: 'src-bucket',
    endpoint: null,
    publicUrl: null,
  };
  const target = {
    id: 'tgt',
    organizationId: 'org-1',
    type: StorageProviderType.S3,
    version: 'v1',
    name: 'Target S3',
    credentials: 'enc:{}',
    region: 'us-east-1',
    bucket: 'tgt-bucket',
    endpoint: null,
    publicUrl: null,
  };

  it('passes the unresolved guard when storage identity metadata lookup rejects', async () => {
    (adapterMock as any).type = StorageProviderType.S3;
    adapterMock.readFile
      .mockResolvedValueOnce(Buffer.alloc(10))
      .mockResolvedValueOnce(Buffer.alloc(10));
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    adapterMock.removeFile.mockResolvedValue(undefined);
    const repo = makeRepo({
      findById: vi
        .fn()
        .mockImplementation((_orgId: string, id: string) =>
          Promise.resolve(id === 'src' ? source : target)
        ),
      findByOrg: vi.fn(async () => {
        throw new Error('metadata unavailable');
      }),
      findSourceMediaPage: vi.fn().mockResolvedValue([
        {
          id: 'm1',
          name: 'a.png',
          path: 'p1',
          type: 'image',
          fileSize: 10,
          thumbnail: 'https://cdn.example.com/thumb.png',
        },
      ]),
      findMountFolder: vi.fn().mockResolvedValue({ id: 'target-folder' }),
    });
    const service = makeStorageService(repo);

    const res = await service.migrate('src', 'tgt', 'org-1');

    expect(res.migrated).toBe(1);
    expect(res.failed).toBe(0);
    expect(repo.updateMediaLocation).toHaveBeenCalledWith(
      'org-1',
      'm1',
      'new-path',
      'target-folder',
      'tgt',
      { unresolved: true },
    );
  });

  it('preserves a committed destination when the identity-aware repoint throws after commit (KAN-2563)', async () => {
    (adapterMock as any).type = StorageProviderType.S3;
    adapterMock.readFile
      .mockResolvedValueOnce(Buffer.alloc(10))
      .mockResolvedValueOnce(Buffer.alloc(10));
    adapterMock.writeBuffer.mockResolvedValue('new-path');
    adapterMock.removeFile.mockResolvedValue(undefined);
    const repo = makeRepo({
      findById: vi
        .fn()
        .mockImplementation((_orgId: string, id: string) =>
          Promise.resolve(id === 'src' ? source : target)
        ),
      findByOrg: vi.fn(async () => {
        throw new Error('metadata unavailable');
      }),
      findSourceMediaPage: vi.fn().mockResolvedValue([
        {
          id: 'm1',
          name: 'a.png',
          path: 'p1',
          type: 'image',
          fileSize: 10,
          thumbnail: 'https://cdn.example.com/thumb.png',
        },
      ]),
      findMountFolder: vi.fn().mockResolvedValue({ id: 'target-folder' }),
      findMediaLocation: vi.fn().mockResolvedValue({ path: 'new-path' }),
      updateMediaLocation: vi.fn().mockRejectedValue(new Error('response lost')),
    });
    const service = makeStorageService(repo);

    const res = await service.migrate('src', 'tgt', 'org-1');

    expect(res.migrated).toBe(1);
    expect(res.failed).toBe(0);
    expect(repo.updateMediaLocation).toHaveBeenCalledWith(
      'org-1',
      'm1',
      'new-path',
      'target-folder',
      'tgt',
      { unresolved: true },
    );
    expect(repo.findMediaLocation).toHaveBeenCalledWith('org-1', 'm1');
    // Source identity metadata is unavailable in this fixture, so the
    // reference guard fails closed and retains the source alongside the
    // committed destination.
    expect(adapterMock.removeFile).not.toHaveBeenCalledWith('p1');
    expect(adapterMock.removeFile).not.toHaveBeenCalledWith('new-path');
  });
});
