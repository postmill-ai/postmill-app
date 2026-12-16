import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AddProviderComponent, CustomVariables } from './add.provider.component';

const mock = vi.hoisted(() => ({
  fetch: vi.fn(),
  toasterShow: vi.fn(),
  openModal: vi.fn(),
  closeAll: vi.fn(),
  push: vi.fn(),
  copy: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mock.fetch,
}));
vi.mock('swr', () => ({
  default: () => ({ data: [] }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mock.openModal, closeAll: mock.closeAll }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ hasPermission: () => true }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mock.push }),
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({ isGeneral: true, extensionId: '' }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mock.toasterShow }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string) => fallback || _key,
}));
vi.mock('next/image', () => ({
  default: ({ src, alt, className }: any) => (
    // eslint-disable-next-line @next/next/no-img-element -- test mock
    <img src={typeof src === 'string' ? src : ''} alt={alt} className={className} />
  ),
}));
vi.mock('copy-to-clipboard', () => ({ default: mock.copy }));
vi.mock('@postmill-ai/frontend/components/launches/web3/web3.list', () => ({
  web3List: [],
}));

const socialProvider = {
  identifier: 'mastodon',
  name: 'Mastodon',
  isExternal: false,
  isWeb3: false,
};

const externalProvider = {
  identifier: 'mastodon-instance',
  name: 'Mastodon Instance',
  isExternal: true,
  isWeb3: false,
};

const originalLocation = window.location;

const renderComponent = (
  invite: boolean,
  social: Array<Record<string, unknown>> = [socialProvider],
  isMobile = false
) =>
  render(
    <AddProviderComponent
      social={social as any}
      article={[]}
      invite={invite}
      isMobile={isMobile}
    />
  );

const startUrl = 'https://mastodon.social/oauth/authorize?state=abc123';

const openExternalStart = async () => {
  renderComponent(false, [externalProvider]);
  fireEvent.click(screen.getByRole('button', { name: 'Mastodon Instance' }));
  await waitFor(() => expect(mock.openModal).toHaveBeenCalled());
  return (mock.openModal.mock.calls[0][0] as any).children.props.gotoUrl as (
    externalUrl?: string
  ) => Promise<void>;
};

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(window, 'location', {
    value: {
      href: 'https://app.postmill.test/posts',
      origin: 'https://app.postmill.test',
      search: '',
      pathname: '/posts',
    },
    writable: true,
    configurable: true,
  });
  vi.spyOn(window, 'open').mockImplementation(((..._args: any[]) =>
    null) as any);
});

afterEach(() => {
  Object.defineProperty(window, 'location', {
    value: originalLocation,
    writable: true,
    configurable: true,
  });
  vi.restoreAllMocks();
});

describe('AddProviderComponent OAuth start', () => {
  it('copies an invite link and closes only after a successful start response', async () => {
    mock.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ url: startUrl }),
    });

    renderComponent(true);
    fireEvent.click(screen.getByRole('button', { name: 'Mastodon' }));

    await waitFor(() => expect(mock.copy).toHaveBeenCalledWith(startUrl));
    expect(mock.closeAll).toHaveBeenCalled();
    expect(mock.toasterShow).toHaveBeenCalledWith(
      expect.stringContaining('Invite link copied'),
      'success'
    );
  });

  it('keeps the invite flow open and copies nothing on an HTTP error', async () => {
    mock.fetch.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ message: 'Invalid external URL' }),
    });

    renderComponent(true);
    fireEvent.click(screen.getByRole('button', { name: 'Mastodon' }));

    await waitFor(() =>
      expect(mock.toasterShow).toHaveBeenCalledWith(
        'Invalid external URL',
        'warning'
      )
    );
    expect(mock.copy).not.toHaveBeenCalled();
    expect(mock.closeAll).not.toHaveBeenCalled();
    expect(mock.toasterShow).not.toHaveBeenCalledWith(
      expect.stringContaining('Invite link copied'),
      'success'
    );
  });

  it.each([
    ['an err envelope', { ok: true, status: 200, body: { err: true } }],
    ['a missing URL', { ok: true, status: 200, body: {} }],
    ['an invalid URL', { ok: true, status: 200, body: { url: 'not a url' } }],
    ['a rate limit', { ok: false, status: 429, body: { message: 'Too many requests' } }],
  ])(
    'does not report a successful invite for %s',
    async (_label, response) => {
      mock.fetch.mockResolvedValue({
        ok: response.ok,
        status: response.status,
        json: async () => response.body,
      });

      renderComponent(true);
      fireEvent.click(screen.getByRole('button', { name: 'Mastodon' }));

      await waitFor(() => expect(mock.toasterShow).toHaveBeenCalled());
      expect(mock.toasterShow).toHaveBeenCalledWith(expect.any(String), 'warning');
      expect(mock.copy).not.toHaveBeenCalled();
      expect(mock.closeAll).not.toHaveBeenCalled();
    }
  );

  it('does not navigate when an external instance start request fails', async () => {
    mock.fetch.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ message: 'Invalid external URL' }),
    });

    const gotoIntegration = await openExternalStart();
    await gotoIntegration('https://not-a-real-instance');

    expect(window.location.href).toBe('https://app.postmill.test/posts');
    expect(mock.toasterShow).toHaveBeenCalledWith(
      'Invalid external URL',
      'warning'
    );
  });

  it('does not open a window when a mobile start request fails', async () => {
    mock.fetch.mockResolvedValue({
      ok: false,
      status: 502,
      json: async () => ({}),
    });

    renderComponent(false, [socialProvider], true);
    fireEvent.click(screen.getByRole('button', { name: 'Mastodon' }));

    await waitFor(() => expect(mock.toasterShow).toHaveBeenCalled());
    expect(window.open).not.toHaveBeenCalled();
    expect(window.location.href).toBe('https://app.postmill.test/posts');
  });

  it('navigates to the provider URL only when the start response is valid', async () => {
    mock.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ url: startUrl }),
    });

    renderComponent(false);
    fireEvent.click(screen.getByRole('button', { name: 'Mastodon' }));

    await waitFor(() => expect(window.location.href).toBe(startUrl));
  });
});


