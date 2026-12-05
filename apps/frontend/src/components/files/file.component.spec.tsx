import React, { FC, useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  routerPush: vi.fn(),
  toast: vi.fn(),
  pickerOpen: vi.fn(),
  pickerOptions: [] as any[],
  openInDesigner: vi.fn(),
  sortableProps: { current: null as any },
  latestValue: [] as any[],
  translate: (_key: string, fallback: string, params: Record<string, unknown> = {}) =>
    Object.entries(params).reduce(
      (text, [key, value]) => text.replaceAll(`{{${key}}}`, String(value)),
      fallback
    ),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => mocks.fetch }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.routerPush }) }));
vi.mock('@postmill-ai/react/helpers/use.media.directory', () => ({
  useMediaDirectory: () => ({ set: (path: string) => path }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.toast }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => mocks.translate,
}));
vi.mock('@postmill-ai/react/translation/i18next', () => ({
  default: { t: mocks.translate, resolvedLanguage: 'en' },
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => null,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ hasPermission: () => true }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-media-tools-status', () => ({
  useMediaToolsStatus: () => ({ operationAvailable: () => true }),
}));
vi.mock('@postmill-ai/frontend/components/composer/use-composer-import-folder', () => ({
  useComposerImportFolder: () => vi.fn().mockResolvedValue('folder-1'),
}));
vi.mock('@postmill-ai/react/helpers/video.frame', () => ({
  VideoFrame: ({ url }: { url: string }) => <div data-testid="video-frame" data-url={url} />,
}));
vi.mock('@postmill-ai/frontend/components/media-tools/open-in-designer', () => ({
  openInDesigner: mocks.openInDesigner,
}));
vi.mock('@postmill-ai/frontend/components/media-tools/use-media-picker', () => ({
  useMediaPicker: (options: any) => {
    mocks.pickerOptions.push(options);
    return {
      open: mocks.pickerOpen,
      openWith: mocks.pickerOpen,
      close: vi.fn(),
      isOpen: false,
      element: null,
    };
  },
}));
vi.mock('react-sortablejs', () => ({
  ReactSortable: (props: any) => {
    mocks.sortableProps.current = props;
    return <div className={props.className}>{props.children}</div>;
  },
}));
vi.mock('@postmill-ai/frontend/components/launches/helpers/media.settings.component', () => ({
  MediaComponentInner: ({ onClose, onSelect }: any) => (
    <div>
      <label htmlFor="media-alt-text">Mocked alt text</label>
      <input id="media-alt-text" />
      <button
        type="button"
        onClick={() => {
          onSelect({
            alt: 'Updated alt',
            thumbnail: '/updated-thumb.png',
            thumbnailTimestamp: 12,
            discarded: true,
          });
          onClose();
        }}
      >
        Save mocked settings
      </button>
    </div>
  ),
}));

vi.mock('@postmill-ai/frontend/components/launches/ai.image', () => ({ AiImage: () => null }));
vi.mock('@postmill-ai/frontend/components/launches/ai.video', () => ({ AiVideo: () => null }));
vi.mock('@postmill-ai/frontend/components/launches/ai.best-time', () => ({ AiBestTime: () => null }));
vi.mock('@postmill-ai/frontend/components/launches/ai.content.tools', () => ({ AiContentTools: () => null }));
vi.mock('@postmill-ai/frontend/components/launches/ai.prompt-library.insert', () => ({ AiPromptLibraryInsert: () => null }));
vi.mock('@postmill-ai/frontend/components/launches/ai.search', () => ({ AiSearch: () => null }));
vi.mock('@postmill-ai/frontend/components/composer/ghost-completion/inline-suggest-toggle', () => ({ InlineSuggestToggle: () => null }));
vi.mock('@postmill-ai/frontend/components/composer/toolbar-dropdown', () => ({
  ToolbarDropdown: ({ children }: any) => <>{children}</>,
  MenuItem: ({ children }: any) => <>{children}</>,
  SparkleIcon: () => null,
}));

import {
  ModalManager,
  useModals,
} from '@postmill-ai/frontend/components/layout/new-modal';
import { MultiFileComponent } from './file.component';
import { ComposerMediaItem, moveComposerMedia } from './composer-media';

const photos = (): ComposerMediaItem[] =>
  Array.from({ length: 9 }, (_, index) => ({
    id: `photo-${index + 1}`,
    path: index === 2 ? '/uploads/holiday-cupcakes.png' : `/uploads/photo-${index + 1}.png`,
    alt: `Photo ${index + 1}`,
  }));

