import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  readNoWorkspaceSavedMedia,
  stashNoWorkspaceSavedMedia,
} from '@postmill-ai/frontend/components/layout/no.workspace';
import NoWorkspacePage from './page';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback: string, opts?: Record<string, unknown>) => {
      if (!opts) {
        return fallback;
      }
      return Object.entries(opts).reduce(
        (text, [key, value]) => text.replace(`{{${key}}}`, String(value)),
        fallback
      );
    },
}));

vi.mock('@postmill-ai/frontend/components/layout/logout.component', () => ({
  LogoutComponent: () => <button type="button">Sign out</button>,
}));

beforeEach(() => {
  window.sessionStorage.clear();
});

afterEach(() => {
  window.sessionStorage.clear();
});

describe('NoWorkspacePage', () => {
  it('renders workspace guidance and session-revoking logout', () => {
    render(<NoWorkspacePage />);

    expect(screen.getByText('No active workspace')).toBeTruthy();
    expect(
      screen.getByText(/Ask a workspace owner to send you a new invitation/)
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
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

  it('drops the handoff when the page unmounts', () => {
    stashNoWorkspaceSavedMedia({ count: 1, names: ['a.png'] });

    const { unmount } = render(<NoWorkspacePage />);
    expect(readNoWorkspaceSavedMedia()?.count).toBe(1);

    unmount();

    expect(readNoWorkspaceSavedMedia()).toBeNull();
  });
});