const customFields = [
  { key: 'service', label: 'Service', validation: '/.+/', type: 'text' as const },
];

const submitCredentials = async (integrationId?: string) => {
  const gotoUrl = vi.fn();
  mock.fetch.mockImplementation(async (url: string) => {
    if (url.endsWith('/credentials')) {
      return { ok: true, json: () => Promise.resolve({ ok: true }) };
    }

    return { ok: true, json: () => Promise.resolve({ url: 'state-token' }) };
  });

  render(
    <CustomVariables
      identifier="bluesky"
      variables={customFields}
      integrationId={integrationId}
      gotoUrl={gotoUrl}
    />
  );
  fireEvent.change(screen.getByRole('textbox'), {
    target: { value: 'https://bsky.social' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

  await waitFor(() => expect(gotoUrl).toHaveBeenCalled());
  return gotoUrl;
};

const expectCredentialsInBody = () => {
  expect(mock.fetch).toHaveBeenLastCalledWith(
    '/integrations/social/bluesky/credentials',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        state: 'state-token',
        credentials: { service: 'https://bsky.social' },
      }),
    })
  );
};

describe('CustomVariables', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps credentials out of the callback URL and threads the integration ID through a reconnect', async () => {
    const gotoUrl = await submitCredentials('channel 1');

    expect(mock.fetch).toHaveBeenCalledWith(
      '/integrations/social/bluesky?refresh=channel%201'
    );
    expectCredentialsInBody();
    expect(gotoUrl).toHaveBeenCalledWith(
      '/integrations/social/bluesky?state=state-token&code=state-token&refresh=channel%201'
    );
    expect(mock.closeAll).toHaveBeenCalled();
  });

  it('keeps the ordinary custom-credential connect URL unchanged', async () => {
    const gotoUrl = await submitCredentials();

    expect(mock.fetch).toHaveBeenCalledWith('/integrations/social/bluesky');
    expectCredentialsInBody();
    expect(gotoUrl).toHaveBeenCalledWith(
      '/integrations/social/bluesky?state=state-token&code=state-token'
    );
    expect(mock.closeAll).toHaveBeenCalled();
  });

  it('does not navigate when the credential payload is rejected', async () => {
    const gotoUrl = vi.fn();
    mock.fetch.mockImplementation(async (url: string) => {
      if (url.endsWith('/credentials')) {
        return { ok: false, json: () => Promise.resolve({}) };
      }

      return { ok: true, json: () => Promise.resolve({ url: 'state-token' }) };
    });

    render(
      <CustomVariables
        identifier="bluesky"
        variables={customFields}
        gotoUrl={gotoUrl}
      />
    );
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'https://bsky.social' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    await waitFor(() => expect(mock.toasterShow).toHaveBeenCalled());
    expect(gotoUrl).not.toHaveBeenCalled();
    expect(mock.closeAll).not.toHaveBeenCalled();
  });
});
