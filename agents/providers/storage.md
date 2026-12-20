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
  getFileUrl(key: string): string;                   // sync; publicUrl → endpoint → native-AWS URL
  deleteFile(key: string): Promise<void>;
  getUsageBytes(): Promise<bigint | null>;           // null = unknown
  writeBuffer(buffer: Buffer, contentType?: string): Promise<string>;
  writeFileStream(path: string, contentType?: string): Promise<string>;
  readFile(pathOrKey: string): Promise<Buffer>;
  readFileStream(pathOrKey: string): Promise<Readable>;
}
```

`StorageFileEntry` = `{ key, name, size, mimeType, lastModified }`. The conformance harness (`runDomainConformance('storage', …)`) requires all twelve methods; the exported `STORAGE_REQUIRED_METHODS` list in that module is the single source of truth — see Tests below. `readFileStream` must use the same key mapping and tenant confinement as `readFile`; large video thumbnails depend on it to avoid whole-object buffering. `writeFileStream` applies `STORED_ARTIFACT_ALLOWED_MIME` and streams disk input; `uploadFile` instead gates on `ALLOWED_MIME_TYPES` in `storage-helpers.ts` (image, video, audio and font mimes plus PDF and the five supported text-document types) and falls back to `detectTextDocument` for plain text that `file-type` cannot sniff.

`uploadSimple` accepts a data URL or a remote URL. Every adapter must read a remote body through `readRemoteUploadBody` (`kernel/src/domains/storage-helpers.ts`), not `response.arrayBuffer()`: it enforces a running 20 MB cap (`DEFAULT_REMOTE_UPLOAD_MAX_BYTES`), aborting before the whole oversized body is allocated. Exceeding the cap throws `UploadValidationError`, the same error an unsupported type raises.

Deletion errors carry meaning: `removeFile`/`deleteFile` must reject when the provider cannot confirm removal. Permanent file deletion drops the `File` row only for a confirmed-absent object (local `ENOENT`, MediaLocker's `object not found`, S3-family `NoSuchKey`); any other failure is surfaced as `502` and the row is kept so the user can retry. S3-family `DeleteObject` is idempotent, so a missing key there simply resolves successfully. Artifact cleanup that hard-deletes `File` rows (Template Store render/archive cleanup) uses the same predicate — a missing bucket, route 404, outage, or unknown error is not absence, so the row stays and cleanup is retried.

## Fast path: `makeS3StorageModule`

`libraries/providers/kernel/src/domains/storage-helpers.ts` exports `S3StorageBase` (full `StorageCapability` over `@aws-sdk/client-s3`: mime-sniffed uploads, `HeadBucket` test, paginated list/usage) and the module factory:

```ts
export interface S3StorageModuleConfig {
  type: string;                       // StorageProviderType enum value; also providerId = type.toLowerCase()
  displayName: string;
  credentialFields: CredentialField[];
  resolveRegion?: (region: string | undefined) => string;
  resolveEndpoint?: (region: string, endpoint: string | undefined) => string | undefined;
  credentialMap?: {                   // vendor key names -> S3 client authentication keys
    accessKeyId: string;
    secretAccessKey: string;
  };
}
```

The returned capability lazily constructs `S3StorageBase` on first use (`create()` never throws — required for conformance) and validates required `credentialFields` before constructing. `region`/`bucket`/`endpoint`/`publicUrl` arrive via `ctx.extras` (see DB section); credentials via `ctx.credentials`; outbound HTTP for `uploadSimple` via `ctx.fetch` (SafeFetchPort — never import bare `fetch`).

When `resolveRegion`/`resolveEndpoint` are omitted, the factory applies the shared vendor defaults from `resolveS3StorageRegion` and `resolveS3StorageEndpoint` in `storage-helpers.ts`. Built-in S3-family modules rely on those shared helpers (no per-module closures) so `StorageService` and the provenance backfill (`file-storage-provenance.ts`) resolve the exact same effective endpoint; add any new vendor default there rather than duplicating it in the adapter.

`credentialMap` defaults to the standard `accessKeyId`/`secretAccessKey` pair. Declare it when the vendor names the same credentials differently (Backblaze B2 uses `keyId`/`applicationKey`): the form, required-field validation and encrypted persistence all use the declared names, and the factory translates them into the S3 client's authentication fields when it constructs the adapter. Never make the form submit one set of names while the adapter reads another.

`S3StorageBase.getFileUrl` resolves the public base in this order: explicit `publicUrl`, then path-style `<endpoint>/<bucket>` for a custom endpoint, then the virtual-hosted `<bucket>.s3.<region>.amazonaws.com` URL only for native AWS S3 (`type === 'S3'`). A config that can derive none of these is rejected at construction, so an upload to a custom-endpoint provider never persists a fabricated amazonaws.com reference. Storj's gateway only serves signed reads, so `testConnection` rejects a Storj config without a Public URL (Linksharing or custom domain); existing rows keep reading and deleting. `StorageService.getOrgStoragePublicPrefixes` asks the resolved adapter for its base so save-media validation accepts exactly the URLs the adapter persists — except `LOCAL`, `CLOUDFLARE_R2` and `MEDIALOCKER`, which have no derivable public base (R2 returns a relative path, MediaLocker an async presigned URL) and therefore stay `publicUrl`-only.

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
});
// Add EXAMPLE's vendor region/endpoint defaults to resolveS3StorageRegion /
// resolveS3StorageEndpoint in kernel storage-helpers.ts so the factory and the
// provenance backfill share them. resolveRegion/resolveEndpoint overrides on
// makeS3StorageModule remain available for one-off behavior that the shared
// defaults cannot express.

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

Even bespoke adapters reuse kernel helpers `parseDataUrl`, `fromBuffer`, `fromFile`, `detectTextDocument`, and `resolveStoredArtifactType` (exported from `@postmill-ai/provider-kernel`) and the same mime allowlists. The allowlists in `S3StorageBase` are a security invariant: uploads are restricted to image/video/audio/font mimes plus PDF and the five supported text-document types (`ALLOWED_MIME_TYPES`). Because file-type cannot sniff plain text, every `uploadFile` implementation must fall back to `detectTextDocument`; it admits only known extensions with NUL-free valid UTF-8 and confines disk reads to the temporary upload directory. `writeBuffer` uses `STORED_ARTIFACT_ALLOWED_MIME` (the provider-artifact list: it is a superset of the upload allowlist above, adding `video/x-m4v`, `audio/mp3` and `application/zip`; PDFs and the upload text types are included so library files can move between providers) so a provider cannot land `text/html` in an org bucket. `resolveStoredArtifactType` ignores category hints such as `document`/`image` and recovers the text/document MIME from the declared content type or a UTF-8 fallback; `storedArtifactFile` also recovers it from the filename extension. Preserve equivalent gating and MIME recovery in bespoke code.

## Prisma enum quirk (critical)

A new storage provider requires a **new `StorageProviderType` enum value** in `libraries/nestjs-libraries/src/database/prisma/schema.prisma` (`enum StorageProviderType`; current values: `LOCAL`, `S3`, `CLOUDFLARE_R2`, `BACKBLAZE_B2`, `IDRIVE_E2`, `WASABI`, `DIGITALOCEAN_SPACES`, `HETZNER`, `STORJ`, `SCALEWAY`, `VULTR`, `LINODE`, `S3_COMPATIBLE`, `MEDIALOCKER`) **plus a committed migration**:

```sql
-- AlterEnum
ALTER TYPE "StorageProviderType" ADD VALUE 'EXAMPLE';
```

Precedent: `migrations/20260714150606_add_medialocker_storage_type/migration.sql`. Follow the migration workflow in `agents/database.md` (edit schema → `pnpm run prisma-migrate-dev` → diff/check → deploy). The enum value must exactly equal the factory's `type` (`'EXAMPLE'`), because:

- `storageProviderTypeToKernelId` (`libraries/helpers/src/utils/storage-provider-id.ts`, used by `StorageService` and Settings → Storage) maps the enum to the kernel providerId via `type.toLowerCase()` — underscores preserved (`BACKBLAZE_B2` → `backblaze_b2`), matching the factory's `providerId: cfg.type.toLowerCase()`.
- `CreateStorageConfigDto` (`libraries/nestjs-libraries/src/dtos/providers/provider-config.dtos.ts`) validates `type` with `@IsEnum(StorageProviderType)` — the new enum value automatically passes the global validation pipe; no DTO change needed.

## DB: `StorageProviderConfig`

`model StorageProviderConfig` in `libraries/nestjs-libraries/src/database/prisma/schema.prisma` — one row per org per configured instance:

| Column | Role |
|---|---|
| `type` / `version` | `StorageProviderType` + pinned version (`@default("v1")`) |
| `credentials` | Encrypted JSON (`EncryptionService`, AES-GCM); keys = the module's `credentialFields` |
| `region`, `bucket`, `endpoint`, `publicUrl` | Top-level config columns |
| `mounted`, `quotaBytes`, `defaultFolderId`, `accountFingerprint` | Mount/quota/folder binding; `@@unique([organizationId, accountFingerprint])` |
| `lastHealthCheck`, `lastHealthError` | Written by `testConnection` flows |

Mount semantics: `StorageService.createAndTestConfig` **auto-mounts** a non-LOCAL config once its connection test passes (same `mount()` flow as the UI's Mount button — `mounted: true` plus the mount-root `FileFolder`, audited); a failed test rolls the row back instead. A config then stays mounted until an explicit unmount — no health-check or other path flips the flag. The Mount/Unmount buttons in the settings UI remain for previously-unmounted configs and for taking a config offline. Unmounting also clears every media provider's `storageProviderId` and `storageRootFolderId` binding to that config, so later generations fall back to the org's base storage instead of writing into a detached bucket. A client-supplied `storageProviderId` on folder creation is validated by `StorageService.assertFolderProviderBinding`: it must be an org-owned **mounted** config, and the folder must be a root; mount roots are otherwise created only by `mount()`.

Edit semantics: `StorageService.updateConfig` treats an absent or empty credential field as "keep the stored value" — the submission is merged over the decrypted stored blob, so a secret-only edit cannot wipe the access key id. The account fingerprint is recomputed from that merged set, and the merged credentials plus the submitted `region`/`bucket`/`endpoint`/`publicUrl` are connection-tested **before** the write; a failed test returns 400 and leaves the stored row untouched (no update, audit, or health write). Changing a non-secret credential field (e.g. MediaLocker's API Base URL) requires re-entering every stored secret credential, so a stored secret is never sent to a newly chosen destination; the edit is rejected with 400 otherwise.

The operator-selected platform base is separate from these rows: `STORAGE_PROVIDER=local|s3` (default `local`) controls root/unmounted files and generated media. `StorageService.getBaseAdapterForOrg` resolves that base through the kernel; the backward-compatible `getLocalAdapterForOrg` delegates to it. Explicit provider-bound folders still win. Platform S3 resolution adds `tenantId` and `legacyPublicUrl` extras so objects are tenant/date partitioned, usage is tenant-scoped, and old `/uploads` URLs remain readable. Platform writes with `configId: null` always retain the hosted-storage quota; BYO provider quotas remain config-scoped. Generated media (`MediaJobLifecycleService._writeToTenantStorage`) enforces the resolved destination's quota **before** `writeBuffer` (provider quota for a BYO bucket, plus the hosted meter when the plan does not waive it) and best-effort removes the object if the `File` row cannot be persisted, so a failed generation cannot leak untracked bytes. The hosted-cap waive is destination-scoped: `assertWithinQuota(org, bytes, configId)` / `assertHostedStorageHeadroom(org, configId)` skips the hosted cap only when `configId` resolves to an org-owned non-LOCAL provider on a BYO-entitled plan — never because some unrelated provider is mounted.

File provenance: every `File` row carries `storageProviderId` — the `StorageProviderConfig` that holds its bytes, or `NULL` for the platform base. It is written when the object is stored (`FileService.saveFile` / `saveGeneratedMedia`) and is the source of truth for reads, deletes and moves (`StorageService.resolveAdapterForFile`), because a folder can be detached or re-parented without moving the bytes. Storage migration preview and processing select source rows on that column rather than the folder relation, so files in descendant folders that only inherit a mount root's backend are included; a batch loop is complete only after every matching page has been processed. Trashed rows (`deletedAt` set) are included because they still hold bytes on the source and count toward provider deletion; migration moves their path/folder/provenance while leaving `deletedAt` intact, so restoring still works and the source provider can be deleted once every row has moved. A `LOCAL` config that is the local platform base is normalized to `NULL` provenance, so platform folders and local-disk writes compare as the same backend; with an S3 platform base it is a distinct backend and keeps its id. Folder ancestry (`resolveAdapterForFolder`) remains the resolver for folder-scoped writes. Generated artifacts must pass the backend they wrote to; `FileService.saveGeneratedMedia` and AI Designer / Bulk Create write through the save folder's adapter and drop/ignore a client folder that resolves to a different backend rather than recording a cross-backend File. A provider that still has files cannot be deleted, and unmounting keeps non-empty mount roots attached so those files keep resolving to their backend — but writes into an unmounted provider's folder are refused with a `400` (remount or move the files first); reads, moves out and deletes still resolve through the File column.

Legacy provenance is backfilled in three committed migrations: `20261220000009_add_file_storage_provider` (nullable column + FK), `20261220000010_file_storage_provider_backfill` (folder mount root, in its own transaction so the `ACCESS EXCLUSIVE` add-column lock is not held through it), and `20261220000011_file_storage_provider_concurrent_idx` (single-statement `CREATE INDEX CONCURRENTLY`). The migration deliberately does not trust `metadata.storageProviderId` — release never rewrote it on move — so `BackfillService` runs a one-time, ledger-gated full repair of non-NULL provenance rows (trashed rows included) from the stored URL, which every move rewrites, against each config's `publicUrl` / bucket and the platform prefixes; it rewrites a row only when the path matches a different owner and does not also match the current provider's own prefix. A separate every-boot reconciliation fills NULL rows for organizations that own at least one non-LOCAL `StorageProviderConfig`. Legacy `/uploads` URLs always backfill to platform storage, including when `STORAGE_PROVIDER=s3`: the local-to-S3 cutover keeps those keys readable through the platform adapter's legacy URL without rewriting rows, so an org's `LOCAL` config row must not claim them.

A `LOCAL` migration target is the platform base: `StorageService.migrate` resolves it through `getBaseAdapterForOrg` (via `#buildMigrationTargetAdapter`) and stamps moved rows with `NULL` provenance, so under `STORAGE_PROVIDER=s3` the bytes land on the tenant-scoped platform S3 backend (and the hosted quota applies, not the LOCAL row's BYO quota). A `LOCAL` migration source keeps its own backend: with an S3 platform base it is the LOCAL-provenance local-disk backend, so those rows are read and removed through the LOCAL adapter, not platform S3.

