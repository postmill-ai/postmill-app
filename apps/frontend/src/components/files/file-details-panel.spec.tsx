import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';

let mediaBase = '';
const mockFetch = vi.fn();
const mockPush = vi.fn();
const mockToast = vi.fn();

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }) }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/react/helpers/use.media.directory', () => ({
  useMediaDirectory: () => ({ set: (p: string) => `${mediaBase}${p}` }),
}));
vi.mock('@postmill-ai/react/translation/i18next', () => ({
  default: { resolvedLanguage: 'en' },
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToast }),
}));
vi.mock('@postmill-ai/frontend/components/media-tools/audio-player', () => ({
  AudioPlayer: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/selector/campaign-selector', () => ({
  CampaignSelector: (): null => null,
}));

import { FileDetailsPanel, TAG_WRITE_TIMEOUT_MS } from './file-details-panel';
import type { FileItem } from './file-manager';

const file: FileItem = {
  id: 'f1',
  name: 'abc123.png',
  originalName: 'Brand logo.png',
  path: '/uploads/abc123.png',
  thumbnail: null,
  alt: null,
  thumbnailTimestamp: null,
  fileSize: 2048,
  type: 'image',
  tags: null,
  description: null,
  folderId: null,
  createdAt: '2026-07-01T00:00:00.000Z',
};

const renderPanel = () =>
  render(<FileDetailsPanel file={file} onClose={vi.fn()} onRefresh={vi.fn()} />);

describe('FileDetailsPanel — Download vs Open file', () => {
  let clicked: { href: string; download: string }[];
  let openSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    clicked = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      clicked.push({ href: this.href, download: this.download });
    });
    openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    (URL as unknown as { createObjectURL: unknown }).createObjectURL = vi.fn(
      () => 'blob:http://localhost/obj-1'
    );
    (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    mediaBase = '';
  });

  it('Download saves a same-origin file via an anchor with the download attribute', async () => {
    renderPanel();
    fireEvent.click(screen.getByText('Download'));

    await waitFor(() => expect(clicked).toHaveLength(1));
    expect(clicked[0].href).toBe(`${window.location.origin}/uploads/abc123.png`);
    expect(clicked[0].download).toBe('Brand logo.png');
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('Download fetches a cross-origin file into a blob and saves the object URL', async () => {
    mediaBase = 'https://cdn.example.com';
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      blob: async () => new Blob(['png']),
    });
    vi.stubGlobal('fetch', fetchMock);

    renderPanel();
    fireEvent.click(screen.getByText('Download'));

    await waitFor(() => expect(clicked).toHaveLength(1));
    expect(fetchMock).toHaveBeenCalledWith('https://cdn.example.com/uploads/abc123.png');
    expect(clicked[0].href).toBe('blob:http://localhost/obj-1');
    expect(clicked[0].download).toBe('Brand logo.png');
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('Download falls back to opening the file when the cross-origin fetch fails', async () => {
    mediaBase = 'https://cdn.example.com';
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('CORS')));

    renderPanel();
    fireEvent.click(screen.getByText('Download'));

    await waitFor(() =>
      expect(openSpy).toHaveBeenCalledWith('https://cdn.example.com/uploads/abc123.png', '_blank')
    );
    expect(clicked).toHaveLength(0);
  });

  it('Open file opens the file in a new tab without downloading', () => {
    renderPanel();
    fireEvent.click(screen.getByText('Open file'));

    expect(openSpy).toHaveBeenCalledWith('/uploads/abc123.png', '_blank');
    expect(clicked).toHaveLength(0);
  });
});

