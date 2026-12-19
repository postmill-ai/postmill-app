import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { Readable } from 'stream';
import { OrgArchiveWriter } from './org-portability.archive';
import {
  createOrgArchiveKey,
  encryptOrgSecretRefs,
  orgManifestMac,
  wrapOrgArchiveKey,
} from './org-portability.crypto';
import {
  ORG_EXPORT_SCHEMA,
  ORG_EXPORT_SCHEMA_V1,
  type OrgPortabilityManifest,
} from './org-portability.types';
import { extractOrgArchive, readOrgArchiveManifest, readOrgDomainRows, validateOrgArchive } from './org-import-archive';
import { orgPortabilityDomainNames, orgPortabilityImportOrder } from './org-portability.domains';

const passphrase = 'import validation passphrase';
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const makeArchive = async (options: {
  schema?: string;
  domainCount?: number;
  tamperAsset?: boolean;
  tamperDomainHash?: boolean;
  unsafeEntry?: boolean;
  duplicateEntry?: boolean;
  missingAsset?: boolean;
  unexpectedAsset?: boolean;
  fontWithoutSource?: boolean;
  /** Legacy pre-exclusion export still carries a `domains/TemplateStoreSubmission.ndjson` entry. */
  legacySubmissions?: number;
  tamperLegacyHash?: boolean;
  legacyPairingDomain?: boolean;
} = {}) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'org-import-validation-'));
  dirs.push(dir);
  const file = path.join(dir, 'export.zip');
  const key = createOrgArchiveKey();
  const keyWrap = wrapOrgArchiveKey(key, passphrase);
  const body = Buffer.from('asset bytes');
  const sha256 = createHash('sha256').update(body).digest('hex');
  const domainBody = Buffer.from('{"id":"org-1"}\n');
  const domainHash = createHash('sha256').update(domainBody).digest('hex');
  const legacyRows = options.legacySubmissions ?? 0;
  const legacyDomain = options.legacySubmissions !== undefined;
  const legacyBody = Buffer.from(
    Array.from({ length: legacyRows }, (_, index) => JSON.stringify({ id: `submission-${index}` }) + '\n').join(''),
  );
  const legacyHash = createHash('sha256').update(legacyBody).digest('hex');
  const manifestLegacyHash = options.tamperLegacyHash ? legacyHash.replace(/^./, '0') : legacyHash;
  const pairingBody = Buffer.from('{"id":"pairing-1","organizationId":"org-1"}\n');
  const pairingHash = createHash('sha256').update(pairingBody).digest('hex');
  const core: Omit<OrgPortabilityManifest, 'integrity'> = {
    schema: (options.schema || ORG_EXPORT_SCHEMA) as typeof ORG_EXPORT_SCHEMA,
    appVersion: 'v1.4.0',
    createdAt: new Date().toISOString(),
    source: { organizationId: 'org-1', name: 'Example' },
    counts: {
      organization: options.domainCount ?? 1,
      ...(options.legacyPairingDomain ? { TemplateStorePairing: 1 } : {}),
      assets: options.missingAsset ? 0 : 1,
      ...(options.missingAsset ? { missingAssets: 1 } : {}),
      ...(legacyDomain ? { TemplateStoreSubmission: legacyRows } : {}),
    },
    domains: {
      organization: options.tamperDomainHash ? domainHash.replace(/^./, '0') : domainHash,
      ...(legacyDomain ? { TemplateStoreSubmission: manifestLegacyHash } : {}),
      ...(options.legacyPairingDomain ? { TemplateStorePairing: pairingHash } : {}),
    },
    assets: {
      'file-1': options.missingAsset ? {
        fileId: 'file-1', sha256: '', size: String(body.length), mime: 'application/octet-stream', missing: true,
      } : {
        fileId: 'file-1', sha256, size: String(body.length), mime: 'application/octet-stream',
      },
      ...(options.fontWithoutSource ? {
        'font:brand-1:0': {
          fileId: 'font:brand-1:0', sha256, size: String(body.length), mime: 'font/ttf', kind: 'font' as const,
        },
      } : {}),
    },
    crypto: { ...keyWrap, secrets: encryptOrgSecretRefs([], key) },
  };
  const writer = await OrgArchiveWriter.create(file);
  await writer.addNdjson('domains/organization.ndjson', (async function* () {
    yield { id: 'org-1' };
  })());
  if (legacyDomain) {
    await writer.addNdjson('domains/TemplateStoreSubmission.ndjson', (async function* () {
      for (let index = 0; index < legacyRows; index++) yield { id: `submission-${index}` };
    })());
  }
  if (options.legacyPairingDomain) {
    await writer.addNdjson('domains/TemplateStorePairing.ndjson', (async function* () {
      yield { id: 'pairing-1', organizationId: 'org-1' };
    })());
  }
  if (!options.missingAsset) {
    await writer.addAsset(`assets/${sha256}`, Readable.from([options.tamperAsset ? Buffer.from('xxxxxxxxxxx') : body]), () => undefined);
  }
  if (options.unexpectedAsset) {
    const extra = createHash('sha256').update('extra').digest('hex');
    await writer.addAsset(`assets/${extra}`, Readable.from(['extra']), () => undefined);
  }
  await writer.addJson('manifest.json', {
    ...core,
    integrity: { algorithm: 'hmac-sha256', mac: orgManifestMac(core, key) },
  });
  if (options.unsafeEntry) await writer.addJson('../escape.json', {});
  if (options.duplicateEntry) await writer.addJson('domains/organization.ndjson', { duplicate: true });
  await writer.finish();
  key.fill(0);
  return file;
};

