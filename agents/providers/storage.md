# Adding a storage provider

Storage providers are kernel packages under `libraries/providers/<id>` that implement `StorageCapability` and are backed by per-org `StorageProviderConfig` rows. Eleven of the fourteen existing storage packages are one-file factories built on `makeS3StorageModule`; a new S3-compatible provider is ~25 lines plus registration. See `agents/providers/overview.md` for the universal kernel steps; this doc covers only the storage-specific contract, the Prisma enum quirk, and the settings UI touchpoints.

## Contract: `StorageCapability`

Defined in `libraries/providers/kernel/src/domains/storage.ts`, re-exported from `@postmill-ai/provider-kernel`:

```ts
export interface StorageUploadProvider {
  uploadSimple(path: string): Promise<string>;       // URL or data: URL in, public URL out
  uploadFile(file: unknown): Promise<unknown>;       // multipart-style file object in
  removeFile(filePath: string): Promise<void>;
}

export interface StorageCapability extends StorageUploadProvider {
  readonly type: string;                             // == StorageProviderType enum value, e.g. 'BACKBLAZE_B2'
  testConnection(): Promise<{ ok: boolean; error?: string }>;
  listFiles(prefix?: string): Promise<StorageFileEntry[]>;
  getFileUrl(key: string): string;                   // sync; uses publicUrl when set
  deleteFile(key: string): Promise<void>;
  getUsageBytes(): Promise<bigint | null>;           // null = unknown
  writeBuffer(buffer: Buffer, contentType?: string): Promise<string>;
  writeFileStream(path: string, contentType?: string): Promise<string>;
  readFile(pathOrKey: string): Promise<Buffer>;
  readFileStream(pathOrKey: string): Promise<Readable>;
}
```

`StorageFileEntry` = `{ key, name, size, mimeType, lastModified }`. The conformance harness (`runDomainConformance('storage', …)`) requires all twelve methods — see Tests below. `readFileStream` must use the same key mapping and tenant confinement as `readFile`; large video thumbnails depend on it to avoid whole-object buffering. `writeFileStream` applies `STORED_ARTIFACT_ALLOWED_MIME` and streams disk input without the image/video-only `uploadFile` path.

## Fast path: `makeS3StorageModule`

`libraries/providers/kernel/src/domains/storage-helpers.ts` exports `S3StorageBase` (full `StorageCapability` over `@aws-sdk/client-s3`: mime-sniffed uploads, `HeadBucket` test, paginated list/usage) and the module factory:

```ts
export interface S3StorageModuleConfig {
  type: string;                       // StorageProviderType enum value; also providerId = type.toLowerCase()
  displayName: string;
  credentialFields: CredentialField[];
  resolveRegion?: (region: string | undefined) => string;
  resolveEndpoint?: (region: string, endpoint: string | undefined) => string | undefined;
}
```

The returned capability lazily constructs `S3StorageBase` on first use (`create()` never throws — required for conformance) and validates required `credentialFields` before constructing. `region`/`bucket`/`endpoint`/`publicUrl` arrive via `ctx.extras` (see DB section); credentials via `ctx.credentials`; outbound HTTP for `uploadSimple` via `ctx.fetch` (SafeFetchPort — never import bare `fetch`).

Complete minimal package, modeled on `libraries/providers/backblaze-b2`:

```
libraries/providers/<id>/
  package.json            # name @postmill-ai/provider-<id>, main/types src/index.ts,
                          # dep @postmill-ai/provider-kernel: workspace:*, script test: vitest run
  src/index.ts            # default-exports [<id>StorageModule]
  src/v1/index.ts         # export { <id>StorageModule } from './storage.adapter';
  src/v1/metadata.ts      # ProviderMetadata (see below)
  src/v1/storage.adapter.ts
```

`src/v1/storage.adapter.ts`:

