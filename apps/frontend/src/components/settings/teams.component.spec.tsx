import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig, useSWRConfig } from 'swr';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// KAN-1722 — the shared fetch returns the response instead of throwing on 4xx,
// so the team list and the invite form used to present a handled 402 refusal as
// success: "No team members yet" for the gated read, "Invitation link sent" for
// the gated write. Both must surface the refusal and keep the form open.

const TEAM_CAP_MESSAGE =
  'Your plan does not support additional team members. Please upgrade your subscription to invite more people.';
const INVITE_URL = 'https://app.postmill.test/auth/invite/abc123';

// vi.hoisted: the factories below are hoisted above the imports, so they may
// only close over this hoisted object.
const mocks = vi.hoisted(() => ({
  fetchFn: vi.fn(),
  toasterShow: vi.fn(),
  openModal: vi.fn(),
  closeAll: vi.fn(),
  copy: vi.fn(),
  deleteDialog: vi.fn(),
  hasPermission: vi.fn(),
  t: vi.fn(
    (_key: string, fallback?: string, params?: Record<string, string | number>) =>
      (fallback ?? _key).replace(/\{\{(\w+)\}\}/g, (match, key) =>
        params?.[key] !== undefined ? String(params[key]) : match
      )
  ),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetchFn,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.toasterShow }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => mocks.t,
}));

// The invite form opens through the bespoke modal manager; no ModalManager is
// mounted in this suite, so the test captures the params and renders the
// captured children where the form itself is under test.
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({
    openModal: mocks.openModal,
    closeAll: mocks.closeAll,
    closeById: vi.fn(),
  }),
}));

vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ id: 'owner-id' }),
}));

vi.mock('@postmill-ai/frontend/components/settings/roles/hooks/use-roles', () => ({
  useRoles: () => ({ data: [] }),
}));

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    hasPermission: mocks.hasPermission,
    isOwner: true,
    isResolved: true,
  }),
}));

vi.mock('@postmill-ai/frontend/components/settings/roles/manage-roles.modal', () => ({
  ManageRolesModal: () => null,
}));

vi.mock('copy-to-clipboard', () => ({ default: mocks.copy }));

vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: mocks.deleteDialog,
}));

import { TeamsComponent } from '@postmill-ai/frontend/components/settings/teams.component';

// What the component receives from useFetch: a Response whose body reads may
// already be spent by the 402 payment dialog, hence the .catch() sites.
const response = (status: number, body: unknown) =>
  ({
    ok: status < 400,
    status,
    json: async () => body,
  }) as unknown as Response;

const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig
    value={{ provider: () => new Map(), dedupingInterval: 0, errorRetryCount: 0 }}
  >
    {children}
  </SWRConfig>
);

// Mirrors the app-wide SWRConfig in layout.context.tsx (errorRetryCount: 3).
// The short interval only keeps the proof fast; the retry budget is the same.
const APP_RETRY_COUNT = 3;
const appRetryWrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig
    value={{
      provider: () => new Map(),
      dedupingInterval: 0,
      errorRetryCount: APP_RETRY_COUNT,
      errorRetryInterval: 10,
    }}
  >
    {children}
  </SWRConfig>
);

const renderTeamList = () => render(<TeamsComponent />, { wrapper });

const makeMembers = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    roleId: null,
    user: {
      id: `user-${index}`,
      email: `member-${index}@example.com`,
      profile: { name: `Member ${index}` },
    },
  }));

const Revalidate = () => {
  const { mutate } = useSWRConfig();
  return <button onClick={() => mutate('/api/teams')}>revalidate</button>;
};

const openInviteForm = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Invite Member' }));
  await waitFor(() => expect(mocks.openModal).toHaveBeenCalled());
  const { children } = mocks.openModal.mock.calls[0][0];
  render(<>{children}</>, { wrapper });
};

const submitInvite = (email: string, sendEmail: boolean) => {
  fireEvent.change(screen.getByPlaceholderText('Enter email'), {
    target: { value: email },
  });
  if (!sendEmail) {
    fireEvent.click(screen.getByLabelText('Send invitation via email?'));
  }
  fireEvent.click(screen.getByRole('button', { name: 'Send Invitation Link' }));
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.hasPermission.mockReset();
  mocks.hasPermission.mockReturnValue(true);
  mocks.fetchFn.mockReset();
  mocks.fetchFn.mockResolvedValue(response(200, { users: [] }));
});

afterEach(cleanup);

