import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TemplatePreviewModal } from './template-preview-modal';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  createObjectURL: vi.fn(),
  revokeObjectURL: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => mocks.fetch }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, any>) =>
    Object.entries(params || {}).filter(([key]) => key !== 'interpolation').reduce(
      (text, [key, value]) => text.replaceAll(`{{${key}}}`, String(value)),
      fallback,
    ),
}));
vi.mock('@postmill-ai/frontend/components/ui/overflow-tabs', () => ({
  OverflowTabs: ({ items, onSelect }: any) => (
    <div>
      {items.map((item: any) => (
        <button key={item.key} type="button" onClick={() => onSelect(item.key)}>{item.label}</button>
      ))}
    </div>
  ),
}));

const doc = (mode: 'image' | 'video' = 'image') => ({
  mode,
  outputs: [
    { id: 'one', name: 'IG Post', width: 1080, height: 1350, children: [] as never[] },
    { id: 'two', name: 'Story', width: 1080, height: 1920, children: [] },
  ],
});
const templateResponse = (body: unknown, ok = true) => ({ ok, json: vi.fn().mockResolvedValue(body) });
const previewResponse = (blob: Promise<Blob> = Promise.resolve(new Blob(['png'])), ok = true) => ({
  ok,
  blob: vi.fn().mockReturnValue(blob),
});
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};

const renderModal = () => render(
  <TemplatePreviewModal
    templateId="t1"
    templateName="Launch"
    fallbackThumbnail="/uploads/t1-thumb.png"
  />,
);

describe('TemplatePreviewModal', () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
    mocks.createObjectURL.mockReset().mockImplementation(
      () => `blob:preview-${mocks.createObjectURL.mock.calls.length}`,
    );
    mocks.revokeObjectURL.mockReset();
    Object.defineProperty(URL, 'createObjectURL', { value: mocks.createObjectURL, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: mocks.revokeObjectURL, configurable: true });
  });

  it('renders the primary format sharply and switches metadata and image together', async () => {
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url === '/media/design-templates/t1') return templateResponse({ doc: doc() });
      return previewResponse();
    });
    const { unmount } = renderModal();

    expect(await screen.findByText('IG Post · 1080×1350')).toBeTruthy();
    expect(await screen.findByRole('img')).toHaveProperty('src', 'blob:preview-1');
    expect(mocks.fetch).toHaveBeenCalledWith('/media/design-templates/t1/preview?outputIndex=0', { cache: 'default' });
    expect(screen.getByRole('tabpanel').className).toContain('h-[70vh]');

    fireEvent.click(screen.getByRole('button', { name: 'Story' }));

    expect(await screen.findByText('Story · 1080×1920')).toBeTruthy();
    expect(await screen.findByRole('img')).toHaveProperty('src', 'blob:preview-2');
    expect(mocks.fetch).toHaveBeenCalledWith('/media/design-templates/t1/preview?outputIndex=1', { cache: 'default' });
    expect(mocks.revokeObjectURL).toHaveBeenCalledWith('blob:preview-1');
    unmount();
    expect(mocks.revokeObjectURL).toHaveBeenCalledWith('blob:preview-2');
  });

  it('ignores a slower previous-format response', async () => {
    const first = deferred<Blob>();
    const second = deferred<Blob>();
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url === '/media/design-templates/t1') return templateResponse({ doc: doc() });
      if (url.endsWith('outputIndex=0')) return previewResponse(first.promise);
      return previewResponse(second.promise);
    });
    renderModal();
    expect(await screen.findByText('IG Post · 1080×1350')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Story' }));
    second.resolve(new Blob(['second']));
    expect(await screen.findByRole('img')).toHaveProperty('src', 'blob:preview-1');
    first.resolve(new Blob(['first']));
    await waitFor(() => expect(screen.getByText('Story · 1080×1920')).toBeTruthy());
    expect(mocks.createObjectURL).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('img')).toHaveProperty('src', 'blob:preview-1');
  });

  it('falls back to the stored thumbnail and retries a failed render', async () => {
    mocks.fetch
      .mockImplementationOnce(async () => templateResponse({ doc: doc() }))
      .mockImplementationOnce(async () => previewResponse(undefined, false))
      .mockImplementationOnce(async () => previewResponse());
    renderModal();

    expect((await screen.findByRole('alert')).textContent).toContain('Could not render a sharp preview');
    expect(screen.getByRole('img').getAttribute('src')).toBe('/uploads/t1-thumb.png');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByRole('img')).toHaveProperty('src', 'blob:preview-1');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('uses the same poster preview route for video templates', async () => {
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url === '/media/design-templates/t1') return templateResponse({ doc: doc('video') });
      return previewResponse();
    });
    renderModal();

    expect(await screen.findByRole('img')).toHaveProperty('src', 'blob:preview-1');
    expect(mocks.fetch).toHaveBeenCalledWith('/media/design-templates/t1/preview?outputIndex=0', { cache: 'default' });
  });
});
