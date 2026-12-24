// The page's form validates with UserDetailDto, whose @Type(() => MediaDto) loads
// decorated provider DTOs; the app gets this polyfill from instrumentation-client.
import 'reflect-metadata';
import React from 'react';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ProfilePage from './page';

const { fetchMock, deleteDialogMock, routerMock } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  deleteDialogMock: vi.fn(),
  routerMock: { push: vi.fn(), replace: vi.fn() },
}));

vi.mock('next/navigation', () => ({
  useParams: () => ({ tab: ['security'] }),
  useRouter: () => routerMock,
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: deleteDialogMock,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () =>
    (_key: string, fallback: string, params?: Record<string, string>) =>
      Object.entries(params ?? {}).reduce(
        (text, [key, value]) => text.replace(`{{${key}}}`, value),
        fallback
      ),
}));

vi.mock('@postmill-ai/react/translation/i18next', () => ({
  default: { resolvedLanguage: 'en' },
}));

vi.mock('@hookform/resolvers/class-validator', () => ({
  classValidatorResolver: (): undefined => undefined,
}));

vi.mock('@postmill-ai/frontend/components/settings/profile.component', () => ({
  ProfileComponent: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/settings/metric.component', () => ({
  default: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/settings/change-password.component', () => ({
  default: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/settings/notifications/notification-preferences.panel', () => ({
  NotificationPreferencesPanel: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/ui/overflow-tabs', () => ({
  OverflowTabs: (): null => null,
}));

const response = (body: unknown) => ({ json: async () => body }) as Response;
const originalLocation = window.location;
const locationMock = { href: '' };

const renderPage = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <ProfilePage />
    </SWRConfig>
  );

describe('ProfilePage sessions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    locationMock.href = '';
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: locationMock,
    });
    deleteDialogMock.mockResolvedValue(true);
    fetchMock.mockImplementation(async (path: string) => {
      if (path === '/user/personal') return response({});
      if (path === '/user/sessions') return response([]);
      return response({});
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: originalLocation,
    });
  });

  it('logs out through the real user logout route after revoking other sessions', async () => {
    renderPage();

    fireEvent.click(
      await screen.findByRole('button', { name: 'Log out all devices' })
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/user/sessions/revoke-all', {
        method: 'POST',
      });
      expect(fetchMock).toHaveBeenCalledWith('/user/logout', {
        method: 'POST',
      });
    });
    expect(fetchMock).not.toHaveBeenCalledWith('/auth/logout', {
      method: 'POST',
    });
    const revokeCall = fetchMock.mock.calls.findIndex(
      ([path]) => path === '/user/sessions/revoke-all'
    );
    const logoutCall = fetchMock.mock.calls.findIndex(
      ([path]) => path === '/user/logout'
    );
    expect(revokeCall).toBeLessThan(logoutCall);
    await waitFor(() => expect(locationMock.href).toBe('/auth/login'));
  });

  it('uses the server current flag instead of matching Chrome on macOS user agents', async () => {
    const userAgent =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(userAgent);
    fetchMock.mockImplementation(async (path: string) => {
      if (path === '/user/personal') return response({});
      if (path === '/user/sessions') {
        return response([
          {
            id: 'session-current',
            userAgent,
            ip: null,
            createdAt: '2026-12-01T10:00:00.000Z',
            lastUsedAt: '2026-12-10T10:00:00.000Z',
            current: true,
          },
          {
            id: 'session-other',
            userAgent,
            ip: null,
            createdAt: '2026-12-02T10:00:00.000Z',
            lastUsedAt: '2026-12-09T10:00:00.000Z',
            current: false,
          },
        ]);
      }
      return response({});
    });

    renderPage();

    expect(await screen.findByText('Current device')).toBeTruthy();
    expect(screen.getAllByText('Chrome on macOS')).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Revoke' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/user/sessions/session-other/revoke',
        { method: 'POST' }
      );
    });
  });
});
