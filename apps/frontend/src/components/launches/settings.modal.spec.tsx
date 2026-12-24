import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => ({
  fetchImpl: (..._a: any[]) => Promise.resolve({ ok: true, json: async () => ({}) }) as any,
  closeAll: vi.fn(),
  show: vi.fn(),
  onClose: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => (...args: any[]) => h.fetchImpl(...args),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ closeAll: h.closeAll }),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: h.show }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/react/form/button', () => ({
  Button: ({ children, loading, ...props }: any) => (
    <button {...props} data-loading={loading ? 'true' : undefined}>
      {children}
    </button>
  ),
}));

vi.mock('@postmill-ai/react/form/slider', () => ({
  Slider: (): null => null,
}));

import { SettingsModal } from './settings.modal';

const integration = {
  id: 'int-1',
  additionalSettings: JSON.stringify([
    { title: 'Show link previews', description: 'Attach a card', value: true },
  ]),
} as any;

const renderModal = () =>
  render(<SettingsModal integration={integration} onClose={h.onClose} />);

const saveButton = () => screen.getByRole('button', { name: 'Save' });

const res = (ok: boolean, body: any = {}) => ({
  ok,
  json: async () => body,
});

describe('SettingsModal save', () => {
  beforeEach(() => {
    h.closeAll = vi.fn();
    h.show = vi.fn();
    h.onClose = vi.fn();
    h.fetchImpl = vi.fn(async () => res(true));
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('closes and reports success only after a confirmed save', async () => {
    renderModal();
    fireEvent.click(saveButton());

    await waitFor(() => expect(h.closeAll).toHaveBeenCalledTimes(1));
    expect(h.onClose).toHaveBeenCalledTimes(1);
    expect(h.show).not.toHaveBeenCalled();
    expect(h.fetchImpl).toHaveBeenCalledWith(
      '/integrations/int-1/settings',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('keeps the dialog open and shows the server message on an HTTP failure', async () => {
    h.fetchImpl = vi.fn(async () => res(false, { message: 'Not allowed' }));

    renderModal();
    fireEvent.click(saveButton());

    await waitFor(() =>
      expect(h.show).toHaveBeenCalledWith('Not allowed', 'warning')
    );
    expect(h.closeAll).not.toHaveBeenCalled();
    expect(h.onClose).not.toHaveBeenCalled();
    await waitFor(() =>
      expect((saveButton() as HTMLButtonElement).disabled).toBe(false)
    );
  });

  it('falls back to a localized error when the failure has no message', async () => {
    h.fetchImpl = vi.fn(async () => res(false, {}));

    renderModal();
    fireEvent.click(saveButton());

    await waitFor(() =>
      expect(h.show).toHaveBeenCalledWith(
        'Failed to update settings',
        'warning'
      )
    );
    expect(h.closeAll).not.toHaveBeenCalled();
  });

  it('keeps the dialog open when the request rejects', async () => {
    h.fetchImpl = vi.fn(async () => {
      throw new Error('network down');
    });

    renderModal();
    fireEvent.click(saveButton());

    await waitFor(() =>
      expect(h.show).toHaveBeenCalledWith(
        'Failed to update settings',
        'warning'
      )
    );
    expect(h.closeAll).not.toHaveBeenCalled();
    expect(h.onClose).not.toHaveBeenCalled();
  });
});
