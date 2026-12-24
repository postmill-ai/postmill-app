import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { AddProviderComponent } from './add.provider.component';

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
  useT: () => (
    _key: string,
    fallback?: string,
    params?: Record<string, string>
  ) =>
    Object.entries(params || {}).reduce(
      (text, [name, value]) => text.replace(`{{${name}}}`, value),
      fallback || _key
    ),
}));
vi.mock('next/image', () => ({
  default: ({ src, alt, className }: any) => (
    // eslint-disable-next-line @next/next/no-img-element -- test mock
    <img src={typeof src === 'string' ? src : ''} alt={alt} className={className} />
  ),
}));
vi.mock('copy-to-clipboard', () => ({ default: vi.fn() }));
vi.mock('@postmill-ai/frontend/components/launches/web3/web3.list', () => ({
  web3List: [],
}));

const line = {
  identifier: 'line',
  name: 'LINE',
  isExternal: false,
  isWeb3: false,
  authType: 'token',
};
const x = {
  identifier: 'x',
  name: 'X',
  isExternal: false,
  isWeb3: false,
  authType: 'oauth1',
};
const telegram = {
  identifier: 'telegram',
  name: 'Telegram',
  isExternal: false,
  isWeb3: true,
  authType: 'token',
};

const renderComponent = (
  invite: boolean,
  social: Array<Record<string, unknown>>
) =>
  render(
    <AddProviderComponent
      social={social as any}
      article={[]}
      invite={invite}
    />
  );

beforeEach(() => {
  vi.clearAllMocks();
});

describe('Add Channel — LINE credential routing', () => {
  it('does not list LINE and points to Settings → Channels', () => {
    renderComponent(false, [line, x]);

    expect(screen.queryByText('LINE')).toBeNull();
    expect(screen.getByText('X')).toBeTruthy();
    expect(
      screen.getByText('Configure LINE in Settings → Channels.')
    ).toBeTruthy();
  });

  it('opens Settings → Channels from the note', () => {
    renderComponent(false, [line, x]);

    fireEvent.click(screen.getByText('Open channel settings'));

    expect(mock.closeAll).toHaveBeenCalled();
    expect(mock.push).toHaveBeenCalledWith('/settings/channels');
  });

  it('does not offer LINE invite links', () => {
    renderComponent(true, [line, x]);

    expect(screen.queryByText('LINE')).toBeNull();
    expect(screen.getByText('X')).toBeTruthy();
  });

  it('keeps token-auth channels that have their own Add Channel flow', () => {
    renderComponent(false, [telegram]);

    expect(screen.getByText('Telegram')).toBeTruthy();
  });
});