The LOCAL adapter receives the same `tenantId` through `ctx.orgId` (the module passes it to `LocalStorage`). It writes `<tenantId>/YYYY/MM/DD/…` keys and confines `readFile`, `readFileStream`, `removeFile`, and `deleteFile` to `UPLOAD_DIRECTORY/<tenantId>`; a public URL whose leading key segment belongs to another tenant is rejected outright, never remapped into the caller's directory.

A migration moves an existing `File` row, so the destination hosted check discounts that row (`FileRepository.getStorageBytes` with `excludeFileId`) before adding the copied object's bytes: the row is already in the org total, and counting it again would refuse a move whose net usage fits the cap (#KAN-1900). The BYO-config quota branch is unaffected — the moving row is not on the destination provider yet.

Before provider migration or a cross-provider single/bulk move deletes the source object, it resolves the source path's concrete provider/config/bucket identity (flat-key flag plus config metadata, matching the v5 identities persisted on `File.storageIdentityKeys`) and runs the global storage-reference guard with the moved row excluded. It preserves the source bytes whenever another live or trashed `File` row in any organization references that object through any supported identity, including cross-organization flat-key aliases. A failed or unresolved guard, or unavailable/missing source identity metadata, fails closed by keeping the source object; the moved row still points at its destination copy.

