import { describe, expect, it } from 'vitest';
import {
  assertSecureServerConfig,
  MCPServer,
  ProviderRegistry,
  validateConfig,
} from '@reaatech/media-pipeline-mcp-server';
import { buildMediaMcpServerConfig } from './media-mcp';

// KAN-1428: @reaatech/media-pipeline-mcp-keyvault statically imports its
// optional AWS/GCP secret-manager peers, so importing the pinned server failed
// with ERR_MODULE_NOT_FOUND before start.mcp could construct it.
describe('pinned media MCP server import (KAN-1428)', () => {
  it('loads the server and its keyvault dependency from a workspace install', () => {
    expect(typeof MCPServer).toBe('function');
    expect(typeof ProviderRegistry).toBe('function');
  });
});

// KAN-2484: the 0.4 security release validates ServerConfig and requires
// loopback binding with auth disabled to pass its security assertion.
describe('pinned media MCP 0.4 security config (KAN-2484)', () => {
  it('accepts Postmill loopback/auth-disabled config through real validateConfig and assertSecureServerConfig', () => {
    const config = buildMediaMcpServerConfig({
      port: 41234,
      validateConfig,
      artifactsPath: 'tmp/media-mcp-validate-config',
    });

    expect(config.host).toBe('127.0.0.1');
    expect(config.auth).toEqual({ enabled: false });
    expect(config.allowedHosts).toBeUndefined();
    expect(config.allowedOrigins).toBeUndefined();
    expect(() => assertSecureServerConfig(config)).not.toThrow();
  });
});