let closeModals = () => {};

const ModalControls = () => {
  const modals = useModals();
  useEffect(() => {
    closeModals = modals.closeAll;
  }, [modals]);
  return null;
};

const Harness: FC<{ carousel?: boolean; initial?: ComposerMediaItem[] }> = ({
  carousel = true,
  initial = photos(),
}) => {
  const [value, setValue] = useState(initial);
  useEffect(() => {
    mocks.latestValue = value;
  }, [value]);
  return (
    <MultiFileComponent
      carousel={carousel}
      allData={[{ content: '' }]}
      text=""
      label="Attachments"
      description=""
      value={value}
      dummy={false}
      name="image"
      onChange={(event) => setValue(event.target.value || [])}
    />
  );
};

const renderComponent = (carousel = true) =>
  render(
    <ModalManager>
      <Harness carousel={carousel} />
      <ModalControls />
    </ModalManager>
  );

beforeEach(() => {
  mocks.fetch.mockReset();
  mocks.routerPush.mockReset();
  mocks.toast.mockReset();
  mocks.pickerOpen.mockReset();
  mocks.openInDesigner.mockReset();
  mocks.pickerOptions.length = 0;
  mocks.sortableProps.current = null;
  mocks.latestValue = [];
});

afterEach(() => {
  act(() => closeModals());
  cleanup();
});

