import { afterEach, describe, expect, it, vi } from 'vitest';
import { VertexAdapter } from '../ai.adapter';

describe('real LangChain client credential isolation', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('uses Vertex service-account auth when GOOGLE_API_KEY is set', () => {
    vi.stubEnv('GOOGLE_API_KEY', 'platform-key');

    const model = new VertexAdapter().createLangchainModel(
      {
        project: 'tenant-project',
        location: 'us-central1',
        googleCredentials: JSON.stringify({ type: 'service_account', project_id: 'tenant-project' }),
      },
      'gemini-2.5-flash',
    );

    expect(model.constructor.name).toBe('ChatVertexAI');
    expect((model as any).connection.client.constructor.name).toBe('GAuthClient');
  });
});
