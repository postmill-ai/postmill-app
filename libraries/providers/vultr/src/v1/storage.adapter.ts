import { metadata as providerMetadata } from './storage.metadata';
import { makeS3StorageModule } from '@postmill-ai/provider-kernel';

export const vultrStorageModule = makeS3StorageModule({
  type: 'VULTR',
  displayName: 'Vultr Object Storage',
  credentialFields: [
    { key: 'accessKeyId', label: 'Access Key ID', type: 'password', required: true },
    { key: 'secretAccessKey', label: 'Secret Access Key', type: 'password', required: true },
  ],
});

vultrStorageModule.metadata = providerMetadata;
