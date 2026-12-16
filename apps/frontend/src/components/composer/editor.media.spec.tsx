import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Editor } from './editor';

const mocks = vi.hoisted(() => ({
  addFile: vi.fn(),
  clear: vi.fn(),
  show: vi.fn(),
  uploaderOptions: { current: null as any },
  dropzoneOptions: { current: null as any },
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.show }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('@postmill-ai/frontend/components/layout/use-ai-active', () => ({
  useAiActive: () => false,
}));

vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/use.existing.data',
  () => ({ useExistingData: () => ({}) })
);

vi.mock('@postmill-ai/frontend/components/files/new.uploader', () => ({
  useUppyUploader: (options: any) => {
    mocks.uploaderOptions.current = options;
    return { addFile: mocks.addFile, clear: mocks.clear };
  },
}));

vi.mock('@uppy/react', () => ({ Dashboard: () => null }));

vi.mock('react-dropzone', () => ({
  useDropzone: (options: any) => {
    mocks.dropzoneOptions.current = options;
    return { getRootProps: () => ({}), isDragActive: false };
  },
}));

vi.mock(
  '@postmill-ai/frontend/components/composer/ghost-completion/use-ghost-completion',
  () => ({ useGhostCompletion: () => undefined })
);

vi.mock('@postmill-ai/frontend/components/files/file.component', () => ({
  MultiFileComponent: () => null,
}));

vi.mock('@postmill-ai/frontend/components/launches/up.down.arrow', () => ({
  UpDownArrow: () => null,
}));

vi.mock('@postmill-ai/frontend/components/composer/add.post.button', () => ({
  AddPostButton: () => null,
}));

vi.mock('@postmill-ai/frontend/components/composer/toolbar-dropdown', () => ({
  ToolbarDropdown: () => null,
  MenuItem: () => null,
  FormatIcon: () => null,
}));

vi.mock('@postmill-ai/frontend/components/signature', () => ({
  SignatureBox: () => null,
}));

const file = { name: 'photo.png', size: 12, type: 'image/png' } as File;

const renderEditor = (props: React.ComponentProps<typeof Editor>) =>
  render(
    <Editor
      comments={true}
      chars={{}}
      selectedIntegration={[]}
      onChange={() => {}}
      value=""
      totalPosts={1}
      dummy={true}
      {...props}
    />
  );

describe('Editor media uploads', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.uploaderOptions.current = null;
    mocks.dropzoneOptions.current = null;
  });

  afterEach(() => {
    cleanup();
  });

  it('warns instead of uploading when the field cannot store media', () => {
    renderEditor({ disableMedia: true });

    act(() => mocks.dropzoneOptions.current.onDrop([file]));

    expect(mocks.addFile).not.toHaveBeenCalled();
    expect(mocks.show).toHaveBeenCalledWith(
      "Media can't be added to this field. Add it to your post instead.",
      'warning'
    );
  });

  it('warns instead of uploading when a file is pasted into a field without media', () => {
    const { container } = renderEditor({ disableMedia: true });
    const editable = container.querySelector('[contenteditable="true"]');

    fireEvent.paste(editable as HTMLElement, {
      clipboardData: {
        items: [{ kind: 'file', getAsFile: () => file }],
        types: [],
        getData: () => '',
      },
    });

    expect(mocks.addFile).not.toHaveBeenCalled();
    expect(mocks.show).toHaveBeenCalledWith(
      "Media can't be added to this field. Add it to your post instead.",
      'warning'
    );
  });

  it('warns instead of uploading a drop when the append handler is missing', () => {
    renderEditor({});

    act(() => mocks.dropzoneOptions.current.onDrop([file]));

    expect(mocks.addFile).not.toHaveBeenCalled();
    expect(mocks.show).toHaveBeenCalledWith(
      "Media can't be added to this field. Add it to your post instead.",
      'warning'
    );
  });

  it('explains the drag-over overlay that media cannot be added to the field', () => {
    renderEditor({ disableMedia: true });

    expect(
      screen.getByText(
        "Media can't be added to this field. Add it to your post instead."
      )
    ).toBeTruthy();
    expect(screen.queryByText('Drop your files here to upload')).toBeNull();
  });

  it('explains the drag-over overlay when the append handler is missing', () => {
    renderEditor({});

    expect(
      screen.getByText(
        "Media can't be added to this field. Add it to your post instead."
      )
    ).toBeTruthy();
    expect(screen.queryByText('Drop your files here to upload')).toBeNull();
  });

  it('keeps the drag-over upload prompt when the field supports media', () => {
    renderEditor({ appendImages: vi.fn() });

    expect(
      screen.getByText('Drop your files here to upload')
    ).toBeTruthy();
  });

  it('never throws when an upload completes without an append handler', () => {
    // No explicit disableMedia: a missing appendImages must be treated as
    // disabled on its own, so a future caller cannot repeat the original throw.
    renderEditor({});

    expect(() =>
      mocks.uploaderOptions.current.onUploadSuccess([{ id: 'saved' }])
    ).not.toThrow();
    expect(mocks.clear).toHaveBeenCalled();
    expect(mocks.show).toHaveBeenCalledWith(
      "Media can't be added to this field. Add it to your post instead.",
      'warning'
    );
  });

  it('uploads and appends media when the field supports it', () => {
    const appendImages = vi.fn();
    renderEditor({ appendImages });

    act(() => mocks.dropzoneOptions.current.onDrop([file]));
    expect(mocks.addFile).toHaveBeenCalledWith(file);
    expect(mocks.show).not.toHaveBeenCalled();

    mocks.uploaderOptions.current.onUploadSuccess([{ id: 'saved' }]);
    expect(appendImages).toHaveBeenCalledWith([{ id: 'saved' }]);
    // Uppy prunes the completed batch itself; clearing here would discard a
    // second batch that is still queued or uploading.
    expect(mocks.clear).not.toHaveBeenCalled();
  });
});
