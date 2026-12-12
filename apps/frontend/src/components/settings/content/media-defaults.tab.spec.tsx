import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SWRConfig } from 'swr';

const mockFetchFn = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetchFn,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
// The error state renders before any category row, so the studio form (and its
// media-picker/timezone dependencies) should never load in this suite.
vi.mock('@postmill-ai/frontend/components/media-tools/studio-kit/studio-form', () => ({
  StudioForm: () => null,
}));

import { MediaDefaultsTab } from './media-defaults.tab';

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <SWRConfig
    value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}
  >
    {children}
  </SWRConfig>
);

describe('MediaDefaultsTab', () => {
  beforeEach(() => {
    mockFetchFn.mockReset();
  });

  it('renders an error state instead of parsing a 403 body as defaults', async () => {
    const forbiddenBody = {
      categories: [{ category: 'text-to-image', source: 'stored', providerId: 'openai' }],
    };
    mockFetchFn.mockImplementation((url: string) => {
      if (url === '/settings/content/media-defaults') {
        return Promise.resolve({
          ok: false,
          status: 403,
          json: async () => forbiddenBody,
        });
      }
      return Promise.resolve({ ok: true, json: async () => [] });
    });

    render(<MediaDefaultsTab />, { wrapper });

    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText('Failed to load media defaults')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.queryByText('Text to Image')).toBeNull();
  });
});
