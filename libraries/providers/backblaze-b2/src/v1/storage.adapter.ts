import { metadata as providerMetadata } from './metadata';
import { makeS3StorageModule } from '@postmill-ai/provider-kernel';

export const backblazeb2StorageModule = makeS3StorageModule({
  type: 'BACKBLAZE_B2',
  displayName: 'Backblaze B2',
  credentialFields: [
    { key: 'keyId', label: 'Key ID', type: 'password', required: true },
    { key: 'applicationKey', label: 'Application Key', type: 'password', required: true },
  ],
  // B2's vendor terminology differs from the S3 SDK's; translate the declared
  // credential fields into the client's authentication keys.
  credentialMap: {
    accessKeyId: 'keyId',
    secretAccessKey: 'applicationKey',
  },
  resolveEndpoint: (region, endpoint) =>
    endpoint || `https://s3.${region}.backblazeb2.com`,
});

backblazeb2StorageModule.metadata = providerMetadata;
