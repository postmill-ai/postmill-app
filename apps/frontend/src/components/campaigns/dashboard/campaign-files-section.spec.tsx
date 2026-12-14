import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

const fetchMock = vi.fn();
const mutateFilesMock = vi.fn();
const onMutateMock = vi.fn();
const openModalMock = vi.fn();
const pickerOpenMock = vi.fn();
let filesData: any[] = [];
let permissionsResolved = true;
let permissionMap: Record<string, boolean> = {};

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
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
  useMediaPicker: () => ({
    open: pickerOpenMock,
    openWith: vi.fn(),
    close: vi.fn(),
    isOpen: false,
    element: null,
  }),
}));
vi.mock('swr', () => ({
  default: () => ({ data: [] }),
}));
vi.mock('@postmill-ai/frontend/components/composer/composer', () => ({
  Composer: () => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: Object.assign(
    (selector: any) => selector({ setCampaignId: vi.fn() }),
    { getState: () => ({ setCampaignId: vi.fn() }) }
  ),
}));
vi.mock('@postmill-ai/frontend/components/shared/close-modal-button', () => ({
  CloseModalButton: () => null,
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
  thumbnail: null,
  alt: null,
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
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
  mutateFilesMock.mockReset();
  onMutateMock.mockReset();
  openModalMock.mockReset();
  pickerOpenMock.mockReset();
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
});
