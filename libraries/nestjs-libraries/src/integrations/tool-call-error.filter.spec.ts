import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ToolCallErrorFilter } from './tool-call-error.filter';
import { ToolCallError } from './tool-call.error';

describe('ToolCallErrorFilter', () => {
  let filter: ToolCallErrorFilter;
  let mockResponse: { status: any; json: any };
  let mockHost: any;

  beforeEach(() => {
    mockResponse = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    };
    mockHost = {
      switchToHttp: vi.fn(() => ({
        getResponse: vi.fn(() => mockResponse),
      })),
    };
    filter = new ToolCallErrorFilter();
  });

  it('returns 409 with a reconnect flag for an auth failure', () => {
    filter.catch(
      new ToolCallError('auth', 'The connection to Slack needs to be reconnected.', {
        provider: 'slack',
        providerName: 'Slack',
        retryable: true,
        providerCode: 'token_revoked',
      }),
      mockHost
    );

    expect(mockResponse.status).toHaveBeenCalledWith(409);
    expect(mockResponse.json).toHaveBeenCalledWith({
      error: 'TOOL_CALL_FAILED',
      reason: 'auth',
      message: 'The connection to Slack needs to be reconnected.',
      provider: 'slack',
      retryable: true,
      reconnect: true,
      code: 'token_revoked',
    });
  });

  it('returns 502 without a reconnect flag for a provider rejection', () => {
    filter.catch(
      new ToolCallError('provider', 'Slack channels failed: missing_scope', {
        provider: 'slack',
        providerName: 'Slack',
        retryable: false,
        providerCode: 'missing_scope',
      }),
      mockHost
    );

    expect(mockResponse.status).toHaveBeenCalledWith(502);
    expect(mockResponse.json).toHaveBeenCalledWith({
      error: 'TOOL_CALL_FAILED',
      reason: 'provider',
      message: 'Slack channels failed: missing_scope',
      provider: 'slack',
      retryable: false,
      reconnect: false,
      code: 'missing_scope',
    });
  });

  it('returns 502 and omits the code when the provider exposed none', () => {
    filter.catch(
      new ToolCallError('unknown', 'Could not reach Slack. Try again.', {
        provider: 'slack',
        providerName: 'Slack',
        retryable: true,
      }),
      mockHost
    );

    expect(mockResponse.status).toHaveBeenCalledWith(502);
    expect(mockResponse.json).toHaveBeenCalledWith({
      error: 'TOOL_CALL_FAILED',
      reason: 'unknown',
      message: 'Could not reach Slack. Try again.',
      provider: 'slack',
      retryable: true,
      reconnect: false,
    });
  });
});
