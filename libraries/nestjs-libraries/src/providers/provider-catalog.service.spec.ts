import { describe, expect, it, vi } from 'vitest';
import { openaiMediaModule } from '@postmill-ai/provider-openai/v1/media.adapter';
import { OPENAI_MEDIA_CAPABILITIES, openaiMediaManifest } from '@postmill-ai/provider-openai/v1/media.manifest';
import { ProviderCatalogService } from './provider-catalog.service';

describe('ProviderCatalogService setup guidance', () => {
  it('projects cost notes and setup steps with the existing key and free-tier metadata', async () => {
    const manifest = {
      domain: 'ai',
      providerId: 'google',
      version: 'v1',
      displayName: 'Google Gemini',
      status: 'active',
      credentialFields: [],
      capabilities: { text: true },
      keysUrl: 'https://aistudio.google.com/apikey',
      freeTier: true,
      costNote: 'Free tier covers light use; after that you pay Google directly.',
      setupSteps: ['Open AI Studio', 'Create a key'],
      metadata: { kind: 'direct' },
    };
    const kernel = { listManifests: vi.fn(() => [manifest]) };
    const featured = { getFeaturedKeyed: vi.fn(async () => new Map()) };
    const service = new ProviderCatalogService(kernel as any, featured as any);

    const [entry] = await service.buildCatalog('ai');

    expect(entry).toMatchObject({
      providerId: 'google',
      keysUrl: 'https://aistudio.google.com/apikey',
      freeTier: true,
      costNote: 'Free tier covers light use; after that you pay Google directly.',
      setupSteps: ['Open AI Studio', 'Create a key'],
    });
  });

  it('projects OpenAI media documentation from the registered shared manifest', async () => {
    const kernel = { listManifests: vi.fn(() => [openaiMediaModule.manifest]) };
    const featured = { getFeaturedKeyed: vi.fn(async () => new Map()) };
    const service = new ProviderCatalogService(kernel as any, featured as any);

    const [entry] = await service.buildCatalog('media');

    expect(entry).toMatchObject({
      providerId: 'openai',
      docsUrl: 'https://platform.openai.com/docs',
      credentialFields: openaiMediaManifest.credentialFields,
      capabilities: OPENAI_MEDIA_CAPABILITIES,
    });
  });
});
