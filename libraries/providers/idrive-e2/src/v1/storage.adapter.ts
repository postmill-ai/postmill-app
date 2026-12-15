import { metadata as providerMetadata } from './metadata';
import { makeS3StorageModule } from '@postmill-ai/provider-kernel';

// IDrive e2 publishes one S3 service endpoint per bucket region. When the
// operator leaves the optional custom endpoint blank we derive the documented
// hostname from the region code instead of guessing a vendor domain.
// https://www.idrive.com/s3-storage-e2/e2-endpoint-urls
const IDRIVE_E2_REGION_CODES = new Set([
  'us-west-1',
  'us-west-2',
  'us-west-3',
  'us-west-4',
  'us-southwest-1',
  'us-midwest-1',
  'us-central-1',
  'us-east-1',
  'us-southeast-1',
  'ca-east-1',
  'eu-west-1',
  'eu-west-2',
  'eu-west-3',
  'eu-west-4',
  'eu-central-1',
  'eu-central-2',
  'eu-south-1',
  'ap-southeast-1',
  'ap-southeast-2',
  'ap-northeast-1',
]);

export function resolveIdriveE2Endpoint(
  region: string | undefined,
  endpoint: string | undefined,
): string {
  const customEndpoint = endpoint?.trim();
  if (customEndpoint) return customEndpoint;

  const normalizedRegion = region?.trim().toLowerCase();
  if (normalizedRegion && IDRIVE_E2_REGION_CODES.has(normalizedRegion)) {
    return `https://s3.${normalizedRegion}.idrivee2.com`;
  }

  // Refuse before any outbound request: an unrecognised/blank region has no
  // safe endpoint to infer, and deriving a made-up host would silently send
  // credentials to a non-IDrive domain.
  throw new Error(
    'IDrive e2 requires a documented region code (for example us-east-1) ' +
      'or an explicit custom endpoint URL (for example ' +
      'https://s3.us-east-1.idrivee2.com).',
  );
}

export const idrivee2StorageModule = makeS3StorageModule({
  type: 'IDRIVE_E2',
  displayName: 'iDrive E2',
  credentialFields: [
    { key: 'accessKeyId', label: 'Access Key ID', type: 'password', required: true },
    { key: 'secretAccessKey', label: 'Secret Access Key', type: 'password', required: true },
  ],
  resolveEndpoint: resolveIdriveE2Endpoint,
});

idrivee2StorageModule.metadata = providerMetadata;
