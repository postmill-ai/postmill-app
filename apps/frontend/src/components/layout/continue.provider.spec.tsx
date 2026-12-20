import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockFetch = vi.fn();
const mockToast = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToast }),
}));

import { ModalContent } from './continue.provider';

const Provider = ({ onSave }: { onSave: (data: any) => Promise<void> }) => (
  <button onClick={() => onSave({ platform: 'x' })}>Connect</button>
);

const renderModal = (closeModal = vi.fn()) => {
  render(
    <ModalContent
      continueId="continue-1"
      added="x"
      provider={Provider}
      closeModal={closeModal}
      integrations={[]}
    />
  );
  return closeModal;
};

const response = (status: number, body: unknown = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  json: vi.fn(async () => body),
});

beforeEach(() => {
  mockFetch.mockReset();
  mockToast.mockReset();
});

describe('ContinueProvider ModalContent — refused channel connect', () => {
  it('keeps the wizard open and reports the refusal instead of closing as connected', async () => {
    mockFetch.mockResolvedValue(
      response(402, { message: 'You have reached your channel limit' })
    );
    const closeModal = renderModal();

    fireEvent.click(screen.getByText('Connect'));

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        'You have reached your channel limit',
        'warning'
      )
    );
    expect(mockFetch).toHaveBeenCalledWith(
      '/integrations/provider/continue-1/connect',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ platform: 'x' }) })
    );
    expect(closeModal).not.toHaveBeenCalled();
  });

  it('does not duplicate the shared rate-limit notice on a 429', async () => {
    mockFetch.mockResolvedValue(response(429, { message: 'Too many requests' }));
    const closeModal = renderModal();

    fireEvent.click(screen.getByText('Connect'));

    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    expect(mockToast).not.toHaveBeenCalled();
    expect(closeModal).not.toHaveBeenCalled();
  });

  it('closes the wizard only after the server accepts the connection', async () => {
    mockFetch.mockResolvedValue(response(201, { id: 'integration-1' }));
    const closeModal = renderModal();

    fireEvent.click(screen.getByText('Connect'));

    await waitFor(() => expect(closeModal).toHaveBeenCalledOnce());
  });
});
