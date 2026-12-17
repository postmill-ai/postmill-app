import { metadata as providerMetadata } from './metadata';
import { makeS3StorageModule } from '@postmill-ai/provider-kernel';

export const digitaloceanspacesStorageModule = makeS3StorageModule({
  type: 'DIGITALOCEAN_SPACES',
  displayName: 'DigitalOcean Spaces',
  credentialFields: [
    { key: 'accessKeyId', label: 'Access Key ID', type: 'password', required: true },
    { key: 'secretAccessKey', label: 'Secret Access Key', type: 'password', required: true },
  ],
});

digitaloceanspacesStorageModule.metadata = providerMetadata;
