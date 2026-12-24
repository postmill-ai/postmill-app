import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';

const fetchMock = vi.fn();
const toasterShowMock = vi.fn();
const mutateFilesMock = vi.fn();
const onMutateMock = vi.fn();
const openModalMock = vi.fn();
const pickerOpenMock = vi.fn();
const pickerCloseMock = vi.fn();
const setCampaignIdMock = vi.fn();
let filesData: any[] = [];
let permissionsResolved = true;
let permissionMap: Record<string, boolean> = {};
let pickerIsOpen = false;
let pickerOptions: any = null;

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toasterShowMock }),
}));
vi.mock('@postmill-ai/react/helpers/use.media.directory', () => ({
  useMediaDirectory: () => ({ set: (path: string) => path }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: openModalMock, closeAll: vi.fn() }),
  areYouSure: vi.fn().mockResolvedValue(true),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: permissionsResolved,
    hasPermission: (resource: string, action: string) =>
      permissionMap[`${resource}:${action}`] === true,
  }),
}));
vi.mock('@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks', () => ({
  useCampaignFiles: () => ({
    data: filesData,
    isLoading: false,
    mutate: mutateFilesMock,
  }),
}));
vi.mock('@postmill-ai/frontend/components/media-tools/use-media-picker', () => ({
  useMediaPicker: (options: any) => {
    pickerOptions = options;
    return {
      open: pickerOpenMock,
      openWith: vi.fn(),
      close: pickerCloseMock,
      isOpen: pickerIsOpen,
      element: null as null,
    };
  },
}));
vi.mock('swr', () => ({
  default: () => ({ data: [] as never[] }),
}));
vi.mock('@postmill-ai/frontend/components/composer/composer', () => ({
  Composer: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: Object.assign(
    (selector: any) => selector({ setCampaignId: setCampaignIdMock }),
    { getState: () => ({ setCampaignId: setCampaignIdMock }) }
  ),
}));
vi.mock('@postmill-ai/frontend/components/shared/close-modal-button', () => ({
  CloseModalButton: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/files/file-preview-modal', () => ({
  FilePreviewModal: ({ file, onNewPostDraft, onRemoveFromCampaign }: any) => (
    <div>
      <span>Preview {file.name}</span>
      {onNewPostDraft && (
        <button type="button" onClick={() => onNewPostDraft(file)}>
          New Post Draft
        </button>
      )}
      {onRemoveFromCampaign && (
        <button type="button" onClick={() => onRemoveFromCampaign(file)}>
          Remove from campaign
        </button>
      )}
    </div>
  ),
}));

import { CampaignFilesSection } from './campaign-files-section';

const file = {
  id: 'f1',
  name: 'Hero',
  originalName: 'Hero.png',
  path: 'hero.png',
  thumbnail: null as null,
  alt: null as null,
  createdAt: '2026-01-01T00:00:00Z',
  fileSize: 1234,
};

const renderSection = () =>
  render(<CampaignFilesSection campaignId="c1" onMutate={onMutateMock} />);

const renderPreview = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Hero.png' }));
  expect(openModalMock).toHaveBeenCalledTimes(1);
  const children = openModalMock.mock.calls[0][0].children;
  return render(children);
};

beforeEach(() => {
  filesData = [file];
  permissionsResolved = true;
  permissionMap = {};
  pickerIsOpen = false;
  pickerOptions = null;
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
  toasterShowMock.mockReset();
  mutateFilesMock.mockReset();
  onMutateMock.mockReset();
  openModalMock.mockReset();
  pickerOpenMock.mockReset();
  pickerCloseMock.mockReset();
  setCampaignIdMock.mockReset();
});

afterEach(cleanup);

