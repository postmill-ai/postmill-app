import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const { showToast } = vi.hoisted(() => ({ showToast: vi.fn() }));
const syncFetch = vi.fn();

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => '/replies',
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => syncFetch }));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: showToast }) }));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: () => true,
  }),
}));
const inboxData = { comments: [] as never[] };
const emptyData: any[] = [];
vi.mock('swr', () => ({
  default: (key: string | null) => key?.startsWith('/posts/inbox')
    ? { data: inboxData, isLoading: false, error: undefined as undefined, mutate: vi.fn() }
    : { data: emptyData, isLoading: false, error: undefined as undefined, mutate: vi.fn() },
}));
vi.mock('./comment.card', () => ({ CommentCard: (): null => null }));
vi.mock('./filters/replies.filter.bar', () => ({ RepliesFilterBar: (): null => null }));
vi.mock('@postmill-ai/frontend/components/launches/helpers/use.integration.list', () => ({
  useIntegrationList: () => ({ data: [] as never[] }),
}));
vi.mock('@postmill-ai/frontend/components/settings/roles/hooks/use-roles', () => ({
  useTeamMembers: () => ({ data: [] as never[] }),
}));
vi.mock('@postmill-ai/frontend/components/settings/brand/use-brands', () => ({
  useBrands: () => ({ data: [] as never[] }),
}));

import { CommentInbox } from './comment.inbox';

beforeEach(() => {
  showToast.mockClear();
  syncFetch.mockReset();
});

describe('CommentInbox sync feedback', () => {
  it('shows a warning toast when the sync request fails', async () => {
    syncFetch.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
    render(<CommentInbox />);

    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }));

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith('Failed to sync comments', 'warning');
    });
  });

  it('shows a warning toast when the sync request rejects', async () => {
    syncFetch.mockRejectedValue(new Error('network down'));
    render(<CommentInbox />);

    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }));

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith('Failed to sync comments', 'warning');
    });
  });

  it('updates Last synced without an error toast on success', async () => {
    syncFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ timestamp: '2026-12-13T09:30:00.000Z' }),
    });
    render(<CommentInbox />);

    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }));

    await waitFor(() => {
      expect(screen.getByText(/Last synced/)).toBeTruthy();
    });
    expect(showToast).not.toHaveBeenCalled();
  });
});
