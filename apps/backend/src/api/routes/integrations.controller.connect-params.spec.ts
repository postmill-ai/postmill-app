import { describe, it, expect } from 'vitest';
import { IntegrationsController } from './integrations.controller';

describe('IntegrationsController.getIntegrationUrl — query contract', () => {
  const parameters: Array<{ name: string; required?: boolean; type?: unknown }> =
    Reflect.getMetadata(
      'swagger/apiParameters',
      IntegrationsController.prototype.getIntegrationUrl
    ) ?? [];

  it.each([
    'refresh',
    'externalUrl',
    'redirectUrl',
    'onboarding',
    'config',
    'campaign',
  ])('declares %s as an optional string query parameter', (name) => {
    const parameter = parameters.find((entry) => entry.name === name);
    expect(parameter).toBeDefined();
    expect(parameter?.required).toBe(false);
    expect(parameter?.type).toBe(String);
  });
});
