import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockClearContent = vi.fn();
const mockEditor = {
  getHTML: () => '<p>Keep this note</p>',
  getText: () => 'Keep this note',
  commands: { clearContent: mockClearContent },
  isActive: () => false,
  chain: () => ({
    focus: () => ({
      insertContent: () => ({ run: vi.fn() }),
    }),
  }),
};

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/media-tools/use-media-picker', () => ({
  useMediaPicker: () => ({ open: vi.fn(), element: null }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  usePromptModal: () => ({ open: vi.fn() }),
}));
vi.mock('@tiptap/react', () => ({
  useEditor: () => mockEditor,
  EditorContent: () => <div>Editor content</div>,
}));

import { DiscussionEditor } from './discussion-editor';

const loadList = vi.fn().mockResolvedValue([]);

beforeEach(() => {
  vi.clearAllMocks();
});

describe('DiscussionEditor submission', () => {
  it('preserves the composed content when the submit handler reports failure', async () => {
    const onSubmit = vi.fn().mockResolvedValue(false);
    render(<DiscussionEditor onSubmit={onSubmit} loadList={loadList} />);

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('<p>Keep this note</p>'));
    expect(mockClearContent).not.toHaveBeenCalled();
  });

  it('clears the editor after a successful submission', async () => {
    const onSubmit = vi.fn().mockResolvedValue(true);
    render(<DiscussionEditor onSubmit={onSubmit} loadList={loadList} />);

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(mockClearContent).toHaveBeenCalledOnce());
  });
});
