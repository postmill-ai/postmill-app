import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NoWorkspacePage from './page';
import {
  NO_WORKSPACE_PENDING_MEDIA_KEY,
  NO_WORKSPACE_SAVED_MEDIA_KEY,
  clearNoWorkspaceMediaNotices,
  stashNoWorkspacePendingMedia,
  stashNoWorkspaceSavedMedia,
} from '@postmill-ai/frontend/components/layout/no.workspace';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () => (_key: string, fallback: string, params?: Record<string, unknown>) =>
      params
        ? fallback.replace(/{{(\w+)}}/g, (match, name) =>
            name in params ? String(params[name]) : match,
          )
        : fallback,
}));

vi.mock('@postmill-ai/frontend/components/layout/logout.component', () => ({
  LogoutComponent: () => <button type="button">Sign out</button>,
}));

describe('NoWorkspacePage', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  afterEach(() => {
    window.sessionStorage.clear();
  });

  it('renders workspace guidance and session-revoking logout', () => {
    render(<NoWorkspacePage />);

    expect(screen.getByText('No active workspace')).toBeTruthy();
    expect(
      screen.getByText(/Ask a workspace owner to send you a new invitation/),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
  });

  it('keeps a notice about rows a save batch persisted before the redirect', () => {
    stashNoWorkspaceSavedMedia(2);

    const { unmount } = render(<NoWorkspacePage />);

    expect(
      screen.getByText('Your upload reached the Files library'),
    ).toBeTruthy();
    expect(
      screen.getByText(
        '2 files finished saving just before your workspace access changed. If your access is restored, you will find them in the Files library.',
      ),
    ).toBeTruthy();
    // It survives app-shell re-renders during the visit.
    expect(
      window.sessionStorage.getItem(NO_WORKSPACE_SAVED_MEDIA_KEY),
    ).not.toBeNull();

    unmount();
    // Navigating to /files with no active workspace unmounts this screen and
    // bounces straight back. Keep the handoff so the notice is not erased.
    expect(
      window.sessionStorage.getItem(NO_WORKSPACE_SAVED_MEDIA_KEY),
    ).not.toBeNull();

    const bounced = render(<NoWorkspacePage />);
    expect(
      bounced.getByText('Your upload reached the Files library'),
    ).toBeTruthy();
  });

  it('shows no notice when the batch saved nothing', () => {
    render(<NoWorkspacePage />);

    expect(
      screen.queryByText('Your upload reached the Files library'),
    ).toBeNull();
    expect(screen.queryByText('Some uploads were still saving')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open Files' })).toBeNull();
  });

  it('warns about saves that were unresolved when the tab left', () => {
    stashNoWorkspacePendingMedia(2);

    render(<NoWorkspacePage />);

    expect(
      screen.getByText('Some uploads were still saving'),
    ).toBeTruthy();
    expect(
      screen.getByText(
        '2 files were still saving when your workspace access changed. They may finish saving to the Files library; check there if your access is restored.',
      ),
    ).toBeTruthy();
    // The uncertain save is not presented as confirmed.
    expect(
      screen.queryByText('Your upload reached the Files library'),
    ).toBeNull();
    expect(
      screen.getByRole('link', { name: 'Open Files' }).getAttribute('href'),
    ).toBe('/files');
  });

  it('shows both confirmed and unresolved saves and keeps both across a bounce', () => {
    stashNoWorkspaceSavedMedia(2);
    stashNoWorkspacePendingMedia(1);

    const { unmount } = render(<NoWorkspacePage />);

    expect(
      screen.getByText('Your upload reached the Files library'),
    ).toBeTruthy();
    expect(screen.getByText('Some uploads were still saving')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open Files' })).toBeTruthy();

    unmount();
    expect(
      window.sessionStorage.getItem(NO_WORKSPACE_SAVED_MEDIA_KEY),
    ).not.toBeNull();
    expect(
      window.sessionStorage.getItem(NO_WORKSPACE_PENDING_MEDIA_KEY),
    ).not.toBeNull();

    clearNoWorkspaceMediaNotices();
    expect(
      window.sessionStorage.getItem(NO_WORKSPACE_SAVED_MEDIA_KEY),
    ).toBeNull();
    expect(
      window.sessionStorage.getItem(NO_WORKSPACE_PENDING_MEDIA_KEY),
    ).toBeNull();
  });

  it('reports the files saved just before the redirect', () => {
    stashNoWorkspaceSavedMedia({ count: 2, names: ['a.png', 'b.png'] });

    render(<NoWorkspacePage />);

    const notice = screen.getByRole('status');
    expect(notice.textContent).toContain('Your upload reached the Files library');
    expect(notice.textContent).toContain('2 files finished saving');
    expect(screen.getByText('a.png')).toBeTruthy();
    expect(screen.getByText('b.png')).toBeTruthy();
  });
});
