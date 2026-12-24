import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { ReactNode } from 'react';

// KAN-1731 — the shared fetch returns the response instead of throwing on 4xx,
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
  t: vi.fn((_key: string, fallback?: string) => fallback ?? _key),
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
  useUser: () => ({ id: 'current-user' }),
}));

vi.mock('@postmill-ai/frontend/components/settings/roles/hooks/use-roles', () => ({
  useRoles: () => ({ data: [] as never[] }),
}));

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    hasPermission: () => true,
    isOwner: true,
    isResolved: true,
  }),
}));

vi.mock('@postmill-ai/frontend/components/settings/roles/manage-roles.modal', () => ({
  ManageRolesModal: (): null => null,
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

const renderTeamList = () => render(<TeamsComponent />, { wrapper });

// The app-wide SWRConfig uses errorRetryCount: 3 (layout.context.tsx). A loader
// error that re-opens the handled 402 payment dialog must not be retried; a
// transient 5xx still should be.
const retryWrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig
    value={{
      provider: () => new Map(),
      dedupingInterval: 0,
      errorRetryCount: 3,
      errorRetryInterval: 1,
    }}
  >
    {children}
  </SWRConfig>
);

const renderTeamListWithRetries = () =>
  render(<TeamsComponent />, { wrapper: retryWrapper });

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
  mocks.fetchFn.mockResolvedValue(response(200, { users: [] }));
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

describe('TeamsComponent — retry policy', () => {
  it('does not re-request a handled 402, so the dismissed paywall is not re-opened', async () => {
    let teamRequests = 0;
    mocks.fetchFn.mockImplementation((url: string) => {
      if (url === '/settings/team') {
        teamRequests += 1;
        return Promise.resolve(
          response(402, {
            statusCode: 402,
            error: 'Payment Required',
            message: TEAM_CAP_MESSAGE,
          })
        );
      }
      return Promise.resolve(response(200, {}));
    });

    renderTeamListWithRetries();

    expect(await screen.findByText('Failed to load team')).toBeTruthy();
    // Give SWR's retry budget time to fire if the loader were retryable.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(teamRequests).toBe(1);
  });

  it('keeps the app-wide retry for a transient 5xx read', async () => {
    let teamRequests = 0;
    mocks.fetchFn.mockImplementation((url: string) => {
      if (url === '/settings/team') {
        teamRequests += 1;
        return Promise.resolve(response(500, { message: 'boom' }));
      }
      return Promise.resolve(response(200, {}));
    });

    renderTeamListWithRetries();

    // Initial request + the three retries from errorRetryCount: 3.
    await waitFor(() => expect(teamRequests).toBe(4), { timeout: 2000 });
    expect(await screen.findByText('Failed to load team')).toBeTruthy();
  });
});
