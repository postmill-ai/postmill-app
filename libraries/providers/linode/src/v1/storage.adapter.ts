import { metadata as providerMetadata } from './metadata';
import { makeS3StorageModule } from '@postmill-ai/provider-kernel';

export const linodeStorageModule = makeS3StorageModule({
  type: 'LINODE',
  displayName: 'Linode',
  credentialFields: [
    { key: 'accessKeyId', label: 'Access Key ID', type: 'password', required: true },
    { key: 'secretAccessKey', label: 'Secret Access Key', type: 'password', required: true },
  ],
});

linodeStorageModule.metadata = providerMetadata;
