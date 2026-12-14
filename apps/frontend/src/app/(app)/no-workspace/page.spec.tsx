import { render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NoWorkspacePage from './page';
import {
  NO_WORKSPACE_SAVED_MEDIA_KEY,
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

    render(<NoWorkspacePage />);

    expect(
      screen.getByText('Your upload reached the Files library'),
    ).toBeTruthy();
    expect(
      screen.getByText(
        '2 files finished saving just before your workspace access changed. If your access is restored, you will find them in the Files library.',
      ),
    ).toBeTruthy();
    // The count is consumed as soon as the screen mounts, before any React
    // unmount, so a full-page exit cannot leave it stored for the next visit.
    expect(
      window.sessionStorage.getItem(NO_WORKSPACE_SAVED_MEDIA_KEY),
    ).toBeNull();
  });

  it('does not replay the notice after a full-page exit or another account', () => {
    stashNoWorkspaceSavedMedia(2);
    render(<NoWorkspacePage />);

    // Sign-out assigns window.location.href, so the tree is discarded without
    // running effect cleanup. Mount a fresh tree for the next visit in the same
    // tab without unmounting the previous one.
    const nextVisit = render(<NoWorkspacePage />);

    expect(
      within(nextVisit.container).queryByText(
        'Your upload reached the Files library',
      ),
    ).toBeNull();
    expect(
      window.sessionStorage.getItem(NO_WORKSPACE_SAVED_MEDIA_KEY),
    ).toBeNull();

    // A later batch stashes only its own rows; the earlier count is not added
    // back to it.
    stashNoWorkspaceSavedMedia(1);
    const laterVisit = render(<NoWorkspacePage />);

    expect(
      within(laterVisit.container).getByText(
        '1 files finished saving just before your workspace access changed. If your access is restored, you will find them in the Files library.',
      ),
    ).toBeTruthy();
  });

  it('shows no notice when the batch saved nothing', () => {
    render(<NoWorkspacePage />);

    expect(
      screen.queryByText('Your upload reached the Files library'),
    ).toBeNull();
  });
});
