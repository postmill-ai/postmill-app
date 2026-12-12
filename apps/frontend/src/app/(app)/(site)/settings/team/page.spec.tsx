import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';

const state = vi.hoisted(() => ({
  user: { tier: { team_members: 3 } } as any,
  permissions: {
    isResolved: true,
    hasPermission: (_resource: string, _action: string) => true,
  } as any,
  isGeneral: true,
  allows: [] as Array<boolean | undefined>,
}));

vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => state.user,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => state.permissions,
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({ isGeneral: state.isGeneral }),
}));
vi.mock('@postmill-ai/frontend/components/settings/teams.component', () => ({
  TeamsComponent: () => <div data-testid="teams" />,
}));
vi.mock('@postmill-ai/frontend/components/settings/settings-gate', () => ({
  SettingsGate: ({ allow, children }: { allow?: boolean; children: React.ReactNode }) => {
    state.allows.push(allow);
    return <>{children}</>;
  },
}));

import Page from './page';

const lastAllow = () => state.allows[state.allows.length - 1];

beforeEach(() => {
  state.user = { tier: { team_members: 3 } };
  state.permissions = {
    isResolved: true,
    hasPermission: (_resource: string, _action: string) => true,
  };
  state.isGeneral = true;
  state.allows.length = 0;
});

afterEach(cleanup);

describe('/settings/team', () => {
  it('allows the page for a multi-seat org whose role can read members', () => {
    render(<Page />);
    expect(lastAllow()).toBe(true);
  });

  it('denies the page when settings access exists but members:read does not', () => {
    state.permissions = {
      isResolved: true,
      hasPermission: (resource: string, action: string) =>
        resource === 'settings' && action === 'read',
    };
    render(<Page />);
    expect(lastAllow()).toBe(false);
  });

  it('waits for permissions to resolve instead of redirecting', () => {
    state.permissions = { isResolved: false, hasPermission: () => false };
    render(<Page />);
    expect(lastAllow()).toBeUndefined();
  });

  it('keeps the single-seat tier gate', () => {
    state.user = { tier: { team_members: 1 } };
    render(<Page />);
    expect(lastAllow()).toBe(false);
  });

  it('keeps the non-general deployment gate', () => {
    state.isGeneral = false;
    render(<Page />);
    expect(lastAllow()).toBe(false);
  });
});
