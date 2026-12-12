import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { CalendarLegend } from './legend';
import { NO_CAMPAIGN_FILTER } from './model';

const useCalendarMock = vi.fn();
const setCampaignFilter = vi.fn();
const setListState = vi.fn();

vi.mock('./context', () => ({
  useCalendar: () => useCalendarMock(),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string) => fallback || _key,
}));

const inlineButton = (container: HTMLElement, label: string) =>
  [...container.querySelectorAll('button')].find(
    (button) =>
      button.textContent === label &&
      button.getAttribute('data-overflow-slot') === 'inline'
  )!;

describe('CalendarLegend', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useCalendarMock.mockReturnValue({
      campaigns: [{ id: 'campaign-1', name: 'Spring launch', color: '#0091ff' }],
      campaignFilter: [],
      setCampaignFilter,
      listState: 'all',
      setListState,
    });
  });

  it('selects a campaign and clears it when selected again', () => {
    const { container, rerender } = render(<CalendarLegend />);
    fireEvent.click(inlineButton(container, 'Spring launch'));
    expect(setCampaignFilter).toHaveBeenCalledWith(['campaign-1']);

    useCalendarMock.mockReturnValue({
      ...useCalendarMock(),
      campaignFilter: ['campaign-1'],
    });
    rerender(<CalendarLegend />);
    expect(inlineButton(container, 'Spring launch').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(inlineButton(container, 'Spring launch'));
    expect(setCampaignFilter).toHaveBeenLastCalledWith([]);
  });

  it('filters to posts without a campaign', () => {
    const { container } = render(<CalendarLegend />);
    fireEvent.click(inlineButton(container, 'No campaign'));
    expect(setCampaignFilter).toHaveBeenCalledWith([NO_CAMPAIGN_FILTER]);
  });

  it('toggles drafts independently of the campaign selection', () => {
    useCalendarMock.mockReturnValue({
      ...useCalendarMock(),
      campaignFilter: ['campaign-1'],
      listState: 'draft',
    });
    const { container } = render(<CalendarLegend />);

    expect(inlineButton(container, 'Spring launch').getAttribute('aria-pressed')).toBe('true');
    expect(inlineButton(container, 'Draft').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(inlineButton(container, 'Draft'));
    expect(setListState).toHaveBeenCalledWith('all');
  });
});