The hosted-storage meter derives BYO provenance from each row's own `File.storageProviderId`, never folder ancestry — a forced folder delete unfiles rows (`folderId = NULL`) without moving their bytes. `FileRepository.getStorageBytes` takes the caller's live `byoEntitled` flag: when the current plan carries `byo_storage`, org-owned non-LOCAL provider rows are excluded while platform (`NULL`) and `LOCAL` rows stay counted; when the org is unentitled (including after a downgrade or lapsed grace window), every live byte counts against the hosted cap. `StorageService` resolves that entitlement from the live subscription for every quota/headroom/lock check, and `DashboardService.buildUsage` applies the same rule.

Org-mounted S3-family adapters retain their original behavior: flat keys, last-segment key extraction from stored URLs, and unscoped listing/usage. `PlatformS3StorageBase` is selected only when `StorageService.getBaseAdapterForOrg` supplies a platform `tenantId`; it adds tenant/date partitioning, strict tenant URL/key validation, and tenant-scoped listing/usage without changing org-mounted providers. Storage adapters expose `resolveStorageObjectKey(pathOrKey)` (flat last segment for org-mounted S3/R2/MediaLocker, tenant key for platform S3, disk path for local) so source/refusal cleanup compares object identities rather than URL spellings; refusal cleanup, permanent file deletion, and retention purge all match persisted `File.storageIdentityKeys` (canonical path, thumbnail, generated-poster and retained-original-TIFF identities) plus path/thumbnail/generated-poster/original-TIFF variants through the indexed `FileRepository.findStorageReference` lookup over the GIN identity index and the indexed raw path/thumbnail columns (excluding the row being removed). Confirmed matches are global across all organizations, while the conservative stale/unresolved guards are scoped to rows that could alias the candidate — the same organization or a provider config resolving to the same concrete bucket — so one unresolved row cannot block cleanup for unrelated tenants, while an ambiguous row in the same bucket still fails closed. Identity schema v5 persists NO unscoped basename or every-suffix keys: `path:` identifies the canonical full object path, `key:<orgId>:<relative>` relates platform aliases within one organization only, and `flat:<scope>|<basename>` is emitted only when the adapter actually uses flat keys, scoped to the concrete `provider:<configId>` and/or bucket/endpoint-derived scope (never a global `flat:shared.png` or a bare origin). Each secondary object (`thumbnail`, `generatedPosterUrl`, `originalTiffPath`) carries its own owning provider scope, and permanent delete/purge resolve each candidate path against its actual owning provider config and adapter flat-key behavior; the guard passes that owner scope, and erasure tasks resolve bucket-scoped identities from their snapshot bucket/endpoint metadata instead of the bare origin, while same-bucket directory aliases still match. Equal basenames in different directories (within the same concrete bucket), buckets, providers, or organizations therefore never alias. Cleanup fails closed when the owning config metadata needed for a flat-key candidate cannot be resolved (permanent delete returns 503, retention keeps the row, save-media/refusal cleanup keeps the object), and identity persistence never stamps a v5-complete row from a failed/partial metadata or secondary-owner lookup — it stores the `unresolved` guard without the v5 marker so the reference guard stays closed until reconciliation retries. The guard fails closed while a row in the candidate's scope lacks the current identity schema marker — permanent deletion returns a retryable 503 and retention keeps the File row unclaimed/undeleted until reconciliation heals the guard, rather than dropping the row and orphaning bytes — and reconciliation runs both at boot and on the daily retention sweep, refreshing rows (including nonempty legacy path/thumbnail-only arrays, v2/v3 unscoped or origin-scoped identities, and v4 rows missing retained-TIFF identities) with their complete v5 identities. Stored-object canonicalization collapses repeated separators and trailing slashes the way adapters resolve them, but keeps literal path characters (`+`, `@`, …) intact for org-mounted adapters; external thumbnail/poster URLs outside the organization's storage prefixes contribute no identity key, and `FileService.saveMediaInformation` rejects or canonicalizes a client thumbnail before writing identities. The Cloudflare R2 adapter strips trailing slashes from its Public URL when building object URLs. The frontend `/api/uploads` redirect reads only `STORAGE_PROVIDER` and `S3_PUBLIC_URL`; backend storage operations and the migration command require the complete `S3_*` configuration.

