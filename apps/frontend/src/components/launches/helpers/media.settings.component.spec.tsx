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
