import React, { ReactNode } from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import useSWR, { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { UserContext } from '@postmill-ai/frontend/components/layout/user.context';
import { EmailVerificationComponent } from './email-verification.component';

type TestUser = {
  email: string;
  emailVerified: boolean;
  impersonate?: boolean;
};

let currentUser: TestUser;

const response = (body: unknown, ok = true) =>
  ({ ok, status: ok ? 200 : 500, json: vi.fn(async () => body) }) as unknown as Response;

const mockUserSelf = () => {
  mocks.fetch.mockImplementation(async (url: string) => {
    if (url === '/user/self') {
      return response(currentUser);
    }
    throw new Error(`Unexpected request: ${url}`);
  });
};

const mockEmailVerification = (post: () => Response) => {
  mocks.fetch.mockImplementation(async (url: string) => {
    if (url === '/user/self') {
      return response(currentUser);
    }
    if (url === '/user/email-verification') {
      return post();
    }
    throw new Error(`Unexpected request: ${url}`);
  });
};

const UserShell = ({ children }: { children: ReactNode }) => {
  const { data: user } = useSWR(
    '/user/self',
    async (url: string) => {
      const res = await mocks.fetch(url);
      if (!res.ok) {
        throw new Error(`Failed to load ${url}: ${res.status}`);
      }
      return res.json();
    },
    {
      revalidateOnFocus: false,
      revalidateIfStale: false,
    }
  );
  if (!user) {
    return null;
  }
  return (
    <UserContext.Provider value={user as any}>{children}</UserContext.Provider>
  );
};

const renderWithUser = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <UserShell>
        <EmailVerificationComponent />
      </UserShell>
    </SWRConfig>
  );

const userSelfReads = () =>
  mocks.fetch.mock.calls.filter(([url]) => url === '/user/self').length;

describe('EmailVerificationComponent', () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
    currentUser = {
      email: 'jane@acme.com',
      emailVerified: false,
      impersonate: false,
    };
    mockUserSelf();
  });

  afterEach(cleanup);

  it('shows the verified state without a resend button', async () => {
    currentUser = {
      email: 'jane@acme.com',
      emailVerified: true,
      impersonate: false,
    };
    renderWithUser();

    await screen.findByText('Verified');
    expect(screen.queryByRole('button', { name: 'Send verification email' })).toBeNull();
  });

  it('requests a verification email and confirms it was sent', async () => {
    mockEmailVerification(() => response({ sent: true }));
    renderWithUser();

    fireEvent.click(
      await screen.findByRole('button', { name: 'Send verification email' })
    );

    await screen.findByText('Verification email sent. Check your inbox for the link.');
    expect(mocks.fetch).toHaveBeenCalledWith('/user/email-verification', {
      method: 'POST',
    });
  });

  it('switches to verified when the server reports the address is already verified', async () => {
    mockEmailVerification(() =>
      response({ sent: false, alreadyVerified: true })
    );
    renderWithUser();

    fireEvent.click(
      await screen.findByRole('button', { name: 'Send verification email' })
    );

    await screen.findByText('Verified');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send verification email' })).toBeNull();
  });

  it('shows the server error when the email cannot be sent', async () => {
    mockEmailVerification(() =>
      response({ message: 'Email delivery is not configured' }, false)
    );
    renderWithUser();

    fireEvent.click(
      await screen.findByRole('button', { name: 'Send verification email' })
    );

    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(
        'Email delivery is not configured'
      )
    );
  });

  it('explains that placeholder addresses cannot be verified', async () => {
    currentUser = {
      email: 'wallet_abc123',
      emailVerified: false,
      impersonate: false,
    };
    renderWithUser();

    await screen.findByText(
      'This account uses a placeholder address that cannot receive email, so it cannot be verified.'
    );
    expect(screen.queryByRole('button', { name: 'Send verification email' })).toBeNull();
  });

  it('revalidates /user/self on focus after a link is sent and shows verified once confirmed', async () => {
    mockEmailVerification(() => response({ sent: true }));
    renderWithUser();

    fireEvent.click(
      await screen.findByRole('button', { name: 'Send verification email' })
    );
    await screen.findByText('Verification email sent. Check your inbox for the link.');
    expect(screen.getByText('Not verified')).toBeTruthy();

    // The user confirms the link in another tab; the server now reports verified.
    currentUser = { ...currentUser, emailVerified: true };
    const readsBefore = userSelfReads();

    // The focus listener is registered in an effect after "sent" renders; on a
    // slow runner one focus event could land before it exists (flaked in CI).
    // Keep focusing until the refetch happens, then allow time for the update.
    await waitFor(() => {
      fireEvent(window, new Event('focus'));
      expect(userSelfReads()).toBeGreaterThan(readsBefore);
    });
    expect(await screen.findByText('Verified', {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send verification email' })).toBeNull();
  });

  it('does not revalidate /user/self on focus before a link is sent', async () => {
    renderWithUser();
    await screen.findByRole('button', { name: 'Send verification email' });
    const readsBefore = userSelfReads();

    fireEvent(window, new Event('focus'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(userSelfReads()).toBe(readsBefore);
  });

  it('renders the card read-only while impersonating', async () => {
    currentUser = {
      email: 'customer@acme.com',
      emailVerified: false,
      impersonate: true,
    };
    renderWithUser();

    await screen.findByText('customer@acme.com');
    expect(screen.getByText('Not verified')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send verification email' })).toBeNull();
    expect(
      mocks.fetch.mock.calls.some(([url]) => url === '/user/email-verification')
    ).toBe(false);
  });
});