describe('TeamsComponent', () => {
  it('uses a native POST fallback for the new team member password form', async () => {
    renderTeamList();
    fireEvent.click(await screen.findByRole('button', { name: 'Create User' }));
    await waitFor(() => expect(mocks.openModal).toHaveBeenCalledTimes(1));
    const modal = mocks.openModal.mock.calls[0][0] as { children: ReactNode };
    const { container } = render(<>{modal.children}</>, { wrapper });
    expect(container.querySelector('form')?.getAttribute('method')).toBe('post');
  });

  it('hides Manage roles when settings update is allowed without members manage', () => {
    mocks.hasPermission.mockImplementation(
      (resource: string, action: string) =>
        (resource === 'settings' && action === 'update') ||
        (resource === 'members' && action === 'read')
    );

    renderTeamList();

    expect(screen.queryByRole('button', { name: 'Manage roles' })).toBeNull();
  });

  it('hides both invite entry points without members:manage', () => {
    mocks.hasPermission.mockReturnValue(false);
    renderTeamList();

    expect(screen.queryByRole('button', { name: 'Invite Member' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Invite your first member' })).toBeNull();
  });

  it('keeps the invite modal open and shows the backend error on failure', async () => {
    mocks.fetchFn.mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ message: 'Forbidden' }),
    });
    renderTeamList();
    await openInviteForm();
    submitInvite('member@example.com', false);

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith('Forbidden', 'warning')
    );
    expect(mocks.toasterShow).not.toHaveBeenCalledWith('Link copied to clipboard', 'success');
    expect(mocks.copy).not.toHaveBeenCalled();
    expect(mocks.closeAll).not.toHaveBeenCalled();
    // Only the initial team read and the refused invite; onDone must not reload.
    expect(mocks.fetchFn).toHaveBeenCalledTimes(2);
  });

  it('preserves the successful email invitation flow', async () => {
    mocks.fetchFn.mockImplementation((url: string, options?: RequestInit) => {
      if (url === '/settings/team' && options?.method === 'POST') {
        return Promise.resolve(response(200, { url: 'https://example.com/invite' }));
      }
      return Promise.resolve(response(200, { users: [] }));
    });
    renderTeamList();
    await openInviteForm();
    submitInvite('member@example.com', true);

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith('Invitation link sent', 'success')
    );
    expect(mocks.closeAll).toHaveBeenCalled();
    // onDone reloads the list after a successful invite.
    await waitFor(() =>
      expect(
        mocks.fetchFn.mock.calls.filter(
          ([url, options]) => url === '/settings/team' && !(options as RequestInit | undefined)?.method
        )
      ).toHaveLength(2)
    );
  });

  it('uses the filtered member count for pagination', async () => {
    mocks.fetchFn.mockResolvedValue(response(200, { users: makeMembers(30) }));
    renderTeamList();

    await screen.findByText('member-0@example.com');
    fireEvent.change(screen.getByPlaceholderText('Search by name or email...'), {
      target: { value: 'member-0@example.com' },
    });

    expect(screen.getByText('member-0@example.com')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
  });

  it('clamps a later page when the member count shrinks', async () => {
    let count = 30;
    mocks.fetchFn.mockImplementation(() =>
      Promise.resolve(response(200, { users: makeMembers(count) }))
    );
    render(
      <>
        <TeamsComponent />
        <Revalidate />
      </>,
      { wrapper }
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
    expect(await screen.findByText('26–30 of 30')).toBeTruthy();

    count = 1;
    fireEvent.click(screen.getByRole('button', { name: 'revalidate' }));

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Next' })).toBeNull());
    expect(screen.getByText('member-0@example.com')).toBeTruthy();
  });
});

describe('TeamsComponent — a gated team read renders an error, not an empty list', () => {
  it('shows the failure state instead of "No team members yet" on a 402 team-seat cap', async () => {
    mocks.fetchFn.mockResolvedValue(
      response(402, {
        statusCode: 402,
        error: 'Payment Required',
        message: TEAM_CAP_MESSAGE,
      })
    );

    renderTeamList();

    expect(await screen.findByText('Failed to load team')).toBeTruthy();
    expect(screen.queryByText('No team members yet')).toBeNull();
  });

  it('still renders the empty state for a successful empty team', async () => {
    renderTeamList();

    expect(await screen.findByText('No team members yet')).toBeTruthy();
    expect(screen.queryByText('Failed to load team')).toBeNull();
  });
});