**Reads follow the object, writes follow the folder.** A stored path can only be read through the adapter that owns it (`StorageService.resolveAdapterForPathWithConfigId`), which may differ from the adapter resolved from the destination folder. `/files/save-media` and `/files/bulk/save` must copy the bytes into the folder's provider when the two differ, persist the copied path, charge the destination provider's quota, and remove the copy if the File row cannot be written. If the copy itself fails, keep the row at the owning provider's root (`StorageService.getMountRootFolderId`) and return a user-facing `notice`; the uploader surfaces that notice instead of treating the response as a silent success. Reading with the folder adapter alone returns 404 for a cross-provider import. Refusal cleanup (`FileService.discardUntrackedStorageObject`) also resolves the path owner, so discarding an untracked cross-provider import removes the object from the bucket that actually holds it rather than the destination folder's bucket, while its reference guard stays a bounded indexed lookup over persisted storage identities (including generated-poster identities).

The copy is best-effort because providers enforce their own artifact rules: the kernel S3-family `writeBuffer` rejects anything outside `STORED_ARTIFACT_ALLOWED_MIME` (for example `text/html`), while the media library accepts the types on that allowlist. When the destination write fails for a **platform-base-owned** source, `FileService.importFromPath` keeps the source-owned path with `folderId: null` (the library root, the pre-cross-provider-save behavior); the controllers record a durable `media` notification naming the file and the reason only after the `File` row is written. A mount-owned source keeps the prior 502 rejection instead — persisting it at the root would leave a row the root adapter cannot read, move, or delete. The save is not rejected for the platform-owned case, the paid source object is not deleted, and the shared stored-artifact allowlist is not widened.

