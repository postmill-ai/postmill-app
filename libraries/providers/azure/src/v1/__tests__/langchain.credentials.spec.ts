import { afterEach, describe, expect, it, vi } from 'vitest';
import { AzureAdapter } from '../ai.adapter';

describe('real LangChain client credential isolation', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('uses the tenant Azure endpoint and default GA version despite environment overrides', async () => {
    vi.stubEnv('AZURE_OPENAI_BASE_PATH', 'https://operator.example.com/openai/deployments');
    vi.stubEnv('AZURE_OPENAI_ENDPOINT', 'https://operator.example.com');
    vi.stubEnv('AZURE_OPENAI_API_VERSION', '2020-01-01');
    vi.stubEnv('OPENAI_API_VERSION', '2020-01-01');
    const globalFetch = vi.fn();
    vi.stubGlobal('fetch', globalFetch);
    const safeFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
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

    const adapter = new AzureAdapter();
    adapter.setSafeFetch(safeFetch as any);
    const model = adapter.createLangchainModel(
      { apiKey: 'tenant-key', resourceName: 'tenant-res', apiVersion: '' },
      'gpt-4o',
    );
    const result = await model.invoke('ping');

    expect(result.content).toBe('ok');
    expect(safeFetch).toHaveBeenCalledOnce();
    // The tenant-bound request must never fall back to the process-global fetch.
    expect(globalFetch).not.toHaveBeenCalled();
    const input = safeFetch.mock.calls[0][0];
    const url = input instanceof Request ? input.url : String(input);
    expect(url).toBe('https://tenant-res.openai.azure.com/openai/deployments/gpt-4o/chat/completions?api-version=2024-10-21');
  });

  it('refuses an invalid resource name before constructing the LangChain client', () => {
    const adapter = new AzureAdapter();
    adapter.setSafeFetch(vi.fn() as any);

    expect(() =>
      adapter.createLangchainModel(
        { apiKey: 'tenant-key', resourceName: '127.0.0.1:8443/x#' },
        'gpt-4o',
      ),
    ).toThrow('Azure resource name is invalid');
  });
});
