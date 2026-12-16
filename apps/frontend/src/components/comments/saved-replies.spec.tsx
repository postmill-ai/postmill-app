import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { SavedRepliesMenu } from './saved-replies';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  mutate: vi.fn(),
  openModal: vi.fn(),
  allowedActions: { current: new Set<string>() },
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mocks.openModal }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: (_resource: string, action: string) =>
      mocks.allowedActions.current.has(action),
  }),
}));
vi.mock('swr', () => ({
  default: () => ({
    data: [{ id: 'r1', name: 'Shipping times', content: 'Shipping takes two days.' }],
    mutate: mocks.mutate,
  }),
}));

const openMenu = () => {
  const onInsert = vi.fn();
  render(<SavedRepliesMenu onInsert={onInsert} />);
  fireEvent.click(screen.getByRole('button', { name: 'Saved replies' }));
  return onInsert;
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.fetch.mockResolvedValue({ ok: true });
  mocks.allowedActions.current = new Set(['read', 'create', 'update', 'delete']);
});

describe('SavedRepliesMenu RBAC', () => {
  it('keeps insertion read-only and hides management from a viewer', () => {
    mocks.allowedActions.current = new Set(['read']);
    const onInsert = openMenu();

    expect(screen.queryByRole('menuitem', { name: '+ New saved reply' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit saved reply' })).toBeNull();

    fireEvent.click(screen.getByRole('menuitem', { name: /Shipping times/ }));
    expect(onInsert).toHaveBeenCalledWith('Shipping takes two days.');
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('allows New without exposing Edit or usage writes to a create-only role', () => {
    mocks.allowedActions.current = new Set(['read', 'create']);
    const onInsert = openMenu();

    expect(screen.getByRole('menuitem', { name: '+ New saved reply' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Edit saved reply' })).toBeNull();

    fireEvent.click(screen.getByRole('menuitem', { name: /Shipping times/ }));
    expect(onInsert).toHaveBeenCalledWith('Shipping takes two days.');
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('hides Delete inside Edit when comments:delete is absent', () => {
    mocks.allowedActions.current = new Set(['read', 'create', 'update']);
    openMenu();

    fireEvent.click(screen.getByRole('button', { name: 'Edit saved reply' }));
    const options = mocks.openModal.mock.calls[0][0];
    render(options.children(vi.fn()));

    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  });

  it('retains management and usage tracking with full permissions', () => {
    const onInsert = openMenu();

    expect(screen.getByRole('menuitem', { name: '+ New saved reply' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Edit saved reply' }));
    const options = mocks.openModal.mock.calls[0][0];
    render(options.children(vi.fn()));
    expect(screen.getByRole('button', { name: 'Delete' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Saved replies' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Shipping times/ }));
    expect(onInsert).toHaveBeenCalledWith('Shipping takes two days.');
    expect(mocks.fetch).toHaveBeenCalledWith('/posts/inbox/saved-replies/r1/use', {
      method: 'POST',
    });
  });
});
