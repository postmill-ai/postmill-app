import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import 'dayjs/locale/de';
import i18next from 'i18next';
import { createDesignerStore } from './designer.store';
import { DesignerTitle } from './designer-title';

dayjs.extend(relativeTime);

const fetchMock = vi.fn();
const openModal = vi.fn();
const toastShow = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toastShow }),
}));
// The real useT suspends on i18next's async resource backend. Without a
// Suspense boundary some runs commit an empty tree and every query fails
// (KAN-2031); these assertions use the English fallbacks anyway.
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, options?: Record<string, unknown>) =>
    fallback.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
      String(options?.[name] ?? '')
    ),
}));

describe('DesignerTitle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renames without spell-check and exposes the full long name', () => {
    const store = createDesignerStore();
    const longName = 'Spring launch — Instagram Post with the complete campaign name';
    store.getState().loadDesign(store.getState().doc, 'design-1', longName);
    render(<DesignerTitle store={store} applyingFilters={false} onMoveFolder={vi.fn()} />);

    const input = screen.getByRole('textbox', { name: 'Design name' });
    expect(input.getAttribute('spellcheck')).toBe('false');
    expect(input).toHaveProperty('title', longName);
    expect(input.getAttribute('data-tooltip-content')).toContain(longName);
    expect(input.getAttribute('data-tooltip-content')).toContain('Click to rename');

    fireEvent.change(input, { target: { value: 'Renamed campaign' } });
    expect(store.getState().designName).toBe('Renamed campaign');
    expect(store.getState().isDirty).toBe(true);
    expect(screen.getByRole('status', { name: 'Design save status' }).textContent).toBe('Unsaved changes');
  });

  it('shows saving, saved relative time, failures, and filter progress in priority order', () => {
    const store = createDesignerStore();
    store.getState().loadDesign(store.getState().doc, 'design-1', 'Campaign');
    const { rerender } = render(<DesignerTitle store={store} applyingFilters={false} onMoveFolder={vi.fn()} />);
    expect(screen.getByRole('status').textContent).toBe('Saved');

    act(() => store.getState().setDesignName('Draft'));
    act(() => store.getState().setSaving(true));
    expect(screen.getByRole('status').textContent).toBe('Saving…');

    act(() => store.getState().markSaved());
    expect(screen.getByRole('status').textContent).toBe('Saved · just now');

    act(() => store.getState().setSaveFailed(true));
    expect(screen.getByRole('status').textContent).toBe('Save failed — retrying');
    act(() => store.getState().setSaveRetryPaused(true));
    expect(screen.getByRole('status').textContent).toBe('Save failed — will retry on next edit');

    rerender(<DesignerTitle store={store} applyingFilters={true} onMoveFolder={vi.fn()} />);
    expect(screen.getByRole('status').textContent).toBe('Applying filters…');
  });

  it('opens the shared folder tree and moves to the selected folder', async () => {
    const store = createDesignerStore();
    const onMoveFolder = vi.fn().mockResolvedValue(true);
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => [{
        id: 'folder-1', name: 'Campaigns', parentId: null as null, children: [] as never[],
        _count: { files: 2, designs: 1, children: 0 },
      }],
    });
    let modalChildren: ((close: () => void) => React.ReactNode) | undefined;
    openModal.mockImplementation((params) => { modalChildren = params.children; });
    render(<DesignerTitle store={store} applyingFilters={false} onMoveFolder={onMoveFolder} />);

    fireEvent.click(screen.getByRole('button', { name: 'Move to folder' }));
    await waitFor(() => expect(openModal).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith('/files/folders');

    render(<>{modalChildren?.(vi.fn())}</>);
    fireEvent.click(screen.getByRole('button', { name: /Campaigns 3/ }));
    await waitFor(() => expect(onMoveFolder).toHaveBeenCalledWith({ id: 'folder-1', name: 'Campaigns' }));
  });

  it('shows a folder-load failure without opening a modal', async () => {
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ message: 'Folders unavailable' }) });
    render(
      <DesignerTitle store={createDesignerStore()} applyingFilters={false} onMoveFolder={vi.fn()} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Move to folder' }));
    await waitFor(() => expect(toastShow).toHaveBeenCalledWith('Folders unavailable', 'warning'));
    expect(openModal).not.toHaveBeenCalled();
  });

  it('replaces a throttled folder load with the rate-limit notice', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ statusCode: 429, message: 'ThrottlerException: Too Many Requests' }),
    });
    render(
      <DesignerTitle store={createDesignerStore()} applyingFilters={false} onMoveFolder={vi.fn()} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Move to folder' }));
    await waitFor(() => expect(toastShow).toHaveBeenCalledWith(
      'Too many requests. Please slow down and try again in a moment.',
      'warning'
    ));
    expect(toastShow).not.toHaveBeenCalledWith(
      expect.stringContaining('ThrottlerException'),
      expect.anything()
    );
    expect(openModal).not.toHaveBeenCalled();
  });

  it('renders the saved age in the selected UI language, not the global locale', () => {
    const originalLanguage = i18next.resolvedLanguage;
    dayjs.locale('en');
    i18next.resolvedLanguage = 'de';

    try {
      const store = createDesignerStore();
      store.getState().loadDesign(store.getState().doc, 'design-1', 'Draft');
      render(<DesignerTitle store={store} applyingFilters={false} onMoveFolder={vi.fn()} />);
      expect(screen.getByRole('status', { name: 'Design save status' }).textContent).toBe('Saved');

      act(() => {
        // 5 minutes and 10 seconds ago: safely inside dayjs's "5 minutes" bucket.
        store.setState({ lastSaved: new Date(Date.now() - 310_000) });
      });

      expect(
        screen.getByRole('status', { name: 'Design save status' }).textContent
      ).toBe('Saved · vor 5 Minuten');
      expect(dayjs.locale()).toBe('en');
    } finally {
      dayjs.locale('en');
      i18next.resolvedLanguage = originalLanguage;
    }
  });
});