describe('MultiFileComponent carousel media', () => {
  it('numbers nine 72px photos, marks only the first as cover, and configures insertion sorting', () => {
    const { container } = renderComponent();
    const tiles = container.querySelectorAll('[data-media-index]');
    expect(tiles).toHaveLength(9);
    tiles.forEach((tile, index) => {
      expect(tile.className).toContain('h-[72px]');
      expect(tile.textContent).toContain(String(index + 1));
      if (index > 0) expect(tile.textContent).not.toContain('Cover');
    });
    expect(tiles[0].textContent).toContain('Cover');
    expect(mocks.sortableProps.current.swap).toBe(false);
    expect(mocks.sortableProps.current.ghostClass).toBe('sortable-ghost');
    expect(screen.getAllByText('Drop here')).toHaveLength(9);
  });

  it('keeps non-carousel attachments free of cover and carousel labels', () => {
    renderComponent(false);
    expect(screen.queryByText('Cover')).toBeNull();
    expect(screen.queryByText(/Carousel/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'View photo 1' }));
    expect(screen.getByText('Photo 1 of 9')).toBeTruthy();
  });

  it('moves photo 7 to position 4 by insertion and renumbers instead of swapping', () => {
    expect(moveComposerMedia(photos(), 6, 3).map((item) => item.id)).toEqual([
      'photo-1', 'photo-2', 'photo-3', 'photo-7', 'photo-4',
      'photo-5', 'photo-6', 'photo-8', 'photo-9',
    ]);

    renderComponent();
    for (const index of [6, 5, 4]) {
      fireEvent.click(screen.getByRole('button', { name: `Photo ${index + 1} actions` }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move left' }));
    }
    expect(mocks.latestValue.map((item) => item.id)).toEqual([
      'photo-1', 'photo-2', 'photo-3', 'photo-7', 'photo-4',
      'photo-5', 'photo-6', 'photo-8', 'photo-9',
    ]);
    expect(screen.getByRole('button', { name: 'View photo 4' }).parentElement?.parentElement?.textContent).toContain('4');
  });

  it('reports the insertion destination while dragging', () => {
    renderComponent();
    act(() => mocks.sortableProps.current.onStart({ oldIndex: 6 }));
    act(() => mocks.sortableProps.current.onMove({
      dragged: { getAttribute: () => '6' },
      related: { getAttribute: () => '3' },
    }));
    expect(screen.getByText('Moving photo 7 to position 4')).toBeTruthy();
    act(() => mocks.sortableProps.current.onEnd());
    expect(screen.queryByText('Moving photo 7 to position 4')).toBeNull();
  });

  it('opens the large viewer with metadata and supports arrows, Escape, and focus restoration', async () => {
    renderComponent();
    const opener = screen.getByRole('button', { name: 'View photo 3' });
    opener.focus();
    fireEvent.click(opener);

    expect(await screen.findByText('Photo 3 of 9')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Media viewer' })).toBeTruthy();
    expect(screen.getByText('holiday-cupcakes.png')).toBeTruthy();
    expect(screen.queryByLabelText('Mocked alt text')).toBeNull();
    const image = screen.getAllByRole('img', { name: 'Photo 3' })[0];
    Object.defineProperty(image, 'naturalWidth', { configurable: true, value: 1080 });
    Object.defineProperty(image, 'naturalHeight', { configurable: true, value: 1350 });
    fireEvent.load(image);
    expect(screen.getByText(/1080 x 1350 \(4:5\)/)).toBeTruthy();

    const close = screen.getByRole('button', { name: 'Close media viewer' });
    fireEvent.keyDown(close, { key: 'ArrowRight' });
    expect(await screen.findByText('Photo 4 of 9')).toBeTruthy();
    fireEvent.keyDown(close, { key: 'ArrowLeft' });
    expect(await screen.findByText('Photo 3 of 9')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape', code: 'Escape' });
    await waitFor(() => expect(screen.queryByText('Photo 3 of 9')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it('saves alt settings without adding unexpected fields to the media item', async () => {
    renderComponent();
    fireEvent.click(screen.getByRole('button', { name: 'View photo 2' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Alt text' }));
    expect(await screen.findByLabelText('Mocked alt text')).toBeTruthy();
    await waitFor(() => expect(document.activeElement?.id).toBe('media-alt-text'));
    fireEvent.click(screen.getByRole('button', { name: 'Save mocked settings' }));
    await waitFor(() => expect(mocks.latestValue[1].alt).toBe('Updated alt'));
    expect(mocks.latestValue[1]).toEqual({
      id: 'photo-2',
      path: '/uploads/photo-2.png',
      alt: 'Updated alt',
      thumbnail: '/updated-thumb.png',
      thumbnailTimestamp: 12,
    });
  });

  it('replaces only the selected item through the required media picker', async () => {
    renderComponent();
    fireEvent.click(screen.getByRole('button', { name: 'View photo 1' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Replace' }));
    expect(mocks.pickerOpen).toHaveBeenCalled();
    const options = mocks.pickerOptions.findLast((option) => option.title === 'Replace media');
    expect(options.requireFile).toBe(true);
    act(() => options.onSelect({
      source: 'file',
      fileId: 'replacement',
      url: '/uploads/replacement.png',
      thumbnail: '/replacement-thumb.png',
    }));
    expect(mocks.latestValue[0]).toEqual({
      id: 'replacement',
      path: '/uploads/replacement.png',
      alt: undefined,
      thumbnail: '/replacement-thumb.png',
      thumbnailTimestamp: undefined,
    });
    expect(mocks.latestValue).toHaveLength(9);
  });

  it('confirms Designer navigation and requests the crop tool', async () => {
    renderComponent();
    fireEvent.click(screen.getByRole('button', { name: 'View photo 1' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Crop' }));
    expect(await screen.findByText(/Opening the Designer leaves this composer/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open Designer' }));
    await waitFor(() => expect(mocks.openInDesigner).toHaveBeenCalled());
    expect(mocks.openInDesigner.mock.calls[0][0]).toMatchObject({
      operation: 'image',
      fileId: 'photo-1',
      initialTool: 'crop',
    });
  });

  it('restores a removed photo at its original index with Undo', () => {
    renderComponent();
    fireEvent.click(screen.getByRole('button', { name: 'Photo 2 actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }));
    expect(mocks.latestValue).toHaveLength(8);
    expect(screen.getByText('Photo removed')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(mocks.latestValue.map((item) => item.id)).toEqual(photos().map((item) => item.id));
  });

  it('keeps pending stock imports visible and appends the imported media when complete', async () => {
    let resolveImport!: (response: unknown) => void;
    mocks.fetch.mockImplementation(() => new Promise((resolve) => { resolveImport = resolve; }));
    renderComponent();
    const options = mocks.pickerOptions.findLast((option) => option.multiple);
    let confirmation!: Promise<void>;
    act(() => {
      confirmation = options.onConfirm([{
        source: 'stock',
        url: 'https://stock.example/photo.png',
        name: 'Stock photo',
        type: 'photo',
        stockSource: 'unsplash',
      }]);
    });
    expect(await screen.findByTitle('Importing…')).toBeTruthy();
    await act(async () => {
      resolveImport({ ok: true, json: async () => ({ id: 'imported', path: '/uploads/imported.png' }) });
      await confirmation;
    });
    await waitFor(() => expect(mocks.latestValue.at(-1).id).toBe('imported'));
    expect(screen.queryByTitle('Importing…')).toBeNull();
  });
});
