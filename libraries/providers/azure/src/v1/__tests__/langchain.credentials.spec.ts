import { afterEach, describe, expect, it, vi } from 'vitest';
import { AzureAdapter } from '../ai.adapter';
import { VertexAdapter } from '@postmill-ai/provider-vertex/v1/ai.adapter';

describe('real LangChain client credential isolation', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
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

  it('uses the tenant Azure endpoint and default GA version despite environment overrides', async () => {
    vi.stubEnv('AZURE_OPENAI_BASE_PATH', 'https://operator.example.com/openai/deployments');
    vi.stubEnv('AZURE_OPENAI_ENDPOINT', 'https://operator.example.com');
    vi.stubEnv('AZURE_OPENAI_API_VERSION', '2020-01-01');
    vi.stubEnv('OPENAI_API_VERSION', '2020-01-01');
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      created: 0,
      model: 'gpt-4o',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'ok' },
        finish_reason: 'stop',
      }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const model = new AzureAdapter().createLangchainModel(
      { apiKey: 'tenant-key', resourceName: 'tenant-res', apiVersion: '' },
      'gpt-4o',
    );
    const result = await model.invoke('ping');

    expect(result.content).toBe('ok');
    expect(fetchMock).toHaveBeenCalledOnce();
    const input = fetchMock.mock.calls[0][0];
    const url = input instanceof Request ? input.url : String(input);
    expect(url).toBe('https://tenant-res.openai.azure.com/openai/deployments/gpt-4o/chat/completions?api-version=2024-10-21');
  });
});
