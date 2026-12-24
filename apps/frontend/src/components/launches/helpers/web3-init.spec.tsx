import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AddProviderComponent } from '../add.provider.component';

const mock = vi.hoisted(() => ({
  fetch: vi.fn(),
  toasterShow: vi.fn(),
  openModal: vi.fn(),
  closeAll: vi.fn(),
  push: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mock.fetch,
}));
vi.mock('swr', () => ({
  default: () => ({ data: [] as never[] }),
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
vi.mock('copy-to-clipboard', () => ({ default: vi.fn() }));
vi.mock('@postmill-ai/frontend/components/launches/web3/web3.list', () => ({
  web3List: [
    {
      identifier: 'telegram',
      component: ({ nonce }: { nonce: string }) => (
        <div data-testid="web3-provider">{nonce}</div>
      ),
    },
  ],
}));

const web3Provider = {
  identifier: 'telegram',
  name: 'Telegram',
  isExternal: false,
  isWeb3: true,
};

const renderComponent = () =>
  render(
    <AddProviderComponent social={[web3Provider] as any} article={[]} invite={false} />
  );

const openModalNonce = () => {
  const modalArgs = mock.openModal.mock.calls[0][0] as any;
  return modalArgs.children.props.children.props.nonce;
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('AddProviderComponent Web3 initialization', () => {
  it('opens the provider modal with the nonce from a successful response', async () => {
    mock.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ url: 'state-123' }),
    });

    renderComponent();
    fireEvent.click(screen.getByRole('button', { name: 'Telegram' }));

    await waitFor(() => expect(mock.openModal).toHaveBeenCalled());
    expect(openModalNonce()).toBe('state-123');
    expect(mock.toasterShow).not.toHaveBeenCalled();
  });

  it.each([
    ['an HTTP error', { ok: false, status: 400, body: { message: 'Provider is not configured' } }],
    ['an err envelope', { ok: true, status: 200, body: { err: true } }],
    ['a missing nonce', { ok: true, status: 200, body: {} }],
    ['an empty nonce', { ok: true, status: 200, body: { url: '   ' } }],
    ['a rate limit', { ok: false, status: 429, body: { message: 'Too many requests' } }],
  ])('does not open the provider modal for %s', async (_label, response) => {
    mock.fetch.mockResolvedValue({
      ok: response.ok,
      status: response.status,
      json: async () => response.body,
    });

    renderComponent();
    fireEvent.click(screen.getByRole('button', { name: 'Telegram' }));

    await waitFor(() => expect(mock.toasterShow).toHaveBeenCalled());
    expect(mock.toasterShow).toHaveBeenCalledWith(expect.any(String), 'warning');
    expect(mock.openModal).not.toHaveBeenCalled();
  });
});