```ts
import { metadata as providerMetadata } from './metadata';
import { makeS3StorageModule } from '@postmill-ai/provider-kernel';

export const exampleStorageModule = makeS3StorageModule({
  type: 'EXAMPLE',                                        // must match the Prisma enum value
  displayName: 'Example Storage',
  credentialFields: [
    { key: 'accessKeyId', label: 'Access Key ID', type: 'password', required: true },
    { key: 'secretAccessKey', label: 'Secret Access Key', type: 'password', required: true },
  ],
  resolveRegion: (region) => region || 'us-east-1',
  resolveEndpoint: (region, endpoint) =>
    endpoint || `https://s3.${region}.example.com`,
});

exampleStorageModule.metadata = providerMetadata;
```

`src/v1/metadata.ts` (copy the sibling shape exactly — storage providers declare `kind: 'action'`, `domains: []`):

```ts
import { ProviderMetadata } from '@postmill-ai/provider-kernel';

export const metadata: ProviderMetadata = {
  website: 'https://example.com/',
  description: { en: 'Example Storage — S3-compatible object storage.' },
  id: 'example',                 // matches manifest.providerId (type.toLowerCase())
  displayName: 'example',
  kind: 'action',
  domains: [],
  hasModelList: false,
  mediaCategories: [],
};
```

Factory users today (11): `s3`, `backblaze-b2`, `idrive-e2`, `wasabi`, `digitalocean-spaces`, `hetzner`, `storj`, `scaleway`, `vultr`, `linode`, `s3-compatible`. `vultr` shows a package can carry a second domain module (`ai.adapter.ts`) alongside the storage one.

## Bespoke exceptions

Write a bespoke adapter (implement `StorageCapability` + hand-roll the `ProviderModule`, as in `cloudflare-r2/src/v1/storage.adapter.ts`) only when the factory can't express the provider:

| Package | Why bespoke |
|---|---|
| `cloudflare-r2` | Adds multipart upload (`createMultipartUpload`, `prepareUploadParts`, `completeMultipartUpload`, `abortMultipartUpload`, `listParts`, `signPart`) with presigned URLs; region is `'auto'`; endpoint is mandatory |
| `local` | Writes to the local filesystem; no credentials; tenant-scoped directories |
| `medialocker` | REST API (presign upload/download), not S3 protocol |

Even bespoke adapters reuse kernel helpers `parseDataUrl`, `fromBuffer`, `fromFile`, and `detectTextDocument` (exported from `@postmill-ai/provider-kernel`) and the same mime allowlists. The allowlists in `S3StorageBase` are a security invariant: uploads are restricted to image/video/audio/font mimes plus PDF and the five supported text-document types (`ALLOWED_MIME_TYPES`). Because file-type cannot sniff plain text, every `uploadFile` implementation must fall back to `detectTextDocument`; it admits only known extensions with NUL-free valid UTF-8 and confines disk reads to the temporary upload directory. `writeBuffer` uses `STORED_ARTIFACT_ALLOWED_MIME` (adds webm, `text/plain`, `application/json`, and `font/ttf`/`font/otf`/`font/woff2`) so a provider cannot land `text/html` in an org bucket. Preserve equivalent gating in bespoke code.

## Prisma enum quirk (critical)

A new storage provider requires a **new `StorageProviderType` enum value** in `libraries/nestjs-libraries/src/database/prisma/schema.prisma` (enum at line 815; current values: `LOCAL`, `S3`, `CLOUDFLARE_R2`, `BACKBLAZE_B2`, `IDRIVE_E2`, `WASABI`, `DIGITALOCEAN_SPACES`, `HETZNER`, `STORJ`, `SCALEWAY`, `VULTR`, `LINODE`, `S3_COMPATIBLE`, `MEDIALOCKER`) **plus a committed migration**:

```sql
-- AlterEnum
ALTER TYPE "StorageProviderType" ADD VALUE 'EXAMPLE';
```

Precedent: `migrations/20260714150606_add_medialocker_storage_type/migration.sql`. Follow the migration workflow in `agents/database.md` (edit schema → `pnpm run prisma-migrate-dev` → diff/check → deploy). The enum value must exactly equal the factory's `type` (`'EXAMPLE'`), because:

- `StorageService.#storageTypeToKernelId` (`libraries/nestjs-libraries/src/database/prisma/storage/storage.service.ts:121`) maps the enum to the kernel providerId via `type.toLowerCase()` — underscores preserved (`BACKBLAZE_B2` → `backblaze_b2`), matching the factory's `providerId: cfg.type.toLowerCase()`.
- `CreateStorageConfigDto` (`libraries/nestjs-libraries/src/dtos/providers/provider-config.dtos.ts:159`) validates `type` with `@IsEnum(StorageProviderType)` — the new enum value automatically passes the global validation pipe; no DTO change needed.

