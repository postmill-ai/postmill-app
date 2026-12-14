import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NotFoundException } from '@nestjs/common';
import { StorageProviderType } from '@prisma/client';

const adapterMock = {
  getUsageBytes: vi.fn(),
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
import { StorageService } from './storage.service';
import type { AuditService } from '@postmill-ai/nestjs-libraries/database/prisma/audit/audit.service';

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
};

function makeStorageService(
  repo: any,
  auditService?: AuditService,
  resolution?: ProviderResolutionService
) {
  return new StorageService(
    repo,
    auditService ?? ({ create: vi.fn() } as unknown as AuditService),
    encryption,
    resolution ?? makeResolution(),
    mockSubscriptionService as any,
    mockFileRepository as any,
  );
}

function makeResolution(overrides: Record<string, any> = {}) {
  return {
    resolveStorage: vi.fn(() => adapterMock),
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
    findFolderWithProvider: vi.fn().mockResolvedValue(null),

    getOrgQuota: vi.fn(),
    countSourceMedia: vi.fn(),
    findSourceMediaPage: vi.fn(),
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
    const service = makeStorageService(repo);

    const error = await service
      .unmount('local-1', 'org-1')
      .catch((error: unknown) => error);

    expect(error).toBeInstanceOf(NotFoundException);
    expect(error).toMatchObject({ status: 404 });
    expect(repo.removeEmptyMountFolders).not.toHaveBeenCalled();
    expect(repo.update).not.toHaveBeenCalled();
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

  it('waives the hosted meter for a TEAM org with a non-LOCAL provider mounted', async () => {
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
      findSourceMediaPage: vi.fn().mockResolvedValue(page),
    });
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
    expect(adapterMock.removeFile).toHaveBeenCalledWith('p1');
  });

  it('stamps a LOCAL target with its own provenance on an S3 platform base', async () => {
    // With STORAGE_PROVIDER=s3 the LOCAL config is a distinct backend, not the
    // platform base. A migrated row must keep pointing at it, or later reads,
    // moves and deletes would resolve to S3 while the bytes are on local disk.
    const previous = { ...process.env };
    process.env.STORAGE_PROVIDER = 's3';
    process.env.S3_ACCESS_KEY_ID = 'test-key';
    process.env.S3_SECRET_ACCESS_KEY = 'test-secret';
    process.env.S3_BUCKET = 'platform-bucket';
    process.env.S3_REGION = 'us-east-1';
    process.env.S3_PUBLIC_URL = 'https://cdn.example.com';
    try {
      const repo = repoForMigrate([
        { id: 'm1', name: 'a.png', path: 'p1', type: 'image', fileSize: 10 },
      ]);
      adapterMock.readFile.mockResolvedValue(Buffer.alloc(10));
      adapterMock.writeBuffer.mockResolvedValue('new-path');
      const service = makeStorageService(repo);

      const res = await service.migrate('src', 'tgt', 'org-1');

      expect(res).toMatchObject({ migrated: 1, failed: 0, done: true });
      expect(repo.updateMediaLocation).toHaveBeenCalledWith(
        'org-1',
        'm1',
        'new-path',
        null,
        'tgt'
      );
    } finally {
      process.env = previous;
    }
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
    expect(adapterMock.removeFile).not.toHaveBeenCalled();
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
      findSourceMediaPage: vi.fn().mockResolvedValue(page),
      findMountFolder: vi.fn().mockResolvedValue({ id: 'mount-folder' }),
    });
  }

  afterEach(() => {
    delete (adapterMock as any).type;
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

describe('StorageService — updateConfig fingerprint recompute (3.5) + audit await (6.5)', () => {
  const s3Row = {
    id: 's3-1',
    organizationId: 'org-1',
    type: StorageProviderType.S3,
    version: 'v1',
    name: 'S3',
    credentials: 'enc:{}',
    region: 'us-east-1',
    bucket: 'b',
    endpoint: null,
    publicUrl: null,
    mounted: false,
  };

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

  it('accepts both legacy upload URLs and the platform public URL', async () => {
    const service = makeStorageService(makeRepo());
    await expect(service.getOrgStoragePublicPrefixes('org-1')).resolves.toEqual([
      'https://app.postmill.ai/uploads/',
      'https://postmill.fsn1.your-objectstorage.com/',
    ]);
  });

  it('continues accepting direct bucket URLs after rollback to local', async () => {
    process.env.STORAGE_PROVIDER = 'local';
    const service = makeStorageService(makeRepo());
    await expect(service.getOrgStoragePublicPrefixes('org-1')).resolves.toEqual([
      'https://app.postmill.ai/uploads/',
      'https://postmill.fsn1.your-objectstorage.com/',
    ]);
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

    expect(quota).toHaveBeenCalledWith('org-1', 100);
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
      .spyOn(service, 'assertWithinQuota')
      .mockResolvedValue(undefined);

    const res = await service.migrate('r2-1', 'local-1', 'org-1');

    expect(res).toMatchObject({ migrated: 1, failed: 0 });
    expect(hostedQuota).toHaveBeenCalledTimes(1);
    const quotaCall = hostedQuota.mock.calls[0] as unknown[];
    expect(quotaCall.slice(0, 2)).toEqual(['org-1', 3]);
    // The platform base has no destination config id to pass.
    expect(quotaCall[2] ?? null).toBeNull();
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
