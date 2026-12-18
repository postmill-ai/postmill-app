import { describe, expect, it } from 'vitest';

// KAN-1428: @reaatech/media-pipeline-mcp-keyvault statically imports its
// optional AWS/GCP secret-manager peers, so importing the pinned server failed
// with ERR_MODULE_NOT_FOUND before start.mcp could construct it.
describe('pinned media MCP server import (KAN-1428)', () => {
  it('loads the server and its keyvault dependency from a workspace install', async () => {
    const server = await import('@reaatech/media-pipeline-mcp-server');

    expect(typeof server.MCPServer).toBe('function');
    expect(typeof server.ProviderRegistry).toBe('function');
  });
});