## DB: `StorageProviderConfig`

`schema.prisma:832` — one row per org per configured instance:

| Column | Role |
|---|---|
| `type` / `version` | `StorageProviderType` + pinned version (`@default("v1")`) |
| `credentials` | Encrypted JSON (`EncryptionService`, AES-GCM); keys = the module's `credentialFields` |
| `region`, `bucket`, `endpoint`, `publicUrl` | Top-level config columns |
| `mounted`, `quotaBytes`, `defaultFolderId`, `accountFingerprint` | Mount/quota/folder binding; `@@unique([organizationId, accountFingerprint])` |
| `lastHealthCheck`, `lastHealthError` | Written by `testConnection` flows |

Mount semantics: `StorageService.createAndTestConfig` **auto-mounts** a non-LOCAL config once its connection test passes (same `mount()` flow as the UI's Mount button — `mounted: true` plus the mount-root `FileFolder`, audited); a failed test rolls the row back instead. A config then stays mounted until an explicit unmount — no health-check or other path flips the flag. The Mount/Unmount buttons in the settings UI remain for previously-unmounted configs and for taking a config offline.

File provenance: every `File` row carries `storageProviderId` — the `StorageProviderConfig` that holds its bytes, or `NULL` for the platform base. It is written when the object is stored (`FileService.saveFile` / `saveGeneratedMedia`) and is the source of truth for reads, deletes and moves (`StorageService.resolveAdapterForFile`), because a folder can be detached or re-parented without moving the bytes. A `LOCAL` config that is the local platform base is normalized to `NULL` provenance, so platform folders and local-disk writes compare as the same backend; with an S3 platform base it is a distinct backend and keeps its id. Folder ancestry (`resolveAdapterForFolder`) remains the resolver for folder-scoped writes. Generated artifacts must pass the backend they wrote to; `FileService.saveGeneratedMedia` and AI Designer / Bulk Create write through the save folder's adapter and drop/ignore a client folder that resolves to a different backend rather than recording a cross-backend File. A provider that still has files cannot be deleted, and unmounting keeps non-empty mount roots attached so those files keep resolving to their backend — but writes into an unmounted provider's folder are refused with a `400` (remount or move the files first); reads, moves out and deletes still resolve through the File column.

Legacy provenance is backfilled in three committed migrations: `20261212000000_add_file_storage_provider` (nullable column + FK), `20261212000001_file_storage_provider_backfill` (folder mount root, in its own transaction so the `ACCESS EXCLUSIVE` add-column lock is not held through it), and `20261212000002_file_storage_provider_concurrent_idx` (single-statement `CREATE INDEX CONCURRENTLY`). The migration deliberately does not trust `metadata.storageProviderId` — release never rewrote it on move — so the one-time `BackfillService` step repairs generated-media rows (trashed rows included) from the stored URL, which every move rewrites, against each config's `publicUrl` / bucket and the platform prefixes. Legacy `/uploads` URLs always backfill to platform storage, including when `STORAGE_PROVIDER=s3`: the local-to-S3 cutover keeps those keys readable through the platform adapter's legacy URL without rewriting rows, so an org's `LOCAL` config row must not claim them.

The operator-selected platform base is separate from these rows: `STORAGE_PROVIDER=local|s3` (default `local`) controls root/unmounted files and generated media. `StorageService.getBaseAdapterForOrg` resolves that base through the kernel; the backward-compatible `getLocalAdapterForOrg` delegates to it. Explicit provider-bound folders still win. Platform S3 resolution adds `tenantId` and `legacyPublicUrl` extras so objects are tenant/date partitioned, usage is tenant-scoped, and old `/uploads` URLs remain readable. Platform writes with `configId: null` always retain the hosted-storage quota; BYO provider quotas remain config-scoped.

A `LOCAL` migration target is the platform base: `StorageService.migrate` resolves it through `getBaseAdapterForOrg` (via `#buildMigrationTargetAdapter`) and stamps moved rows with `NULL` provenance, so under `STORAGE_PROVIDER=s3` the bytes land on the tenant-scoped platform S3 backend (and the hosted quota applies, not the LOCAL row's BYO quota). A `LOCAL` migration source keeps its own backend: with an S3 platform base it is the LOCAL-provenance local-disk backend, so those rows are read and removed through the LOCAL adapter, not platform S3.

A migration moves an existing `File` row, so the destination hosted check discounts that row (`FileRepository.getStorageBytes` with `excludeFileId`) before adding the copied object's bytes: the row is already in the org total, and counting it again would refuse a move whose net usage fits the cap (#KAN-1900). The BYO-config quota branch is unaffected — the moving row is not on the destination provider yet.

Org-mounted S3-family adapters retain their original behavior: flat keys, last-segment key extraction from stored URLs, and unscoped listing/usage. `PlatformS3StorageBase` is selected only when `StorageService.getBaseAdapterForOrg` supplies a platform `tenantId`; it adds tenant/date partitioning, strict tenant URL/key validation, and tenant-scoped listing/usage without changing org-mounted providers. The frontend `/api/uploads` redirect reads only `STORAGE_PROVIDER` and `S3_PUBLIC_URL`; backend storage operations and the migration command require the complete `S3_*` configuration.

`StorageService.#buildAdapter` (`storage.service.ts:101`) decrypts `credentials` and calls `ProviderResolutionService.resolveStorage(providerId, { version, credentials, orgId, extras: { bucket, region, endpoint, publicUrl } })` — so the factory's `ctx.credentials` / `ctx.extras` map 1:1 to these columns. The kernel (`ProviderResolutionService`) is the sole resolution path.

## Registration (backend)

`apps/backend/src/providers.generated.ts` is **hand-maintained** (no generator script). Three edits:

1. `apps/backend/src/providers.generated.ts` — `import exampleModules from '@postmill-ai/provider-example';` (alphabetical) and spread `...exampleModules` into `providerModules`.
2. `apps/backend/package.json` — add `"@postmill-ai/provider-example": "workspace:*"` to dependencies.
3. `tsconfig.base.json` — add both path entries: `"@postmill-ai/provider-example": ["libraries/providers/example/src"]` and `"@postmill-ai/provider-example/*": ["libraries/providers/example/src/*"]`.

`pnpm-workspace.yaml` already globs `libraries/providers/*`. `libraries/providers/PROVIDERS_INVENTORY.md` claims to be machine-generated but **no generator script exists in-repo** — maintain it by hand: add the new module row and bump the `storage=14` count.

## Frontend (settings UI)

The storage settings UI does **not** read the catalog for its type lists — types are hardcoded in two files. Both must be updated:

- `apps/frontend/src/components/settings/storage/provider-form.modal.tsx`
  - `allProviderTypes` (line 14): add `{ value: 'EXAMPLE', label: 'Example Storage' }`. This drives the provider-type picker grid.
  - `TYPE_FIELD_SPECS` (line 71): **only** add an entry if the provider's credential/config fields differ from the S3 defaults (`accessKeyId`, `secretAccessKey` + `region`, `bucket`, `endpoint`, `publicUrl`). Unlisted types fall back to `DEFAULT_CREDENTIAL_SPECS` / `DEFAULT_CONFIG_SPECS`. Precedent: the `MEDIALOCKER` entry.
- `apps/frontend/src/components/settings/storage/storage.tab.tsx`
  - `PROVIDER_TYPE_LABELS` (line 99): add `EXAMPLE: 'Example Storage'`.
  - `CLOUD_TYPES` (line 118): add `'EXAMPLE'`.

The featured/catalog projection (`useProviderCatalog('storage')` → `GET /providers/catalog?domain=storage`) is sourced from registered kernel manifests — no frontend change needed for it once the module is registered in `providers.generated.ts`. `GET /providers/catalog` is authenticated; unknown `?domain=` → 400.

Icon (optional): `apps/frontend/src/components/shared/provider-icon.tsx`. Without any entry the tile falls back to a 2-letter label (`name.slice(0,2)` → `LABEL_MAP[identifier]` → `identifier.slice(0,2)`) on a deterministic palette color. To polish: add an `ICONS` glyph, a `FALLBACK_COLORS` entry, and a `LABEL_MAP` entry keyed by the enum value (e.g. `EXAMPLE: 'Ex'`).

## Tests

- Conformance spec in the new package at `src/v1/__tests__/conformance.spec.ts`, copied from `libraries/providers/cloudflare-r2/src/v1/__tests__/conformance.spec.ts`: find the storage module in the package's default export and call `runDomainConformance('storage', mod, { requiredMethods: ['uploadSimple','uploadFile','removeFile','testConnection','listFiles','getFileUrl','deleteFile','getUsageBytes','writeBuffer','writeFileStream','readFile','readFileStream'] })`.
- Repo-wide conformance: `libraries/providers/kernel/src/__tests__/all-providers.conformance.spec.ts` iterates `providerModules` — it covers the new module automatically once registered.
- Backend behavior: `apps/backend/src/api/routes/storage.controller.spec.ts` exercises `/settings/storage` CRUD/test flows.
- Run: `pnpm --filter @postmill-ai/provider-example test`, or the whole providers tree with `vitest run --root libraries/providers`. See `agents/testing.md`.

## Checklist

1. [ ] Add the `StorageProviderType` enum value in `libraries/nestjs-libraries/src/database/prisma/schema.prisma` and author the migration (`ALTER TYPE ... ADD VALUE`) per `agents/database.md`; run `pnpm run prisma-generate`.
2. [ ] Create `libraries/providers/<id>/` with `package.json`, `src/index.ts`, `src/v1/index.ts`, `src/v1/metadata.ts`, `src/v1/storage.adapter.ts` using `makeS3StorageModule` (or a bespoke `StorageCapability` only if the S3 factory genuinely doesn't fit).
3. [ ] Set the factory `type` to the exact enum value; verify `providerId` (`type.toLowerCase()`) matches `StorageService.#storageTypeToKernelId` output.
4. [ ] Register the package: import + spread in `apps/backend/src/providers.generated.ts`, dependency in `apps/backend/package.json`, two paths in `tsconfig.base.json`; run `pnpm install`.
5. [ ] Refresh `libraries/providers/PROVIDERS_INVENTORY.md` (module row + per-domain count).
6. [ ] Frontend: add the type to `allProviderTypes` in `provider-form.modal.tsx`, `PROVIDER_TYPE_LABELS` and `CLOUD_TYPES` in `storage.tab.tsx`; add `TYPE_FIELD_SPECS` only for non-default fields; optionally add icon entries in `provider-icon.tsx`.
7. [ ] Add `src/v1/__tests__/conformance.spec.ts` with `runDomainConformance('storage', …)` and all eleven required methods.
8. [ ] Run `pnpm --filter @postmill-ai/provider-<id> test` and `vitest run --root libraries/providers`; fix any conformance or metadata failures.
9. [ ] Smoke-test in the UI: Settings → Storage → Add Provider, pick the new type, save, and run Test Connection on the created config.
