import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, waitFor } from '@testing-library/react';

const mockFetch = vi.fn();
const mockToast = vi.fn();
const mockCloseAll = vi.fn();
const mockReload = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToast }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ closeAll: mockCloseAll }),
}));
vi.mock('swr', () => ({
  default: () => ({ data: { integrations: [] }, isLoading: false }),
}));

import { AddOrEditAutopost } from './autopost';

const fillAndSubmit = () => {
  fireEvent.change(document.querySelector('input[name="title"]') as HTMLInputElement, {
    target: { value: 'Blog feed' },
  });
  fireEvent.change(document.querySelector('input[name="url"]') as HTMLInputElement, {
    target: { value: 'https://example.com/feed.xml' },
  });
  fireEvent.submit(document.querySelector('form') as HTMLFormElement);
};

const response = (status: number, body: unknown = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  json: vi.fn(async () => body),
});

beforeEach(() => {
  mockFetch.mockReset();
  mockToast.mockReset();
  mockCloseAll.mockReset();
  mockReload.mockReset();
});

describe('AddOrEditAutopost — refused save', () => {
  it('keeps the modal open and reports the refusal instead of claiming the rule was saved', async () => {
    mockFetch.mockResolvedValue(
      response(402, { message: 'You have reached your webhook limit' })
    );
    render(<AddOrEditAutopost reload={mockReload} />);

    fillAndSubmit();

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        'You have reached your webhook limit',
        'warning'
      )
    );
    expect(mockToast).not.toHaveBeenCalledWith('Autopost added successfully', 'success');
    expect(mockCloseAll).not.toHaveBeenCalled();
    expect(mockReload).not.toHaveBeenCalled();
  });

  it('does not duplicate the shared rate-limit notice on a 429', async () => {
    mockFetch.mockResolvedValue(response(429, { message: 'Too many requests' }));
    render(<AddOrEditAutopost reload={mockReload} />);

    fillAndSubmit();

    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    expect(mockToast).not.toHaveBeenCalled();
    expect(mockCloseAll).not.toHaveBeenCalled();
    expect(mockReload).not.toHaveBeenCalled();
  });

  it('reports success only after the server accepts the write', async () => {
    mockFetch.mockResolvedValue(response(201, { id: 'rule-1' }));
    render(<AddOrEditAutopost reload={mockReload} />);

    fillAndSubmit();

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('Autopost added successfully', 'success')
    );
    expect(mockCloseAll).toHaveBeenCalledOnce();
    expect(mockReload).toHaveBeenCalledOnce();
  });
});
