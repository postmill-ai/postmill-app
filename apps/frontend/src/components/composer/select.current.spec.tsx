import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SelectCurrent } from './select.current';

const h = vi.hoisted(() => ({
  open: vi.fn(),
  remove: vi.fn(),
  setCurrent: vi.fn(),
  setHide: vi.fn(),
}));

vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: unknown) => unknown) =>
    selector({
      selectedIntegrations: [
        {
          integration: {
            id: 'channel-1',
            identifier: 'x',
            name: 'Test channel',
            picture: '/channel.png',
          },
        },
      ],
      addOrRemoveSelectedIntegration: h.remove,
      current: 'global',
      setCurrent: h.setCurrent,
      locked: false,
      setHide: h.setHide,
      internal: [],
    }),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useDecisionModal: () => ({ open: h.open }),
  useModals: () => ({}),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/react/helpers/safe.image', () => ({
  default: (props: Record<string, unknown>) => (
    // eslint-disable-next-line @next/next/no-img-element -- test mock
    <img src={String(props.src)} alt={String(props.alt)} />
  ),
}));

vi.mock('next/image', () => ({
  default: (props: Record<string, unknown>) => (
    // eslint-disable-next-line @next/next/no-img-element -- test mock
    <img src={String(props.src)} alt={String(props.alt)} />
  ),
}));

describe('SelectCurrent channel removal', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    h.open.mockResolvedValue(true);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders the shared remove badge and retains confirmation', async () => {
    render(<SelectCurrent />);

    const button = screen.getByRole('button', { name: 'Remove from this post' });
    expect(button.getAttribute('data-tooltip-id')).toBe('tooltip');
    expect(button.getAttribute('data-tooltip-content')).toBe('Remove from this post');

    fireEvent.click(button);

    await waitFor(() => expect(h.open).toHaveBeenCalledOnce());
    expect(h.remove).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'channel-1' }),
      {}
    );
    expect(h.setCurrent).not.toHaveBeenCalled();
  });
});