describe('FileDetailsPanel — rename', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockToast.mockReset();
  });

  afterEach(cleanup);

  const startRename = (value: string) => {
    fireEvent.click(screen.getByRole('button', { name: 'Edit name' }));
    const input = screen.getByDisplayValue('Brand logo.png');
    fireEvent.change(input, { target: { value } });
    fireEvent.blur(input);
  };

  it('keeps the draft and surfaces the refusal when a rename is refused', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      json: async () => ({ message: 'A file with that name already exists' }),
    });
    const onRefresh = vi.fn();
    render(<FileDetailsPanel file={file} onClose={vi.fn()} onRefresh={onRefresh} />);

    startRename('New logo.png');

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('A file with that name already exists', 'warning')
    );
    expect(onRefresh).not.toHaveBeenCalled();
    expect((screen.getByDisplayValue('New logo.png') as HTMLInputElement).value).toBe(
      'New logo.png'
    );
  });

  it('does not replace the shared rate-limit notice when a rename is throttled', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ message: 'ThrottlerException: Too Many Requests' }),
    });
    const onRefresh = vi.fn();
    render(<FileDetailsPanel file={file} onClose={vi.fn()} onRefresh={onRefresh} />);

    startRename('New logo.png');

    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockToast).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
    expect((screen.getByDisplayValue('New logo.png') as HTMLInputElement).value).toBe(
      'New logo.png'
    );
  });

  it('refreshes and leaves edit mode when a rename succeeds', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    const onRefresh = vi.fn();
    render(<FileDetailsPanel file={file} onClose={vi.fn()} onRefresh={onRefresh} />);

    startRename('New logo.png');

    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    expect(screen.queryByDisplayValue('New logo.png')).toBeNull();
    expect(mockToast).not.toHaveBeenCalled();
  });
});

describe('FileDetailsPanel — design previews and Designer actions', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockPush.mockReset();
    mockToast.mockReset();
  });

  afterEach(cleanup);

  const design: FileItem = {
    ...file,
    id: 'design-file',
    name: 'snapshot.pdesign',
    originalName: 'Snapshot.pdesign',
    path: '/uploads/snapshot.pdesign',
    thumbnail: '/thumbnails/snapshot.png',
    type: 'document',
    metadata: { kind: 'design', mode: 'video', durationMs: 65_000 },
  };

  it('shows a design thumbnail, identity, duration, and Designer action without a ZIP image', () => {
    const { container } = render(<FileDetailsPanel file={design} onClose={vi.fn()} onRefresh={vi.fn()} />);
    expect(screen.getByRole('img').getAttribute('src')).toBe('/thumbnails/snapshot.png');
    expect(screen.getByText('Video design')).toBeTruthy();
    expect(screen.getByText('1:05')).toBeTruthy();
    expect(screen.getByText('Open in Designer')).toBeTruthy();
    expect(container.querySelector('img[src="/uploads/snapshot.pdesign"]')).toBeNull();
  });

  it('shows an intentional design fallback and imports before opening the new design', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ id: 'imported-id' }) });
    const onClose = vi.fn();
    render(<FileDetailsPanel file={{ ...design, thumbnail: null }} onClose={onClose} onRefresh={vi.fn()} />);
    expect(screen.getByTestId('file-preview-fallback').textContent).toContain('Video design');
    expect(screen.queryByRole('img')).toBeNull();

    fireEvent.click(screen.getByText('Open in Designer'));

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/media/designer?designId=imported-id'));
    expect(mockFetch).toHaveBeenCalledWith('/media/designs/import-library', {
      method: 'POST',
      body: JSON.stringify({ fileId: 'design-file' }),
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the drawer open and reports import errors', async () => {
    mockFetch.mockResolvedValue({ ok: false, json: async () => ({ message: 'Unsupported bundle' }) });
    const onClose = vi.fn();
    render(<FileDetailsPanel file={design} onClose={onClose} onRefresh={vi.fn()} drawerMode />);

    fireEvent.click(screen.getByText('Open in Designer'));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('Unsupported bundle', 'warning'));
    expect(onClose).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('does not offer Designer for unsupported documents', () => {
    render(<FileDetailsPanel file={{ ...design, name: 'report.pdf', originalName: 'report.pdf', path: '/report.pdf', thumbnail: null, metadata: null }} onClose={vi.fn()} onRefresh={vi.fn()} />);
    expect(screen.getByText('No preview available')).toBeTruthy();
    expect(screen.queryByText('Open in Designer')).toBeNull();
  });
});

