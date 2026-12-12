import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

let mockHasPermission: (resource: string, action: string) => boolean = () => true;

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: (resource: string, action: string) =>
      mockHasPermission(resource, action),
  }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ tier: { api: true } }),
}));

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'https://api.example.test',
    mcpUrl: 'https://mcp.example.test',
  }),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('copy-to-clipboard', () => ({ default: vi.fn() }));

vi.mock('@postmill-ai/frontend/components/api-keys/api-keys.component', () => ({
  ApiKeysSection: () => <div>API keys</div>,
}));

vi.mock('@postmill-ai/frontend/components/developer/developer.component', () => ({
  DeveloperComponent: () => <div>OAuth apps</div>,
}));

import { PublicComponent } from '@postmill-ai/frontend/components/public-api/public.component';

afterEach(cleanup);

describe('Developers settings sub-tabs', () => {
  it('offers the Apps tab with oauth_apps:manage', () => {
    mockHasPermission = (resource, action) =>
      resource === 'oauth_apps' && action === 'manage';
    render(<PublicComponent />);

    fireEvent.click(screen.getByRole('button', { name: 'Apps' }));

    expect(screen.getByText('OAuth apps')).toBeTruthy();
  });

  it('hides the Apps tab without oauth_apps:manage and still shows API keys', () => {
    mockHasPermission = () => false;
    render(<PublicComponent />);

    expect(screen.queryByRole('button', { name: 'Apps' })).toBeNull();
    expect(screen.getByText('API keys')).toBeTruthy();
  });
});