Save-media reads are always resolved **from the object's own public URL prefix** (`StorageService.resolveAdapterForPath`), never from the destination folder: an S3-family adapter reads only its own bucket, so the folder's provider cannot read an object that lives on another provider. When the path owner and the selected folder resolve to different providers, `FileService.importFromPath` copies the bytes through the destination adapter's `writeBuffer`, returns that destination path, and hands back a best-effort cleanup callback the controller runs if the `File` row cannot be saved. The source object is deliberately left in place — the same upload may be saved into more than one folder — and after a successful cross-provider save its cleanup only removes it when the indexed storage-reference lookup proves no File row (path, thumbnail, or generated poster, including alias spellings and trashed rows) references it. The read-owner / write-folder invariant applies to both `/files/save-media` and `/files/bulk/save`.

`/files/save-media` takes an optional client-generated `saveAttemptKey` persisted on the `File` row (`File.saveAttemptKey`, unique per organization). A retry with the same key returns the committed row without re-reading or re-copying storage, and the authenticated `GET /files/save-attempt/:saveAttemptKey` lookup returns that exact org-scoped row (or `null`) for reconciliation after a lost or unreadable response. Reconciliation must use this attempt identity rather than name/path search because a cross-provider copy or path canonicalization can change the committed path. `/files/upload-server` accepts the same optional `saveAttemptKey` (the local uploader sends one per file, reused by XHRUpload retries): a sequential retry returns the committed row without writing another object, and a concurrent unique-index loser removes its duplicate object and returns the winner's row.

