import { metadata as providerMetadata } from './metadata';
import {
  makeS3StorageModule,
  resolveIdriveE2Endpoint,
} from '@postmill-ai/provider-kernel';

export { resolveIdriveE2Endpoint };

export const idrivee2StorageModule = makeS3StorageModule({
  type: 'IDRIVE_E2',
  displayName: 'iDrive E2',
  credentialFields: [
    { key: 'accessKeyId', label: 'Access Key ID', type: 'password', required: true },
    { key: 'secretAccessKey', label: 'Secret Access Key', type: 'password', required: true },
  ],
});

idrivee2StorageModule.metadata = providerMetadata;
