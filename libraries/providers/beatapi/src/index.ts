import type { MediaCapability, MediaProviderCapabilities, ProviderModule } from '@postmill-ai/provider-kernel';
import { beatapiMediaModule } from './v1';

const beatapiProviderModules: ProviderModule<MediaProviderCapabilities, MediaCapability>[] = [
  beatapiMediaModule,
];

export default beatapiProviderModules;