describe('TeamsComponent — a handled 402 is not retried into the paywall', () => {
  it('makes one request for a 402 even with the app retry budget', async () => {
    let requests = 0;
    mocks.fetchFn.mockImplementation(() => {
      requests += 1;
      return Promise.resolve(
        response(402, {
          statusCode: 402,
          error: 'Payment Required',
          message: TEAM_CAP_MESSAGE,
        })
      );
    });

    render(<TeamsComponent />, { wrapper: appRetryWrapper });

    expect(await screen.findByText('Failed to load team')).toBeTruthy();
    // Three retries need at most ~80 ms at this interval; wait well past that
    // so the pre-fix four-attempt loop would be visible here.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(requests).toBe(1);
  });

  it('keeps the retry budget for a transient team read failure', async () => {
    let requests = 0;
    mocks.fetchFn.mockImplementation(() => {
      requests += 1;
      return Promise.resolve(response(500, { message: 'boom' }));
    });

    render(<TeamsComponent />, { wrapper: appRetryWrapper });

    expect(await screen.findByText('Failed to load team')).toBeTruthy();
    await waitFor(() => expect(requests).toBe(1 + APP_RETRY_COUNT), { timeout: 1000 });
  });
});

describe('InviteMemberForm — a refused invite is not reported as sent', () => {
  it('keeps the form open and shows the server refusal on a 402 team-seat cap', async () => {
    mocks.fetchFn.mockImplementation((url: string, options?: RequestInit) => {
      if (url === '/settings/team' && options?.method === 'POST') {
        return Promise.resolve(
          response(402, {
            statusCode: 402,
            error: 'Payment Required',
            message: TEAM_CAP_MESSAGE,
          })
        );
      }
      return Promise.resolve(response(200, { users: [] }));
    });

    renderTeamList();
    await openInviteForm();
    submitInvite('teammate@example.com', true);

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith(TEAM_CAP_MESSAGE, 'warning')
    );
    expect(mocks.toasterShow).not.toHaveBeenCalledWith('Invitation link sent', 'success');
    expect(mocks.copy).not.toHaveBeenCalled();
    // onDone closes the modal and reloads the list — a failed invite must not.
    expect(mocks.closeAll).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText('Enter email')).toBeTruthy();
  });

  it('still refuses the success toast when the 402 body was already spent by the dialog', async () => {
    mocks.fetchFn.mockImplementation((url: string, options?: RequestInit) => {
      if (url === '/settings/team' && options?.method === 'POST') {
        return Promise.resolve({
          ok: false,
          status: 402,
          json: async () => {
            throw new TypeError('Body is unusable: Body has already been read');
          },
        } as unknown as Response);
      }
      return Promise.resolve(response(200, { users: [] }));
    });

    renderTeamList();
    await openInviteForm();
    submitInvite('teammate@example.com', true);

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith(
        'Failed to send invitation',
        'warning'
      )
    );
    expect(mocks.toasterShow).not.toHaveBeenCalledWith('Invitation link sent', 'success');
    expect(mocks.closeAll).not.toHaveBeenCalled();
  });

  it('copies the returned link on a successful invite without email', async () => {
    mocks.fetchFn.mockImplementation((url: string, options?: RequestInit) => {
      if (url === '/settings/team' && options?.method === 'POST') {
        return Promise.resolve(response(200, { url: INVITE_URL }));
      }
      return Promise.resolve(response(200, { users: [] }));
    });

    renderTeamList();
    await openInviteForm();
    submitInvite('teammate@example.com', false);

    await waitFor(() => expect(mocks.copy).toHaveBeenCalledWith(INVITE_URL));
    expect(mocks.toasterShow).toHaveBeenCalledWith('Link copied to clipboard', 'success');
    expect(mocks.closeAll).toHaveBeenCalled();
  });

  it('does not claim a link was copied when the response carries none', async () => {
    mocks.fetchFn.mockImplementation((url: string, options?: RequestInit) => {
      if (url === '/settings/team' && options?.method === 'POST') {
        return Promise.resolve(response(200, {}));
      }
      return Promise.resolve(response(200, { users: [] }));
    });

    renderTeamList();
    await openInviteForm();
    submitInvite('teammate@example.com', false);

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith(
        'Invitation created, but the link could not be copied',
        'warning'
      )
    );
    expect(mocks.copy).not.toHaveBeenCalled();
    expect(mocks.toasterShow).not.toHaveBeenCalledWith('Link copied to clipboard', 'success');
  });
});