describe('FileDetailsPanel — mutation failures', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockToast.mockReset();
  });

  afterEach(cleanup);

  it('does not duplicate the shared rate-limit notice when rename is throttled', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ message: 'ThrottlerException: Too Many Requests' }),
    });
    const onRefresh = vi.fn();
    render(<FileDetailsPanel file={file} onClose={vi.fn()} onRefresh={onRefresh} />);

    fireEvent.click(screen.getByRole('button', { name: 'Edit name' }));
    const input = screen.getByLabelText('Name');
    fireEvent.change(input, { target: { value: 'New name.png' } });
    fireEvent.blur(input);

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith(
        '/files/f1/rename',
        expect.objectContaining({ method: 'PUT' })
      )
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    // LayoutContext.afterRequest already showed the shared localized notice.
    expect(mockToast).not.toHaveBeenCalled();
    expect(input).toHaveProperty('value', 'New name.png');
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('does not duplicate the shared rate-limit notice when adding a tag is throttled', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ message: 'ThrottlerException: Too Many Requests' }),
    });
    render(<FileDetailsPanel file={{ ...file, tags: '["existing"]' }} onClose={vi.fn()} onRefresh={vi.fn()} />);

    const input = screen.getByLabelText('Tags');
    fireEvent.change(input, { target: { value: 'new-tag' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith(
        '/files/f1/tags',
        expect.objectContaining({ method: 'PUT' })
      )
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mockToast).not.toHaveBeenCalled();
    expect(screen.queryByText('new-tag')).toBeNull();
    expect(screen.getByText('existing')).toBeTruthy();
  });

  it('does not duplicate the shared rate-limit notice when removing a tag is throttled', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ message: 'ThrottlerException: Too Many Requests' }),
    });
    render(<FileDetailsPanel file={{ ...file, tags: '["existing"]' }} onClose={vi.fn()} onRefresh={vi.fn()} />);

    fireEvent.click(screen.getByText('existing').querySelector('button')!);

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith(
        '/files/f1/tags',
        expect.objectContaining({ method: 'PUT' })
      )
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mockToast).not.toHaveBeenCalled();
    expect(screen.getByText('existing')).toBeTruthy();
  });

  it('keeps a failed rename editable and shows the server error', async () => {
    mockFetch.mockResolvedValue({ ok: false, json: async () => ({ message: 'Rename is not allowed' }) });
    const onRefresh = vi.fn();
    render(<FileDetailsPanel file={file} onClose={vi.fn()} onRefresh={onRefresh} />);

    fireEvent.click(screen.getByRole('button', { name: 'Edit name' }));
    const input = screen.getByLabelText('Name');
    fireEvent.change(input, { target: { value: 'New name.png' } });
    fireEvent.blur(input);

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('Rename is not allowed', 'warning'));
    expect(screen.getByLabelText('Name')).toHaveProperty('value', 'New name.png');
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('preserves a description draft and reports a network failure without a success toast', async () => {
    mockFetch.mockRejectedValue(new TypeError('Network unavailable'));
    const onRefresh = vi.fn();
    render(<FileDetailsPanel file={file} onClose={vi.fn()} onRefresh={onRefresh} />);

    const description = screen.getByLabelText('Description');
    fireEvent.change(description, { target: { value: 'Draft description' } });
    fireEvent.blur(description);

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('Failed to save file', 'warning'));
    expect(description).toHaveProperty('value', 'Draft description');
    expect(onRefresh).not.toHaveBeenCalled();
    expect(mockToast).not.toHaveBeenCalledWith('Description saved', 'success');
  });

  it('does not report a saved description when the server refuses the write', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ message: 'You cannot edit this file' }),
    });
    const onRefresh = vi.fn();
    render(<FileDetailsPanel file={file} onClose={vi.fn()} onRefresh={onRefresh} />);

    const description = screen.getByLabelText('Description');
    fireEvent.change(description, { target: { value: 'New copy' } });
    fireEvent.blur(description);

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('You cannot edit this file', 'warning')
    );
    expect(mockToast).not.toHaveBeenCalledWith('Description saved', 'success');
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('does not duplicate the shared rate-limit notice when saving a description is throttled', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ message: 'ThrottlerException: Too Many Requests' }),
    });
    const onRefresh = vi.fn();
    render(<FileDetailsPanel file={file} onClose={vi.fn()} onRefresh={onRefresh} />);

    const description = screen.getByLabelText('Description');
    fireEvent.change(description, { target: { value: 'New copy' } });
    fireEvent.blur(description);

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith(
        '/files/f1/description',
        expect.objectContaining({ method: 'PUT' })
      )
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    // LayoutContext.afterRequest already showed the shared localized notice.
    expect(mockToast).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('does not duplicate the shared rate-limit notice when trashing is throttled', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ message: 'ThrottlerException: Too Many Requests' }),
    });
    const onClose = vi.fn();
    const onRefresh = vi.fn();
    render(<FileDetailsPanel file={file} onClose={onClose} onRefresh={onRefresh} />);

    fireEvent.click(screen.getByText('Delete'));

    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/f1/trash', { method: 'POST' }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mockToast).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('reports the description as saved once the server accepts the write', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    const onRefresh = vi.fn();
    render(<FileDetailsPanel file={file} onClose={vi.fn()} onRefresh={onRefresh} />);

    const description = screen.getByLabelText('Description');
    fireEvent.change(description, { target: { value: 'New copy' } });
    fireEvent.blur(description);

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('Description saved', 'success')
    );
    expect(onRefresh).toHaveBeenCalled();
  });

  it('restores tags after failed add and remove requests', async () => {
    mockFetch.mockResolvedValue({ ok: false, json: async () => ({ message: 'Tags are read-only' }) });
    const onRefresh = vi.fn();
    render(<FileDetailsPanel file={{ ...file, tags: '["existing"]' }} onClose={vi.fn()} onRefresh={onRefresh} />);

    const input = screen.getByLabelText('Tags');
    fireEvent.change(input, { target: { value: 'new-tag' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('Tags are read-only', 'warning'));
    expect(screen.queryByText('new-tag')).toBeNull();
    expect(input).toHaveProperty('value', 'new-tag');
    expect(screen.getByText('existing')).toBeTruthy();

    fireEvent.click(screen.getByText('existing').querySelector('button')!);
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    expect(screen.getByText('existing')).toBeTruthy();
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('keeps the panel open after a failed delete, then closes after a successful retry', async () => {
    const onClose = vi.fn();
    const onRefresh = vi.fn();
    mockFetch.mockResolvedValueOnce({ ok: false, json: async () => ({ message: 'Delete is not allowed' }) });
    render(<FileDetailsPanel file={file} onClose={onClose} onRefresh={onRefresh} />);

    fireEvent.click(screen.getByText('Delete'));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('Delete is not allowed', 'warning'));
    expect(onClose).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();

    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
    fireEvent.click(screen.getByText('Delete'));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('File moved to trash', 'success'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});

describe('FileDetailsPanel — refused mutations', () => {
  const taggedFile: FileItem = { ...file, tags: JSON.stringify(['keep', 'drop']) };

  const renderWithSpies = (target: FileItem = taggedFile) => {
    const onClose = vi.fn();
    const onRefresh = vi.fn();
    render(<FileDetailsPanel file={target} onClose={onClose} onRefresh={onRefresh} />);
    return { onClose, onRefresh };
  };

  const refused = (status: number, message: string) => ({
    ok: false,
    status,
    json: async () => ({ message }),
  });

  beforeEach(() => {
    mockFetch.mockReset();
    mockToast.mockReset();
  });

  afterEach(cleanup);

  const deferredResponse = () => {
    let resolve!: (value: { ok: boolean; status: number; json: () => Promise<unknown> }) => void;
    const promise = new Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>(
      (r) => {
        resolve = r;
      }
    );
    return { promise, resolve };
  };

  const addTag = (value: string) => {
    const input = screen.getByPlaceholderText('Add tag...');
    fireEvent.change(input, { target: { value } });
    fireEvent.keyDown(input, { key: 'Enter' });
  };

  const tagOrder = () =>
    screen.getAllByText(/^(keep|drop|first|second|new)$/).map((el) => el.textContent);

  it('serializes tag writes so a refused tag cannot ride into the next request', async () => {
    const first = deferredResponse();
    const second = deferredResponse();
    mockFetch
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { onRefresh } = renderWithSpies();

    addTag('first');
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    expect(JSON.parse((mockFetch.mock.calls[0][1] as RequestInit).body as string).tags).toEqual([
      'keep',
      'drop',
      'first',
    ]);

    // A second tag can be entered while the first save is in flight, but its
    // request waits for the first to settle instead of sending a stale snapshot.
    addTag('second');
    expect(tagOrder()).toEqual(['keep', 'drop', 'first', 'second']);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    first.resolve(refused(402, 'Upgrade required'));

    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    expect(JSON.parse((mockFetch.mock.calls[1][1] as RequestInit).body as string).tags).toEqual([
      'keep',
      'drop',
      'second',
    ]);
    expect(mockToast).toHaveBeenCalledWith('Upgrade required', 'warning');

    second.resolve({ ok: true, status: 200, json: async () => ({}) });

    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    expect(tagOrder()).toEqual(['keep', 'drop', 'second']);
    expect(screen.queryByText('first')).toBeNull();
  });

  it('restores a refused removal in place before the next queued save', async () => {
    const first = deferredResponse();
    const second = deferredResponse();
    mockFetch
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { onRefresh } = renderWithSpies();

    fireEvent.click(within(screen.getByText('keep')).getByRole('button'));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    expect(JSON.parse((mockFetch.mock.calls[0][1] as RequestInit).body as string).tags).toEqual([
      'drop',
    ]);

    addTag('new');
    expect(tagOrder()).toEqual(['drop', 'new']);

    first.resolve(refused(403, 'You do not have permission'));

    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    expect(JSON.parse((mockFetch.mock.calls[1][1] as RequestInit).body as string).tags).toEqual([
      'keep',
      'drop',
      'new',
    ]);
    expect(mockToast).toHaveBeenCalledWith('You do not have permission', 'warning');

    second.resolve({ ok: true, status: 200, json: async () => ({}) });

    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    expect(tagOrder()).toEqual(['keep', 'drop', 'new']);
  });

  it('reports a refused description and keeps the draft and panel state', async () => {
    mockFetch.mockResolvedValue(refused(403, 'You do not have permission'));
    const { onRefresh } = renderWithSpies();

    const description = screen.getByPlaceholderText('Add a description...');
    fireEvent.change(description, { target: { value: 'New note' } });
    fireEvent.blur(description);

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('You do not have permission', 'warning')
    );
    expect(mockToast).not.toHaveBeenCalledWith('Description saved', 'success');
    expect(onRefresh).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('New note')).toBeTruthy();
  });

  it('leaves the 429 rate-limit notice to the shared fetch handler', async () => {
    mockFetch.mockResolvedValue(refused(429, 'ThrottlerException: Too Many Requests'));
    const { onRefresh } = renderWithSpies();

    const description = screen.getByPlaceholderText('Add a description...');
    fireEvent.change(description, { target: { value: 'New note' } });
    fireEvent.blur(description);

    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    expect(mockToast).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('does not report a tag write that settles after 3 s as failed', async () => {
    vi.useFakeTimers();
    try {
      const write = deferredResponse();
      mockFetch.mockReturnValueOnce(write.promise);
      const { onRefresh } = renderWithSpies();

      addTag('slow');
      expect(mockFetch).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });

      expect(mockToast).not.toHaveBeenCalled();
      expect(screen.getByText('slow')).toBeTruthy();
      expect(onRefresh).not.toHaveBeenCalled();

      write.resolve({ ok: true, status: 200, json: async () => ({}) });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(mockToast).not.toHaveBeenCalled();
      expect(onRefresh).toHaveBeenCalledTimes(1);
      expect(screen.getByText('slow')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reconciles a timed-out write whose tags were persisted', async () => {
    vi.useFakeTimers();
    try {
      const stalled = new Promise<never>(() => {});
      mockFetch.mockImplementation((url: string) => {
        if (url.startsWith('/files/by-ids')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              results: [{ id: 'f1', tags: JSON.stringify(['keep', 'drop', 'late']) }],
            }),
          });
        }
        return stalled;
      });
      const { onRefresh } = renderWithSpies();

      addTag('late');
      expect(mockFetch).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(TAG_WRITE_TIMEOUT_MS);
      });

      expect(mockFetch).toHaveBeenCalledWith(
        '/files/by-ids?ids=f1',
        expect.objectContaining({ signal: expect.anything() })
      );
      expect(mockToast).not.toHaveBeenCalled();
      expect(onRefresh).toHaveBeenCalledTimes(1);
      expect(screen.getByText('late')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a timed-out write as failed only after re-reading the file tags', async () => {
    vi.useFakeTimers();
    try {
      const stalled = new Promise<never>(() => {});
      mockFetch.mockImplementation((url: string) => {
        if (url.startsWith('/files/by-ids')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              results: [{ id: 'f1', tags: JSON.stringify(['keep', 'drop']) }],
            }),
          });
        }
        return stalled;
      });
      const { onRefresh } = renderWithSpies();

      addTag('late');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(TAG_WRITE_TIMEOUT_MS);
      });

      expect(mockFetch).toHaveBeenCalledWith(
        '/files/by-ids?ids=f1',
        expect.objectContaining({ signal: expect.anything() })
      );
      expect(mockToast).toHaveBeenCalledWith('Failed to add tag', 'warning');
      expect(screen.queryByText('late')).toBeNull();
      expect(screen.getByDisplayValue('late')).toBeTruthy();
      expect(onRefresh).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not wedge the tag queue behind a write that never settles', async () => {
    vi.useFakeTimers();
    try {
      const stalled = new Promise<never>(() => {});
      const second = deferredResponse();
      let putCalls = 0;
      mockFetch.mockImplementation((url: string) => {
        if (url.startsWith('/files/by-ids')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              results: [{ id: 'f1', tags: JSON.stringify(['keep', 'drop', 'first']) }],
            }),
          });
        }
        putCalls += 1;
        return putCalls === 1 ? stalled : second.promise;
      });
      const { onRefresh } = renderWithSpies();

      addTag('first');
      expect(putCalls).toBe(1);
      addTag('second');
      expect(tagOrder()).toEqual(['keep', 'drop', 'first', 'second']);
      expect(putCalls).toBe(1);

      // The first write never settles (a handled refusal can leave the shared
      // fetch hanging). Once the liveness bound expires the queue re-reads the
      // file's tags, confirms the first write landed, and sends the remaining
      // change with the confirmed array instead of waiting forever.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(TAG_WRITE_TIMEOUT_MS);
      });

      expect(putCalls).toBe(2);
      const secondPut = mockFetch.mock.calls.find(
        ([url, init]) => url === '/files/f1/tags' && (init as RequestInit)?.method === 'PUT'
      );
      expect(secondPut).toBeTruthy();
      const putCallsBodies = mockFetch.mock.calls
        .filter(([url]) => url === '/files/f1/tags')
        .map(([, init]) => JSON.parse((init as RequestInit).body as string).tags);
      expect(putCallsBodies[1]).toEqual(['keep', 'drop', 'first', 'second']);

      second.resolve({ ok: true, status: 200, json: async () => ({}) });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(onRefresh).toHaveBeenCalledTimes(2);
      expect(tagOrder()).toEqual(['keep', 'drop', 'first', 'second']);
      expect(mockToast).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rolls back an optimistically added tag and restores the input', async () => {
    mockFetch.mockResolvedValue(refused(402, 'Upgrade required'));
    const { onRefresh } = renderWithSpies();

    const input = screen.getByPlaceholderText('Add tag...');
    fireEvent.change(input, { target: { value: 'newtag' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('Upgrade required', 'warning'));
    expect(screen.queryByText('newtag')).toBeNull();
    expect(screen.getByDisplayValue('newtag')).toBeTruthy();
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('returns a rate-limited tag add to the input without its own toast', async () => {
    mockFetch.mockResolvedValue(refused(429, 'ThrottlerException: Too Many Requests'));
    const { onRefresh } = renderWithSpies();

    addTag('newtag');

    await waitFor(() => expect(screen.getByDisplayValue('newtag')).toBeTruthy());
    expect(screen.queryByText('newtag')).toBeNull();
    // The shared handler owns the (deduplicated) rate-limit notice.
    expect(mockToast).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('restores a rejected tag removal instead of dropping it from the panel', async () => {
    mockFetch.mockResolvedValue(refused(403, 'You do not have permission'));
    const { onRefresh } = renderWithSpies();

    fireEvent.click(within(screen.getByText('drop')).getByRole('button'));

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('You do not have permission', 'warning')
    );
    expect(screen.getByText('drop')).toBeTruthy();
    expect(screen.getByText('keep')).toBeTruthy();
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('keeps the panel open and the file in place when trashing is refused', async () => {
    mockFetch.mockResolvedValue(refused(403, 'You do not have permission'));
    const { onClose, onRefresh } = renderWithSpies();

    fireEvent.click(screen.getByText('Delete'));

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('You do not have permission', 'warning')
    );
    expect(mockToast).not.toHaveBeenCalledWith('File moved to trash', 'success');
    expect(onRefresh).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('refreshes, closes, and reports success only after the file is trashed', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
    const { onClose, onRefresh } = renderWithSpies();

    fireEvent.click(screen.getByText('Delete'));

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(mockToast).toHaveBeenCalledWith('File moved to trash', 'success');
    expect(mockToast).not.toHaveBeenCalledWith('You do not have permission', 'warning');
  });
});
