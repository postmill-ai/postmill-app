import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

const mockOnboarding = vi.fn();
const mockClear = vi.fn();
let appliedFilterCount = 0;

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/ui/onboarding-empty-state', () => ({
  OnboardingEmptyState: (props: any) => {
    mockOnboarding(props);
    return <div data-testid="posts-empty-state" />;
  },
}));
vi.mock('./context', () => ({
  useCalendar: () => ({ appliedFilterCount, clearAllFilters: mockClear }),
}));

import { PostsEmptyState } from './posts-empty-state';

beforeEach(() => {
  vi.clearAllMocks();
  appliedFilterCount = 0;
});

describe('PostsEmptyState', () => {
  it('uses onboarding copy and the composer action when no filters are active', () => {
    render(<PostsEmptyState />);
    expect(mockOnboarding).toHaveBeenCalledWith(expect.objectContaining({
      title: 'No posts in this view',
      filtered: false,
    }));
  });

  it('uses filtered copy and the shared clear-all callback', () => {
    appliedFilterCount = 2;
    render(<PostsEmptyState />);
    expect(mockOnboarding).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Nothing matches these filters',
      filtered: true,
      onClearFilters: mockClear,
    }));
    expect(screen.getByTestId('posts-empty-state')).toBeTruthy();
  });
});
