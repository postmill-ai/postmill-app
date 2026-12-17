import { describe, it } from 'vitest';
import { runDomainConformance, STORAGE_REQUIRED_METHODS } from '@postmill-ai/provider-kernel';
import defaultModules from '../..';

describe('cloudflare-r2 provider conformance', () => {
  it('storage module conforms', () => {
    const storage = defaultModules.find((m) => m.manifest.domain === 'storage');
    expect(storage).toBeDefined();
    runDomainConformance('storage', storage!, {
      requiredMethods: STORAGE_REQUIRED_METHODS,
    });
  });
});
