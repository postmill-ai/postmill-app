import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MultiFileComponent } from './file.component';

vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => null,
}));

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => true }),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/layout/use-media-tools-status', () => ({
  useMediaToolsStatus: () => ({ operationAvailable: () => false }),
}));

vi.mock('@postmill-ai/frontend/components/media-tools/use-media-picker', () => ({
  useMediaPicker: () => ({ open: vi.fn(), element: null }),
}));

vi.mock('@postmill-ai/frontend/components/composer/use-composer-import-folder', () => ({
  useComposerImportFolder: () => vi.fn(),
}));

vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('@postmill-ai/react/helpers/use.media.directory', () => ({
  useMediaDirectory: () => ({ set: (path: string) => path }),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('react-sortablejs', () => ({
  ReactSortable: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('next/dynamic', () => ({
  default: () => () => null,
}));

describe('MultiFileComponent media removal', () => {
  afterEach(cleanup);

  it('renders the shared remove badge and removes the selected media', () => {
    const onChange = vi.fn();
    const first = { id: 'media-1', path: '/first.png' };
    const second = { id: 'media-2', path: '/second.png' };

    render(
      <MultiFileComponent
        label="Media"
        description="Post media"
        dummy={false}
        allData={[]}
        value={[first, second]}
        text=""
        name="image"
        mediaNotAvailable
        onChange={onChange}
      />
    );

    const badges = screen.getAllByRole('button', { name: 'Remove media' });
    expect(badges).toHaveLength(2);
    expect(badges[0].getAttribute('data-tooltip-id')).toBe('tooltip');
    expect(badges[0].getAttribute('data-tooltip-content')).toBe('Remove media');
    expect(badges[0].hasAttribute('data-composer-media-remove')).toBe(true);

    fireEvent.click(badges[0]);

    expect(onChange).toHaveBeenCalledWith({
      target: { name: 'image', value: [second] },
    });
  });
});
