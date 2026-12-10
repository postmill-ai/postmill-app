import React from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DiscussionEditor } from './discussion-editor';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const h = vi.hoisted(() => ({
  inserted: [] as Array<Record<string, any>>,
  importStock: vi.fn(),
  pickerOptions: [] as Array<Record<string, any>>,
  show: vi.fn(),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: h.show }),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  usePromptModal: () => ({ open: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/media-tools/use-media-picker', () => ({
  useMediaPicker: (options: Record<string, any>) => {
    h.pickerOptions.push(options);
    return { open: vi.fn(), element: null };
  },
}));

vi.mock('@postmill-ai/frontend/components/media-tools/media-import', () => ({
  useImportStockMedia: () => h.importStock,
}));

vi.mock('@postmill-ai/frontend/components/composer/mention.component', () => ({
  suggestion: () => ({}),
}));

vi.mock('emoji-picker-react', () => ({ default: () => null }));

// The note body is a tiptap document; record what the editor is asked to insert.
vi.mock('@tiptap/react', () => {
  const chain: any = {
    focus: () => chain,
    insertContent: (content: Record<string, any>) => {
      h.inserted.push(content);
      return chain;
    },
    run: () => true,
  };
  return {
    useEditor: () => ({
      chain: () => chain,
      getHTML: () => '',
      getText: () => '',
      getAttributes: () => ({}),
      isActive: () => false,
      commands: { clearContent: vi.fn() },
    }),
    EditorContent: () => null,
  };
});

beforeEach(() => {
  h.inserted.length = 0;
  h.pickerOptions.length = 0;
  h.importStock.mockReset();
  h.show.mockReset();
});
afterEach(cleanup);

const pickerOnSelect = () => {
  render(<DiscussionEditor onSubmit={vi.fn()} />);
  return h.pickerOptions[0].onSelect as (item: Record<string, unknown>) => Promise<unknown>;
};

describe('DiscussionEditor media picks', () => {
  it('mints a content-pack image before inserting it into the note', async () => {
    h.importStock.mockResolvedValue({
      source: 'file', url: '/uploads/licensed.png', fileId: 'licensed-1',
      width: 1200, height: 800, type: 'image', name: 'Licensed pick',
    });
    const onSelect = pickerOnSelect();

    let outcome: unknown;
    await act(async () => {
      outcome = await onSelect({
        source: 'stock', url: 'https://cdn.example.test/preview.png', width: 1200, height: 800,
        type: 'image', stockSource: 'vecteezy', id: 'vecteezy-1', stockType: 'photo',
        name: 'Licensed pick',
      });
    });

    expect(outcome).toEqual(['licensed-1']);
    expect(h.importStock).toHaveBeenCalledWith(expect.objectContaining({
      id: 'vecteezy-1', stockSource: 'vecteezy', stockType: 'photo',
    }));
    expect(h.inserted).toEqual([{
      type: 'image',
      attrs: { src: '/uploads/licensed.png', alt: 'Licensed pick' },
    }]);
  });

  it('mints a content-pack video before inserting it into the note', async () => {
    h.importStock.mockResolvedValue({
      source: 'file', url: '/uploads/licensed.mp4', fileId: 'licensed-video',
      width: 1920, height: 1080, type: 'video',
    });
    const onSelect = pickerOnSelect();

    await act(async () => {
      await onSelect({
        source: 'stock', url: 'https://cdn.example.test/preview.mp4', width: 1920, height: 1080,
        type: 'video', stockSource: 'envato', id: 'envato-video-1', stockType: 'video',
      });
    });

    expect(h.inserted).toEqual([{ type: 'video', attrs: { src: '/uploads/licensed.mp4' } }]);
  });

  it('keeps a free stock pick on its preview URL without an unnecessary import', async () => {
    const onSelect = pickerOnSelect();

    await act(async () => {
      await onSelect({
        source: 'stock', url: 'https://cdn.example.test/free.png', width: 1200, height: 800,
        type: 'image', stockSource: 'unsplash', name: 'Free pick',
      });
    });

    expect(h.importStock).not.toHaveBeenCalled();
    expect(h.inserted).toEqual([{
      type: 'image',
      attrs: { src: 'https://cdn.example.test/free.png', alt: 'Free pick' },
    }]);
  });

  it('toasts and inserts nothing when the licensed import fails', async () => {
    h.importStock.mockRejectedValue(new Error('Licensed download unavailable'));
    const onSelect = pickerOnSelect();

    let outcome: unknown;
    await act(async () => {
      outcome = await onSelect({
        source: 'stock', url: 'https://cdn.example.test/preview.png', width: 1200, height: 800,
        type: 'image', stockSource: 'vecteezy', id: 'vecteezy-1', stockType: 'photo',
      });
    });

    expect(outcome).toBe(false);
    expect(h.show).toHaveBeenCalledWith('Licensed download unavailable', 'warning');
    expect(h.inserted).toEqual([]);
  });
});
