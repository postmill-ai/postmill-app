import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const mockPush = vi.fn();
const mockAddChannel = vi.fn();
const mockClear = vi.fn();
let state = { hasChannels: false, hasPosts: false as boolean | undefined, mediaProviderActive: false as boolean | undefined, isLoading: false };
let allowed = true;

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }) }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/launches/add.provider.component', () => ({
  useAddProvider: () => mockAddChannel,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => allowed }),
}));
vi.mock('./use-onboarding-state', () => ({ useOnboardingState: () => state }));
vi.mock('./empty-state', () => ({
  EmptyState: ({ title, action }: any) => <div><span>{title}</span>{action}</div>,
}));
vi.mock('@postmill-ai/frontend/components/analytics/kit/states', () => ({
  EmptyState: ({ title, action }: any) => <div><span>{title}</span>{action}</div>,
}));

import { OnboardingEmptyState } from './onboarding-empty-state';

beforeEach(() => {
  vi.clearAllMocks();
  state = { hasChannels: false, hasPosts: false, mediaProviderActive: false, isLoading: false };
  allowed = true;
});

describe('OnboardingEmptyState', () => {
  it('connects a channel before offering post creation', () => {
    render(<OnboardingEmptyState title="No posts" description="Plan posts" />);
    fireEvent.click(screen.getByRole('button', { name: 'Connect a channel' }));
    expect(mockAddChannel).toHaveBeenCalledTimes(1);
  });

  it('offers first-post creation when channels exist but lifetime posts are zero', () => {
    state = { ...state, hasChannels: true };
    render(<OnboardingEmptyState title="No posts" description="Plan posts" />);
    fireEvent.click(screen.getByRole('button', { name: 'Create your first post' }));
    expect(mockPush).toHaveBeenCalledWith('/posts/post');
  });

  it('opens the inbox for an established organization', () => {
    state = { ...state, hasChannels: true, hasPosts: true };
    render(<OnboardingEmptyState title="No comments" description="Reply here" topic="inbox" />);
    fireEvent.click(screen.getByRole('button', { name: 'Open inbox' }));
    expect(mockPush).toHaveBeenCalledWith('/replies');
  });

  it('suppresses inbox navigation when the inbox is already open', () => {
    state = { ...state, hasChannels: true, hasPosts: true };
    render(
      <OnboardingEmptyState
        title="No comments"
        description="Reply here"
        topic="inbox"
        isInboxPage
      />
    );
    expect(screen.queryByRole('button', { name: 'Open inbox' })).toBeNull();
  });

  it('selects media setup before opening a studio', () => {
    const { rerender } = render(<OnboardingEmptyState title="No renders" description="Render here" topic="media" />);
    fireEvent.click(screen.getByRole('button', { name: 'Set up media generation' }));
    expect(mockPush).toHaveBeenCalledWith('/settings/content/ai-media');

    state = { ...state, mediaProviderActive: true };
    rerender(<OnboardingEmptyState title="No renders" description="Render here" topic="media" />);
    fireEvent.click(screen.getByRole('button', { name: 'Open a studio' }));
    expect(mockPush).toHaveBeenCalledWith('/media');
  });

  it('uses only Clear filters for filtered results', () => {
    render(<OnboardingEmptyState title="No matches" description="Clear filters" filtered onClearFilters={mockClear} />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(mockClear).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Connect a channel' })).toBeNull();
  });

  it('hides forbidden mutations after permissions resolve', () => {
    allowed = false;
    render(<OnboardingEmptyState title="No posts" description="Ask an admin" />);
    expect(screen.queryByRole('button', { name: 'Connect a channel' })).toBeNull();
  });
});
