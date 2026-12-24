import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  setActivateExitButton: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: any) =>
    selector({ setActivateExitButton: mocks.setActivateExitButton }),
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({ backendUrl: '' }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { MediaComponentInner } from './media.settings.component';

const media = {
  id: 'media-1',
  name: 'Video',
  path: '/uploads/video.mp4',
  thumbnail: '',
  alt: 'Original alt',
};

const renderSettings = (onSelect = vi.fn(), onClose = vi.fn()) => {
  render(
    <MediaComponentInner media={media} onSelect={onSelect} onClose={onClose} />
  );
  return { onSelect, onClose };
};

const saveButton = () => screen.getByRole('button', { name: 'Save Changes' });

beforeEach(() => {
  mocks.fetch.mockReset();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: vi.fn(),
  } as any);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) => {
    callback(new Blob(['thumbnail'], { type: 'image/jpeg' }));
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, blob: async () => new Blob(['thumbnail']) }))
  );
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn(() => 'blob:thumbnail'),
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('MediaComponentInner save failures', () => {
  it('keeps the dialog open and shows the server error when information saving fails', async () => {
    mocks.fetch.mockResolvedValue({
      ok: false,
      json: async () => ({ message: 'Information save failed' }),
    });
    const { onSelect, onClose } = renderSettings();

    fireEvent.click(saveButton());

    expect((await screen.findByRole('alert')).textContent).toBe(
      'Information save failed'
    );
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect((saveButton() as HTMLButtonElement).disabled).toBe(false);
  });

  it('does not update information after a thumbnail upload fails', async () => {
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url === '/files/upload-simple') {
        return { ok: false, json: async () => ({ message: 'Upload failed' }) };
      }
      return {
        ok: true,
        json: async () => ({ ...media, thumbnail: '' }),
      };
    });
    const { onSelect, onClose } = renderSettings();

    fireEvent.click(screen.getByRole('button', { name: 'Create Thumbnail' }));
    fireEvent.loadedMetadata(document.querySelector('video')!);
    fireEvent.click(
      await screen.findByRole('button', { name: 'Select This Frame' })
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Save Changes' }));

    expect((await screen.findByRole('alert')).textContent).toBe('Upload failed');
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledWith(
      '/files/upload-simple',
      expect.objectContaining({ method: 'POST' })
    );
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('shows the fallback for a network error and releases the loading state', async () => {
    mocks.fetch.mockRejectedValue(new Error('Network unavailable'));
    const { onSelect, onClose } = renderSettings();

    fireEvent.click(saveButton());

    expect((await screen.findByRole('alert')).textContent).toBe(
      'Failed to save'
    );
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() =>
      expect((saveButton() as HTMLButtonElement).disabled).toBe(false)
    );
  });

  it('returns the saved media and closes only after a successful update', async () => {
    const savedMedia = { ...media, alt: 'Updated alt' };
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => savedMedia,
    });
    const { onSelect, onClose } = renderSettings();

    fireEvent.click(saveButton());

    await waitFor(() => expect(onSelect).toHaveBeenCalledWith(savedMedia));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

const respond = (
  status: number,
  body: Record<string, unknown> | string,
  jsonParses = true
) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (): null => null },
  clone() {
    return this;
  },
  text: () =>
    Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
  json: () =>
    jsonParses
      ? Promise.resolve(body)
      : Promise.reject(new SyntaxError('Unexpected token < in JSON')),
});

const renderPanel = () =>
  render(
    <MediaComponentInner
      onClose={vi.fn()}
      onSelect={vi.fn()}
      media={media}
    />
  );

describe('media settings — Generate Alt Text error copy', () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
  });

  it('shows the budget-cap message for a 429 BudgetExceeded, not the reason code', async () => {
    mocks.fetch.mockResolvedValue(
      respond(429, { statusCode: 429, error: 'BudgetExceeded', message: 'org_budget_exceeded' })
    );
    renderPanel();

    fireEvent.click(screen.getByText('Generate Alt Text'));

    expect(
      await screen.findByText(
        "Your organization's AI budget cap has been reached. Adjust it in Settings → AI → LLM Providers."
      )
    ).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('AI budget cap');
    expect(screen.queryByText('org_budget_exceeded')).toBeNull();
  });

  it('shows the budget-cap message for the legacy 500 that only carries the reason code', async () => {
    mocks.fetch.mockResolvedValue(respond(500, { message: 'org_budget_exceeded' }));
    renderPanel();

    fireEvent.click(screen.getByText('Generate Alt Text'));

    expect(
      await screen.findByText(
        "Your organization's AI budget cap has been reached. Adjust it in Settings → AI → LLM Providers."
      )
    ).toBeTruthy();
    expect(screen.queryByText('org_budget_exceeded')).toBeNull();
  });

  it('keeps an unrecognised server message as-is', async () => {
    mocks.fetch.mockResolvedValue(
      respond(502, { message: 'Alt text provider is unavailable' })
    );
    renderPanel();

    fireEvent.click(screen.getByText('Generate Alt Text'));

    expect(await screen.findByText('Alt text provider is unavailable')).toBeTruthy();
  });

  it('falls back to the localised message when the failure is not JSON', async () => {
    mocks.fetch.mockResolvedValue(respond(502, '<html>Bad Gateway</html>', false));
    renderPanel();

    fireEvent.click(screen.getByText('Generate Alt Text'));

    expect(await screen.findByText('Failed to generate alt text')).toBeTruthy();
  });

  it('still fills the field on success', async () => {
    mocks.fetch.mockResolvedValue(respond(200, { altText: 'A cat on a sofa' }));
    renderPanel();

    fireEvent.click(screen.getByText('Generate Alt Text'));

    expect(await screen.findByDisplayValue('A cat on a sofa')).toBeTruthy();
  });
});