describe('CampaignFilesSection permissions', () => {
  it('keeps files readable and previewable without mutation controls for a viewer', () => {
    permissionMap = { 'posts:create': false, 'posts:update': false };
    renderSection();

    expect(screen.getByText('Hero.png')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add files' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove from campaign' })).toBeNull();

    const preview = renderPreview();
    expect(within(preview.container).getByText('Preview Hero')).toBeTruthy();
    expect(within(preview.container).queryByRole('button', { name: 'New Post Draft' })).toBeNull();
    expect(
      within(preview.container).queryByRole('button', { name: 'Remove from campaign' })
    ).toBeNull();
  });

  it('offers New Post Draft with posts:create but hides update controls', () => {
    permissionMap = { 'posts:create': true, 'posts:update': false };
    renderSection();

    expect(screen.queryByRole('button', { name: 'Add files' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove from campaign' })).toBeNull();

    const preview = renderPreview();
    expect(within(preview.container).getByRole('button', { name: 'New Post Draft' })).toBeTruthy();
    expect(
      within(preview.container).queryByRole('button', { name: 'Remove from campaign' })
    ).toBeNull();
  });

  it('offers add and remove controls with posts:update but hides create-only controls', () => {
    permissionMap = { 'posts:create': false, 'posts:update': true };
    renderSection();

    expect(screen.getByRole('button', { name: 'Add files' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove from campaign' })).toBeTruthy();

    const preview = renderPreview();
    expect(within(preview.container).queryByRole('button', { name: 'New Post Draft' })).toBeNull();
    expect(
      within(preview.container).getByRole('button', { name: 'Remove from campaign' })
    ).toBeTruthy();
  });

  it('retains controls while permissions are unresolved', () => {
    permissionsResolved = false;
    permissionMap = { 'posts:create': false, 'posts:update': false };
    renderSection();

    expect(screen.getByRole('button', { name: 'Add files' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove from campaign' })).toBeTruthy();

    const preview = renderPreview();
    expect(within(preview.container).getByRole('button', { name: 'New Post Draft' })).toBeTruthy();
    expect(
      within(preview.container).getByRole('button', { name: 'Remove from campaign' })
    ).toBeTruthy();
  });

  it('drops preview mutation actions and blocks frozen handlers once unresolved permissions resolve read-only', async () => {
    permissionsResolved = false;
    permissionMap = {};
    const section = renderSection();

    fireEvent.click(screen.getByRole('button', { name: 'Hero.png' }));
    const children = openModalMock.mock.calls[0][0].children as React.ReactElement;
    const preview = render(children);
    expect(within(preview.container).getByRole('button', { name: 'New Post Draft' })).toBeTruthy();
    expect(
      within(preview.container).getByRole('button', { name: 'Remove from campaign' })
    ).toBeTruthy();

    permissionsResolved = true;
    permissionMap = { 'posts:create': false, 'posts:update': false };
    section.rerender(<CampaignFilesSection campaignId="c1" onMutate={onMutateMock} />);

    await act(async () => {
      fireEvent.click(within(preview.container).getByRole('button', { name: 'New Post Draft' }));
      fireEvent.click(
        within(preview.container).getByRole('button', { name: 'Remove from campaign' })
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(setCampaignIdMock).not.toHaveBeenCalled();
    expect(openModalMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();

    preview.rerender(React.cloneElement(children));
    expect(within(preview.container).queryByRole('button', { name: 'New Post Draft' })).toBeNull();
    expect(
      within(preview.container).queryByRole('button', { name: 'Remove from campaign' })
    ).toBeNull();
  });

  it('closes an open Add files picker and ignores its confirmation after resolving read-only', async () => {
    permissionsResolved = false;
    permissionMap = {};
    pickerIsOpen = true;
    const section = renderSection();
    const openedConfirm = pickerOptions.onConfirm;
    expect(openedConfirm).toBeTypeOf('function');
    expect(pickerCloseMock).not.toHaveBeenCalled();

    permissionsResolved = true;
    permissionMap = { 'posts:create': false, 'posts:update': false };
    section.rerender(<CampaignFilesSection campaignId="c1" onMutate={onMutateMock} />);

    expect(pickerCloseMock).toHaveBeenCalledTimes(1);
    await openedConfirm([{ fileId: 'f1' }]);
    await pickerOptions.onConfirm([{ fileId: 'f1' }]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('settles a mixed attachment batch, refreshes, warns, and returns only confirmed ids', async () => {
    permissionMap = { 'posts:create': false, 'posts:update': true };
    renderSection();
    expect(pickerOptions.onConfirm).toBeTypeOf('function');
    fetchMock
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(new Error('network down'));

    const outcome = await pickerOptions.onConfirm([{ fileId: 'f1' }, { fileId: 'f2' }]);

    expect(outcome).toEqual(['f1']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(toasterShowMock).toHaveBeenCalledWith(
      '{{count}} of {{total}} files could not be attached',
      'warning'
    );
    expect(mutateFilesMock).toHaveBeenCalledTimes(1);
    expect(onMutateMock).toHaveBeenCalledTimes(1);
  });

  it('shows neutral empty-state copy to read-only roles without referencing Add files', () => {
    filesData = [];
    permissionsResolved = true;
    permissionMap = { 'posts:create': false, 'posts:update': false };
    renderSection();

    expect(screen.queryByRole('button', { name: 'Add files' })).toBeNull();
    expect(screen.getByText('No files found')).toBeTruthy();
    expect(screen.queryByText(/Click Add files/)).toBeNull();
  });

  it('keeps the Add files empty-state guidance for roles that can update', () => {
    filesData = [];
    permissionsResolved = true;
    permissionMap = { 'posts:create': false, 'posts:update': true };
    renderSection();

    expect(screen.getByRole('button', { name: 'Add files' })).toBeTruthy();
    expect(
      screen.getByText('No files yet. Click Add files to attach files to this campaign.')
    ).toBeTruthy();
  });
});
