import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const mockPush = vi.fn();
const mockPermissions = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => mockPermissions(),
}));

vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ profile: { name: 'Maya Chen' } }),
}));

vi.mock('@postmill-ai/frontend/components/layout/streak.component', () => ({
  StreakComponent: () => <div data-testid="streak" />,
}));

vi.mock('./customize.popover', () => ({
  CustomizePopover: () => <div data-testid="customize" />,
}));

import { DashboardHeader } from './dashboard.header';

beforeEach(() => {
  mockPush.mockClear();
  mockPermissions.mockReturnValue({
    isResolved: true,
    hasPermission: () => true,
  });
});

describe('DashboardHeader', () => {
  it('starts a design without guessing which tool you wanted', () => {
    render(<DashboardHeader sections={[]} />);

    // Closed until asked for — the menu must not be in the initial DOM.
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(screen.getByLabelText('New design'));
    expect(screen.getByRole('menu')).toBeTruthy();

    fireEvent.click(screen.getByRole('menuitem', { name: 'AI Designer' }));
    expect(mockPush).toHaveBeenCalledWith('/media/ai-designer');
  });

  it('routes the manual path at the Designer', () => {
    render(<DashboardHeader sections={[]} />);

    fireEvent.click(screen.getByLabelText('New design'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Designer' }));

    expect(mockPush).toHaveBeenCalledWith('/media/designer');
  });

  it('closes the menu on Escape', () => {
    render(<DashboardHeader sections={[]} />);

    fireEvent.click(screen.getByLabelText('New design'));
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens the campaign create modal rather than the bare list', () => {
    render(<DashboardHeader sections={[]} />);

    fireEvent.click(screen.getByLabelText('New campaign'));

    expect(mockPush).toHaveBeenCalledWith('/campaigns?new=1');
  });

  it('shows the Daily Brief button only once AI is known to be active', () => {
    const { rerender } = render(<DashboardHeader sections={[]} />);
    expect(screen.queryByLabelText('Daily brief')).toBeNull();

    rerender(<DashboardHeader sections={[]} showBriefButton />);
    expect(screen.getByLabelText('Daily brief')).toBeTruthy();
  });

  it.each([
    { resource: 'posts', denied: ['New post', 'New campaign'], allowed: 'New design' },
    { resource: 'media', denied: ['New design'], allowed: 'New post' },
  ])('hides create actions when $resource:create is denied', ({ resource, denied, allowed }) => {
    mockPermissions.mockReturnValue({
      isResolved: true,
      hasPermission: (current: string, action: string) =>
        current !== resource || action !== 'create',
    });
    render(<DashboardHeader sections={[]} />);

    for (const label of denied) {
      expect(screen.queryByLabelText(label)).toBeNull();
    }
    expect(screen.getByLabelText(allowed)).toBeTruthy();
  });

  it('keeps create actions visible while permissions are unresolved', () => {
    mockPermissions.mockReturnValue({
      isResolved: false,
      hasPermission: () => false,
    });
    render(<DashboardHeader sections={[]} />);

    expect(screen.getByLabelText('New post')).toBeTruthy();
    expect(screen.getByLabelText('New campaign')).toBeTruthy();
    expect(screen.getByLabelText('New design')).toBeTruthy();
  });

  it('keeps the settings control grouped with the design action when actions wrap', () => {
    render(<DashboardHeader sections={[]} showBriefButton />);

    const group = screen.getByTestId('customize').parentElement;
    expect(group).not.toBeNull();
    expect(group!.classList.contains('shrink-0')).toBe(true);
    expect(group!.contains(screen.getByLabelText('New design'))).toBe(true);
  });
});
