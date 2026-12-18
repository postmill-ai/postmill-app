import { metadata as providerMetadata } from './metadata';
import { makeS3StorageModule } from '@postmill-ai/provider-kernel';

export const wasabiStorageModule = makeS3StorageModule({
  type: 'WASABI',
  displayName: 'Wasabi',
  credentialFields: [
    { key: 'accessKeyId', label: 'Access Key ID', type: 'password', required: true },
    { key: 'secretAccessKey', label: 'Secret Access Key', type: 'password', required: true },
  ],
});

wasabiStorageModule.metadata = providerMetadata;
