import React from 'react';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorWrapper } from './editor';
import { useLaunchStore } from './store';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () =>
    (key: string, fallback?: string, params?: Record<string, string | number>) =>
      Object.entries(params || {}).reduce(
        (text, [name, value]) =>
          text.replaceAll(`{{${name}}}`, String(value)),
        fallback || key
      ),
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
  useUppyUploader: () => ({ clear: vi.fn(), addFile: vi.fn() }),
}));
vi.mock('@uppy/react', () => ({ Dashboard: () => null }));
vi.mock('react-dropzone', () => ({
  useDropzone: () => ({ getRootProps: () => ({}), isDragActive: false }),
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

const dribbble = {
  id: 'dribbble-1',
  identifier: 'dribbble',
  providerName: 'Dribbble',
  name: 'Design account',
  picture: '/account.png',
  editor: 'normal',
} as any;

describe('EditorWrapper inherited channel content', () => {
  beforeEach(() => {
    useLaunchStore.getState().reset();
    useLaunchStore.getState().setAllIntegrations([dribbble]);
    useLaunchStore.getState().addOrRemoveSelectedIntegration(dribbble, {});
    useLaunchStore.getState().setGlobalValue([
      { id: 'post-1', content: '<p>Shared text</p>', delay: 0, media: [] },
    ]);
    useLaunchStore.getState().setCurrent(dribbble.id);
    useLaunchStore.getState().setEditor('normal');
  });

  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
  });

  it('keeps shared text visible and read-only until Customize forks it', async () => {
    render(<EditorWrapper totalPosts={1} value="" />);

    expect(await screen.findByText('Shared text')).toBeTruthy();
    expect(
      screen.getByText('Using the same text as All channels')
    ).toBeTruthy();
    const editor = document.querySelector('.ProseMirror');
    expect(editor?.getAttribute('contenteditable')).toBe('false');
    expect(
      screen.queryByText('Click this button to exit global editing and customize the post for this channel')
    ).toBeNull();

    fireEvent.click(
      screen.getByRole('button', { name: 'Customize for Dribbble' })
    );
    expect(useLaunchStore.getState().internal[0].integrationValue).toEqual(
      useLaunchStore.getState().global
    );
    expect(
      screen.queryByText('Using the same text as All channels')
    ).toBeNull();
    await waitFor(() =>
      expect(
        document.querySelector('.ProseMirror')?.getAttribute('contenteditable')
      ).toBe('true')
    );
  });

  it('retains the separate create-set lock', async () => {
    useLaunchStore.getState().setIsCreateSet(true);
    render(<EditorWrapper totalPosts={1} value="" />);

    expect(
      await screen.findByText("You can't edit networks when creating a set")
    ).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: 'Customize for Dribbble' })
    ).toBeNull();
  });
});
