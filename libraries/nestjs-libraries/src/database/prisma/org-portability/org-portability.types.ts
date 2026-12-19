export const ORG_EXPORT_SCHEMA_V1 = 'postmill.org-export.v1';
export const ORG_EXPORT_SCHEMA = 'postmill.org-export.v1.1';
export const ORG_EXPORT_SCHEMAS = new Set<string>([ORG_EXPORT_SCHEMA_V1, ORG_EXPORT_SCHEMA]);
export const ORG_PORTABILITY_EXPORT_EVENT = 'org/portability.export';
export const ORG_PORTABILITY_IMPORT_EVENT = 'org/portability.import';
export const ORG_PORTABILITY_JOB_TTL_HOURS = 24;
// A processing claim older than this may be taken over by a retry or the recovery sweep.
export const ORG_PORTABILITY_CLAIM_STALE_MS = 3_600_000;
// Renewal cadence for a live export claim: three heartbeats fit in every stale window,
// leaving margin for a slow database update.
export const ORG_PORTABILITY_CLAIM_HEARTBEAT_MS = Math.floor(
  ORG_PORTABILITY_CLAIM_STALE_MS / 3,
);
export const ORG_PORTABILITY_BATCH_SIZE = 250;
export const ORG_PORTABILITY_MAX_ARCHIVE_BYTES = 4n * 1024n * 1024n * 1024n - 1024n * 1024n;
export const ORG_PORTABILITY_MAX_ASSET_BYTES = 2n * 1024n * 1024n * 1024n - 1n;
export const ORG_PORTABILITY_MAX_DOMAIN_BYTES = 64 * 1024 * 1024;

const envBytes = (name: string, fallback: bigint): bigint => {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = BigInt(raw);
  if (value <= 0n) throw new Error(`${name} must be a positive integer`);
  return value;
};
export const orgPortabilityMaxArchiveBytes = () => {
  const configured = envBytes('ORG_PORTABILITY_MAX_ARCHIVE_BYTES', ORG_PORTABILITY_MAX_ARCHIVE_BYTES);
  return configured < ORG_PORTABILITY_MAX_ARCHIVE_BYTES ? configured : ORG_PORTABILITY_MAX_ARCHIVE_BYTES;
};
export const orgPortabilityMaxAssetBytes = () =>
  envBytes('ORG_PORTABILITY_MAX_ASSET_BYTES', ORG_PORTABILITY_MAX_ASSET_BYTES);

export const ORG_PORTABILITY_EXCLUDED_MODELS = new Set([
  'OrgPortabilityJob',
  'UserOrganization',
  'AppRole',
  'Credits',
  'Subscription',
  'PaymentEvent',
  'PaymentEventEffect',
  'OAuthApp',
  'OAuthAuthorization',
  'FederationGrant',
  'TemplateStorePairing',
  'ApiKey',
  'Session',
  'PushToken',
  'NotificationDigestQueue',
  'NotificationDigestDelivery',
  'MultipartUpload',
  'InngestFunctionRun',
  'MigrationLedger',
  'AIMediaJob',
  'AiDesignerSession',
  'TemplateStoreSubmission',
  'AuditLog',
  'EmailLog',
  'Errors',
]);

// Archives exported before a model was excluded still contain a `domains/<Model>.ndjson` entry,
// written for every organization even when it has no rows. Validation must accept those legacy
// entries (their hash and count are still verified against the MAC'd manifest), while import only
// ever reads `orgPortabilityModelNames()` / `orgPortabilityImportOrder()`, so their rows are never
// inserted. Keep this to runtime-state domains that are safe to ignore entirely.
// Template Store pairings are OAuth grants encrypted with the source deployment's key: archives
// written before that exclusion are accepted, but the pairing is left out so the destination asks
// the owner to reconnect instead of copying undecryptable source ciphertext.
export const ORG_PORTABILITY_IGNORED_LEGACY_DOMAINS = new Set([
  'TemplateStoreSubmission',
  'TemplateStorePairing',
]);

export const ORG_PORTABILITY_SECRET_FIELDS: Record<string, string[]> = {
  Integration: ['token', 'refreshToken', 'customInstanceDetails'],
  OrgProviderConfiguration: ['clientId', 'clientSecret', 'additionalConfig'],
  StorageProviderConfig: ['credentials'],
  AIOrgProviderConfig: ['credentials'],
  MediaProviderConfig: ['credentials'],
  OrgShortLinkConfig: ['credentials'],
  OrgVpnConfig: ['credentials'],
  CommsProviderConfig: ['credentials'],
  ContentPackConfig: ['credentials'],
};

export const ORG_PORTABILITY_REGENERATED_TOKEN_FIELDS: Record<string, string[]> = {
  AnalyticsShare: ['token'],
  CalendarShare: ['token'],
  Campaign: ['shareToken'],
  DesignShare: ['token'],
  CommsProviderConfig: ['webhookToken'],
  CommsUserLink: ['connectCode'],
};

export interface OrgPortabilitySecretRef {
  model: string;
  id: string;
  field: string;
  value: string;
}

export interface OrgPortabilityAssetManifest {
  fileId: string;
  sha256: string;
  size: string;
  mime: string;
  kind?: 'file' | 'font';
  sourcePath?: string;
  missing?: boolean;
}

export interface OrgPortabilityManifest {
  schema: typeof ORG_EXPORT_SCHEMA_V1 | typeof ORG_EXPORT_SCHEMA;
  appVersion: string;
  createdAt: string;
  source: { organizationId: string; name: string };
  counts: Record<string, number>;
  domains: Record<string, string>;
  assets: Record<string, OrgPortabilityAssetManifest>;
  crypto: {
    kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string };
    wrappedKey: { algorithm: 'aes-256-gcm'; iv: string; ciphertext: string; tag: string };
    secrets: { algorithm: 'aes-256-gcm'; iv: string; ciphertext: string; tag: string };
  };
  integrity: { algorithm: 'hmac-sha256'; mac: string };
}