describe('validateOrgArchive', () => {
  it('validates streaming domains and asset hashes with the passphrase', async () => {
    const file = await makeArchive();
    const result = await validateOrgArchive(file, passphrase);
    expect(result.manifest.schema).toBe(ORG_EXPORT_SCHEMA);
    expect(result.domainCounts).toEqual({ organization: 1 });
    expect(readOrgArchiveManifest(file).source).toEqual({ organizationId: 'org-1', name: 'Example' });
    expect(readFileSync(file).length).toBeGreaterThan(0);
  });

  it('continues to accept v1 archives', async () => {
    const file = await makeArchive({ schema: ORG_EXPORT_SCHEMA_V1 });
    const result = await validateOrgArchive(file, passphrase);
    expect(result.manifest.schema).toBe(ORG_EXPORT_SCHEMA_V1);
  });

  it('accepts pre-exclusion archives that still carry an empty Template Store submission domain', async () => {
    expect(orgPortabilityDomainNames()).not.toContain('TemplateStoreSubmission');
    expect(orgPortabilityImportOrder()).not.toContain('TemplateStoreSubmission');

    const result = await validateOrgArchive(await makeArchive({ legacySubmissions: 0 }), passphrase);
    expect(result.manifest.domains.TemplateStoreSubmission).toBeDefined();
    expect(result.domainCounts.TemplateStoreSubmission).toBe(0);
  });

  it('accepts a legacy Template Store submission domain that still has rows', async () => {
    const file = await makeArchive({ legacySubmissions: 1 });
    const result = await validateOrgArchive(file, passphrase);
    expect(result.domainCounts.TemplateStoreSubmission).toBe(1);

    const extraction = await extractOrgArchive(file, path.dirname(file));
    expect(extraction.domainPaths.TemplateStoreSubmission).toBeDefined();
    expect(orgPortabilityImportOrder()).not.toContain('TemplateStoreSubmission');
  });

  it('still verifies the legacy Template Store submission domain against the manifest', async () => {
    expect(await validateOrgArchive(await makeArchive({ legacySubmissions: 1, tamperLegacyHash: true }), passphrase)
      .catch((error) => error.message)).toContain('domain TemplateStoreSubmission hash');
  });

  it('accepts pre-exclusion archives that still contain a Template Store pairing without importing it', async () => {
    const file = await makeArchive({ legacyPairingDomain: true });
    const result = await validateOrgArchive(file, passphrase);
    expect(result.domainCounts).toMatchObject({ organization: 1, TemplateStorePairing: 1 });
    expect(orgPortabilityDomainNames()).not.toContain('TemplateStorePairing');
  });

  it('rejects a wrong passphrase, asset tampering and domain tampering', async () => {
    expect(await validateOrgArchive(await makeArchive(), 'wrong passphrase').catch((error) => error.message))
      .toContain('passphrase is incorrect');
    expect(await validateOrgArchive(await makeArchive({ tamperAsset: true }), passphrase).catch((error) => error.message))
      .toContain('hash');
    expect(await validateOrgArchive(await makeArchive({ tamperDomainHash: true }), passphrase).catch((error) => error.message))
      .toContain('domain organization hash');
  });

  it('rejects unsafe paths and duplicate entries', async () => {
    expect(await validateOrgArchive(await makeArchive({ unsafeEntry: true }), passphrase).catch((error) => error.message))
      .toContain('unsafe entry path');
    expect(await validateOrgArchive(await makeArchive({ duplicateEntry: true }), passphrase).catch((error) => error.message))
      .toContain('duplicate entry');
  });

  it('rejects unsupported versions, domain count mismatches and unexpected assets', async () => {
    expect(await validateOrgArchive(await makeArchive({ schema: 'postmill.org-export.v2' }), passphrase).catch((error) => error.message))
      .toContain('not supported');
    expect(await validateOrgArchive(await makeArchive({ domainCount: 2 }), passphrase).catch((error) => error.message))
      .toContain('count does not match');
    expect(await validateOrgArchive(await makeArchive({ unexpectedAsset: true }), passphrase).catch((error) => error.message))
      .toContain('unexpected asset');
    expect(await validateOrgArchive(await makeArchive({ fontWithoutSource: true }), passphrase).catch((error) => error.message))
      .toContain('font asset metadata');
  });

  it('accepts explicitly missing source objects and extracts an archive only once', async () => {
    const file = await makeArchive({ missingAsset: true });
    const result = await validateOrgArchive(file, passphrase);
    expect(result.manifest.assets['file-1'].missing).toBe(true);
    const extraction = await extractOrgArchive(file, path.dirname(file));
    try {
      expect(extraction.manifest.source.organizationId).toBe('org-1');
      expect(await readOrgDomainRows(extraction, 'organization')).toEqual([{ id: 'org-1' }]);
      expect(Object.keys(extraction.assetPaths)).toHaveLength(0);
    } finally {
      rmSync(extraction.directory, { recursive: true, force: true });
    }
  });
});
