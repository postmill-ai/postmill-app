import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const openModalMock = vi.fn();
let allowed = true;

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: openModalMock }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => allowed }),
}));
vi.mock('./calendar-share-dialog', () => ({ CalendarShareDialog: () => <div>Share dialog</div> }));
vi.mock('./context', () => ({
  useCalendar: () => ({
    campaigns: [{ id: 'campaign-1', name: 'Launch', color: null as null }],
  }),
}));

import { CalendarShareButton } from './calendar-share-button';

describe('CalendarShareButton', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    allowed = true;
  });

  it('opens the client sharing dialog for users who can update posts', () => {
    render(<CalendarShareButton />);
    fireEvent.click(screen.getByRole('button', { name: 'Share with client' }));
    expect(openModalMock).toHaveBeenCalledOnce();
    expect(openModalMock.mock.calls[0][0].title).toBe('Share with client');
    expect(openModalMock.mock.calls[0][0].children.props.campaigns).toEqual([
      { id: 'campaign-1', name: 'Launch', color: null },
    ]);
  });

  it('is hidden for users without posts:update', () => {
    allowed = false;
    const { container } = render(<CalendarShareButton />);
    expect(container.firstChild).toBeNull();
  });
});
