import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { StartDialog } from './start-dialog';
import { createDesignerStore } from './designer.store';

const brandKit = vi.hoisted(() => ({
  activeBrand: { preferredFormats: [] as string[] },
}));

vi.mock('./brand-kit-context', () => ({ useBrandKit: () => brandKit }));
vi.mock('./panels/my-designs-panel', () => ({ MyDesignsPanel: () => null }));
vi.mock('./panels/templates-panel', () => ({ TemplatesPanel: () => null }));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: vi.fn() }) }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, unknown>) =>
    Object.entries(params || {}).reduce(
      (text, [key, value]) => text.replaceAll(`{{${key}}}`, String(value)),
      fallback,
    ),
}));

const renderDialog = (preferredFormats: string[]) => {
  brandKit.activeBrand.preferredFormats = preferredFormats;
  const store = createDesignerStore();
  const onDone = vi.fn();
  render(
    <StartDialog
      store={store}
      fetchFn={vi.fn() as never}
      onImportSuccess={vi.fn()}
      onBulkCreate={vi.fn()}
      onDone={onDone}
    />,
  );
  return { store, onDone };
};

describe('StartDialog preferred formats', () => {
  it('preselects known image preferences in saved order and ignores unknown and video ids', () => {
    const { store, onDone } = renderDialog([
      'linkedin-post',
      'legacy-format',
      'ig-story',
      'tiktok-video',
      'ig-post',
    ]);

    fireEvent.click(screen.getByRole('button', { name: /New Photo/ }));

    for (const name of ['LinkedIn Post', 'Instagram Story', 'Instagram Post']) {
      expect(screen.getByRole('button', { name: new RegExp(name) }).getAttribute('aria-pressed')).toBe('true');
    }
    expect(screen.queryByText('legacy-format')).toBeNull();
    expect(document.querySelector('[data-format-id="tiktok"]')).not.toBeNull();
    expect(document.querySelector('[data-format-id="tiktok-video"]')).toBeNull();
    expect(screen.queryByRole('button', { name: /Custom Size/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Create (3)' }));

    expect(store.getState().doc.outputs.map((output) => ({
      formatId: output.formatId,
      width: output.width,
      height: output.height,
    }))).toEqual([
      { formatId: 'linkedin-post', width: 1200, height: 627 },
      { formatId: 'ig-story', width: 1080, height: 1920 },
      { formatId: 'ig-post', width: 1080, height: 1080 },
    ]);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('keeps story-category reel and TikTok presets selectable as image formats', () => {
    const { store } = renderDialog(['tiktok', 'ig-reel', 'tiktok-video']);

    fireEvent.click(screen.getByRole('button', { name: /New Photo/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Create (2)' }));

    expect(store.getState().doc.outputs.map((output) => output.formatId)).toEqual(['tiktok', 'ig-reel']);
    expect(store.getState().doc.mode).toBe('image');
  });

  it('uses only the highest-priority video preference and preserves single-selection toggling', () => {
    const { store } = renderDialog(['short', 'legacy-format', 'tiktok-video', 'reel']);

    fireEvent.click(screen.getByRole('button', { name: /New Video/ }));
    expect(screen.getByRole('button', { name: /YouTube Short/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: /TikTok Video/ }).getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: /TikTok Video/ }));
    expect(screen.getByRole('button', { name: /YouTube Short/ }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: /TikTok Video/ }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Create (1)' }));

    expect(store.getState().doc.mode).toBe('video');
    expect(store.getState().doc.outputs).toHaveLength(1);
    expect(store.getState().doc.outputs[0]).toMatchObject({
      formatId: 'tiktok-video',
      width: 1080,
      height: 1920,
    });
  });
});