Tenant isolation for client-supplied paths: `StorageService.getOrgStoragePublicPrefixes` returns only the requesting org's upload folder (`/uploads/<orgId>/`) and key prefix (`<platformPublicUrl>/<orgId>/`), plus any BYO config bound to that org — never a shared root. `/files/save-media` and `/files/bulk/save` reject paths outside those prefixes (400) before reading the object. `FileService.deleteFile` skips the adapter's `removeFile` only for rows on the shared platform base (no provider config, or `LOCAL`) whose path is outside the owning org's namespace; a row on a BYO provider always reaches its own adapter, so a legacy URL without an org prefix is still removable. The local adapter's `_safeJoin` resolves keys against the tenant directory, so `readFile`/`removeFile` cannot cross tenant folders even if a caller bypasses the service check. Template-store preflight uses the same prefixes to classify a document URL as local; another org's uploads are reported under `rights.externalHosts`.

`StorageService.#buildAdapter` (`storage.service.ts`) decrypts `credentials` and calls `ProviderResolutionService.resolveStorage(providerId, { version, credentials, orgId, extras: { bucket, region, endpoint, publicUrl } })` — so the factory's `ctx.credentials` / `ctx.extras` map 1:1 to these columns. The kernel (`ProviderResolutionService`) is the sole resolution path.

## Registration (backend)

`apps/backend/src/providers.generated.ts` is **hand-maintained** (no generator script). Three edits:

1. `apps/backend/src/providers.generated.ts` — `import exampleModules from '@postmill-ai/provider-example';` (alphabetical) and spread `...exampleModules` into `providerModules`.
2. `apps/backend/package.json` — add `"@postmill-ai/provider-example": "workspace:*"` to dependencies.
3. `tsconfig.base.json` — add both path entries: `"@postmill-ai/provider-example": ["libraries/providers/example/src"]` and `"@postmill-ai/provider-example/*": ["libraries/providers/example/src/*"]`.

`pnpm-workspace.yaml` already globs `libraries/providers/*`. `libraries/providers/PROVIDERS_INVENTORY.md` claims to be machine-generated but **no generator script exists in-repo** — maintain it by hand: add the new module row and bump the `storage=14` count.

## Frontend (settings UI)

The storage settings UI does **not** read the catalog for its type lists — types are hardcoded in `storage.tab.tsx`; `provider-form.modal.tsx` needs an entry only for non-default fields:

- `apps/frontend/src/components/settings/storage/provider-form.modal.tsx`
  - `TYPE_FIELD_SPECS`: **only** add an entry if the provider's credential/config fields differ from the S3 defaults (`accessKeyId`, `secretAccessKey` + `region`, `bucket`, `endpoint`, `publicUrl`). Unlisted types fall back to `DEFAULT_CREDENTIAL_SPECS` / `DEFAULT_CONFIG_SPECS`. Precedent: the `MEDIALOCKER` entry.
- `apps/frontend/src/components/settings/storage/storage.tab.tsx`
  - `PROVIDER_TYPE_LABELS`: add `EXAMPLE: 'Example Storage'`.
  - `CLOUD_TYPES`: add `'EXAMPLE'`. This drives the provider-type picker grid: one row per type, and the clicked row fixes the form's type.

The featured/catalog projection (`useProviderCatalog('storage')` → `GET /providers/catalog?domain=storage`) is sourced from registered kernel manifests — no frontend change needed for it once the module is registered in `providers.generated.ts`. `GET /providers/catalog` is authenticated; unknown `?domain=` → 400.

Icon (optional): `apps/frontend/src/components/shared/provider-icon.tsx`. Without any entry the tile falls back to a 2-letter label (`name.slice(0,2)` → `LABEL_MAP[identifier]` → `identifier.slice(0,2)`) on a deterministic palette color. To polish: add an `ICONS` glyph, a `FALLBACK_COLORS` entry, and a `LABEL_MAP` entry keyed by the enum value (e.g. `EXAMPLE: 'Ex'`).

## Tests

- Conformance spec in the new package at `src/v1/__tests__/conformance.spec.ts`, modeled on `libraries/providers/cloudflare-r2/src/v1/__tests__/conformance.spec.ts`: find the storage module in the package's default export and call `runDomainConformance('storage', mod, { requiredMethods: STORAGE_REQUIRED_METHODS })`, importing the list from `@postmill-ai/provider-kernel`. Never inline a copy — `kernel/src/domains/storage.ts` owns the twelve-method list.
- Package specs in the repo pass the same list, so dropping any of the twelve methods from an adapter (including `uploadFile` and `readFileStream`) fails conformance.
- Repo-wide conformance: `libraries/providers/kernel/src/__tests__/all-providers.conformance.spec.ts` iterates `providerModules` — it covers the new module automatically once registered.
- Backend behavior: `apps/backend/src/api/routes/storage.controller.spec.ts` exercises `/settings/storage` CRUD/test flows.
- Run: `pnpm --filter @postmill-ai/provider-example test`, or the whole providers tree with `vitest run --root libraries/providers`. See `agents/testing.md`.

## Checklist

1. [ ] Add the `StorageProviderType` enum value in `libraries/nestjs-libraries/src/database/prisma/schema.prisma` and author the migration (`ALTER TYPE ... ADD VALUE`) per `agents/database.md`; run `pnpm run prisma-generate`.
2. [ ] Create `libraries/providers/<id>/` with `package.json`, `src/index.ts`, `src/v1/index.ts`, `src/v1/metadata.ts`, `src/v1/storage.adapter.ts` using `makeS3StorageModule` (or a bespoke `StorageCapability` only if the S3 factory genuinely doesn't fit).
3. [ ] Set the factory `type` to the exact enum value; verify `providerId` (`type.toLowerCase()`) matches `storageProviderTypeToKernelId` output.
4. [ ] Register the package: import + spread in `apps/backend/src/providers.generated.ts`, dependency in `apps/backend/package.json`, two paths in `tsconfig.base.json`; run `pnpm install`.
5. [ ] Refresh `libraries/providers/PROVIDERS_INVENTORY.md` (module row + per-domain count).
6. [ ] Frontend: add the type to `PROVIDER_TYPE_LABELS` and `CLOUD_TYPES` in `storage.tab.tsx`; add `TYPE_FIELD_SPECS` in `provider-form.modal.tsx` only for non-default fields; optionally add icon entries in `provider-icon.tsx`.
7. [ ] Add `src/v1/__tests__/conformance.spec.ts` with `runDomainConformance('storage', …)` and `requiredMethods: STORAGE_REQUIRED_METHODS` (all twelve — never inline a copy).
8. [ ] Run `pnpm --filter @postmill-ai/provider-<id> test` and `vitest run --root libraries/providers`; fix any conformance or metadata failures.
9. [ ] Smoke-test in the UI: Settings → Storage → Add Provider, pick the new type, save, and run Test Connection on the created config.
