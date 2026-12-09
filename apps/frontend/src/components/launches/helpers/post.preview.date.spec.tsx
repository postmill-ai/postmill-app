import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import dayjs from 'dayjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PostPreviewDate } from './post.preview.date';

const isUSMock = vi.hoisted(() => vi.fn());

vi.mock('@postmill-ai/frontend/components/launches/helpers/isuscitizen.utils', () => ({
  isUSCitizen: isUSMock,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, unknown>) =>
    fallback.replace(/\{\{(\w+)\}\}/g, (_match, key) => String(params?.[key] ?? '')),
}));

describe('PostPreviewDate', () => {
  beforeEach(() => {
    isUSMock.mockReturnValue(true);
  });

  afterEach(() => {
    cleanup();
  });

  it('uses Draft when no date is available', () => {
    render(<PostPreviewDate />);
    expect(screen.getByText('Draft')).toBeTruthy();
  });

  it('uses Draft for a draft even when it retains a date', () => {
    render(<PostPreviewDate date={dayjs('2026-11-20T10:00:00')} postState="DRAFT" />);
    expect(screen.getByText('Draft')).toBeTruthy();
    expect(screen.queryByText(/Scheduled/)).toBeNull();
  });

  it('formats US scheduled dates with a 12-hour clock', () => {
    render(<PostPreviewDate date={dayjs('2026-11-20T16:05:00')} postState="QUEUE" />);
    expect(screen.getByText('Scheduled · Nov 20 at 04:05 PM')).toBeTruthy();
  });

  it('formats global published dates with a 24-hour clock', () => {
    isUSMock.mockReturnValue(false);
    render(
      <PostPreviewDate date={dayjs('2026-11-20T16:05:00')} postState="PUBLISHED" />
    );
    expect(screen.getByText('Published · 20 Nov at 16:05')).toBeTruthy();
  });
});
