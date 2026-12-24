import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';

const mockT = vi.fn((_key: string, fallback?: string) => fallback ?? _key);
const mockReplayTour = vi.fn();
let mockCanReplay = false;

vi.mock('@postmill-ai/frontend/components/guided-tour/provider', () => ({
  useGuidedTour: () => ({
    canReplay: mockCanReplay,
    replayTour: mockReplayTour,
  }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => mockT,
}));

vi.mock('@postmill-ai/react/helpers/safe.image', () => ({
  default: ({ src, alt, className }: any) => (
    // eslint-disable-next-line @next/next/no-img-element -- test mock
    <img src={src} alt={alt} className={className} />
  ),
}));

vi.mock('next/dynamic', () => ({
  default: (load: any) => {
    const Component = () => <div data-testid="mode">Mode</div>;
    Component.displayName = 'DynamicMode';
    return Component;
  },
}));

let mockUser: any = {
  id: 'u1',
  email: 'test@example.com',
  profile: { name: 'Test User' },
};

let mockPermissions: {
  isResolved: boolean;
  hasPermission: (resource: string, action: string) => boolean;
} = {
  isResolved: true,
  hasPermission: () => true,
};

vi.mock('../layout/user.context', () => ({
  useUser: () => mockUser,
}));

vi.mock('../layout/use-permissions', () => ({
  usePermissions: () => mockPermissions,
}));

vi.mock('../layout/language.component', () => ({
  LanguageMenuRow: ({ onOpen }: any) => (
    <button type="button" role="menuitem" onClick={onOpen}>
      Language
    </button>
  ),
}));

vi.mock('../layout/streak.component', () => ({
  StreakComponent: () => <div data-testid="streak">Streak</div>,
}));

vi.mock('../layout/organization.selector', () => ({
  OrganizationSelector: (): null => null,
}));

vi.mock('../layout/chrome.extension.component', () => ({
  ChromeExtensionComponent: (): null => null,
}));

vi.mock('./sentry.feedback.component', () => ({
  AttachToFeedbackIcon: () => (
    <button type="button">Help &amp; report a problem</button>
  ),
}));

import { UserAvatarMenu } from './user-avatar-menu';

describe('UserAvatarMenu', () => {
  beforeEach(() => {
    mockCanReplay = false;
    mockReplayTour.mockClear();
    mockUser = {
      id: 'u1',
      email: 'test@example.com',
      profile: { name: 'Test User' },
    };
    mockPermissions = { isResolved: true, hasPermission: () => true };
  });

  it('renders the avatar trigger and opens the menu', () => {
    render(<UserAvatarMenu />);
    const trigger = screen.getByRole('button', { name: /account menu/i });
    expect(trigger).toBeDefined();
    fireEvent.click(trigger);
    expect(screen.getByRole('menu')).toBeDefined();
    expect(screen.getByText('Profile')).toBeDefined();
    expect(screen.getByText('Settings')).toBeDefined();
    expect(screen.getByText('Log out')).toBeDefined();
    expect(
      screen.getByRole('button', { name: 'Help & report a problem' })
    ).toBeDefined();
  });

  it('shows Settings for an Editor that can manage channels', () => {
    mockPermissions = {
      isResolved: true,
      hasPermission: (resource: string, action: string) =>
        resource === 'channels' && action === 'manage',
    };
    render(<UserAvatarMenu />);
    fireEvent.click(screen.getByRole('button', { name: /account menu/i }));
    expect(screen.getByText('Settings')).toBeDefined();
  });

  it('keeps Settings for members without org permissions (self-scoped Approved Apps)', () => {
    mockPermissions = { isResolved: true, hasPermission: () => false };
    render(<UserAvatarMenu />);
    fireEvent.click(screen.getByRole('button', { name: /account menu/i }));
    expect(screen.getByText('Settings')).toBeDefined();
  });

  it('replays the current page tour from Help', async () => {
    mockCanReplay = true;
    render(<UserAvatarMenu />);
    fireEvent.click(screen.getByRole('button', { name: /account menu/i }));
    fireEvent.click(
      screen.getByRole('menuitem', { name: "Replay this page's tour" })
    );
    await waitFor(() => expect(mockReplayTour).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('omits Replay when the current page has no available tour', () => {
    render(<UserAvatarMenu />);
    fireEvent.click(screen.getByRole('button', { name: /account menu/i }));
    expect(screen.queryByText("Replay this page's tour")).toBeNull();
    expect(screen.getByText('Documentation')).toBeDefined();
  });

  it('returns focus to the trigger when Escape closes the menu', () => {
    render(<UserAvatarMenu />);
    const trigger = screen.getByRole('button', { name: /account menu/i });
    fireEvent.click(trigger);
    expect(screen.getByRole('menu')).toBeDefined();

    // Focus a row that unmounts on close; Escape must move focus back to the trigger.
    const profile = screen.getByRole('menuitem', { name: 'Profile' });
    profile.focus();
    expect(document.activeElement).toBe(profile);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
