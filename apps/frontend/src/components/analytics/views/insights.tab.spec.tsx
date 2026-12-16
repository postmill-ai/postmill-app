import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { InsightsSection } from './insights.types';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_k: string, d: string) => d,
}));

const { mockMounts, mockStatuses } = vi.hoisted(() => ({
  mockMounts: vi.fn(),
  mockStatuses: {} as Record<string, string>,
}));

vi.mock('./best-time.tab', () => ({
  BestTimeTab: ({ onContentStatus }: any) => {
    React.useEffect(() => {
      mockMounts('mount:best-time');
      return () => mockMounts('unmount:best-time');
    }, []);
    React.useEffect(() => onContentStatus?.(mockStatuses['best-time']), [onContentStatus]);
    return <div data-testid="best-time" />;
  },
}));
vi.mock('./recommendations.tab', () => ({
  RecommendationsTab: ({ onContentStatus }: any) => {
    React.useEffect(() => {
      mockMounts('mount:recommendations');
      return () => mockMounts('unmount:recommendations');
    }, []);
    React.useEffect(() => onContentStatus?.(mockStatuses.recommendations), [onContentStatus]);
    return <div data-testid="recs" />;
  },
}));
vi.mock('./alerts.section', () => ({
  AlertsSection: ({ onContentStatus }: any) => {
    React.useEffect(() => {
      mockMounts('mount:alerts');
      return () => mockMounts('unmount:alerts');
    }, []);
    React.useEffect(() => onContentStatus?.(mockStatuses.alerts), [onContentStatus]);
    return <div data-testid="alerts" />;
  },
}));
vi.mock('./content-insights.section', () => ({
  ContentInsightsSection: ({ onContentStatus }: any) => {
    React.useEffect(() => {
      mockMounts('mount:content');
      return () => mockMounts('unmount:content');
    }, []);
    React.useEffect(() => onContentStatus?.(mockStatuses.content), [onContentStatus]);
    return <div data-testid="content" />;
  },
}));
vi.mock('./health.section', () => ({
  HealthSection: ({ onContentStatus }: any) => {
    React.useEffect(() => {
      mockMounts('mount:health');
      return () => mockMounts('unmount:health');
    }, []);
    React.useEffect(() => onContentStatus?.(mockStatuses.health), [onContentStatus]);
    return <div data-testid="health" />;
  },
}));

import { InsightsTab } from './insights.tab';

const ControlledInsights = ({
  initialSection,
  onChange,
}: {
  initialSection?: string;
  onChange: (section: InsightsSection) => void;
}) => {
  const [section, setSection] = React.useState(initialSection);
  return (
    <InsightsTab
      integrations={['i1']}
      section={section}
      onSectionChange={(next) => {
        onChange(next);
        setSection(next);
      }}
    />
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(mockStatuses, {
    'best-time': 'content',
    recommendations: 'content',
    content: 'content',
    alerts: 'content',
    health: 'content',
  });
});

describe('InsightsTab', () => {
  it('renders five tabs and mounts only the selected panel', () => {
    const onSectionChange = vi.fn();
    render(<InsightsTab section="best-time" onSectionChange={onSectionChange} />);

    expect(screen.getAllByRole('tab')).toHaveLength(5);
    expect(screen.getByTestId('best-time')).toBeTruthy();
    for (const testId of ['recs', 'content', 'alerts', 'health']) {
      expect(screen.queryByTestId(testId)).toBeNull();
    }
    const selected = screen.getByRole('tab', { name: 'Best time' });
    expect(selected.getAttribute('aria-selected')).toBe('true');
    expect(selected.getAttribute('data-overflow-slot')).toBe('inline');
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(selected.id);
    expect(selected.getAttribute('aria-controls')).toBe(screen.getByRole('tabpanel').id);
    expect(onSectionChange).not.toHaveBeenCalled();
  });

  it('only references a mounted tabpanel', () => {
    render(<InsightsTab section="best-time" onSectionChange={vi.fn()} />);

    for (const tab of screen.getAllByRole('tab')) {
      const controls = tab.getAttribute('aria-controls');
      if (controls) {
        expect(document.getElementById(controls)).not.toBeNull();
      }
    }
    expect(
      screen
        .getByRole('tab', { name: 'Recommendations' })
        .getAttribute('aria-controls'),
    ).toBeNull();
  });

  it('selects a panel by click and unmounts the previous panel hook', () => {
    const onSectionChange = vi.fn();
    render(<ControlledInsights initialSection="best-time" onChange={onSectionChange} />);

    fireEvent.click(screen.getByRole('tab', { name: 'Recommendations' }));

    expect(onSectionChange).toHaveBeenCalledWith('recommendations');
    expect(screen.queryByTestId('best-time')).toBeNull();
    expect(screen.getByTestId('recs')).toBeTruthy();
    expect(mockMounts).toHaveBeenCalledWith('unmount:best-time');
    expect(mockMounts).toHaveBeenCalledWith('mount:recommendations');
    expect(screen.getByRole('tab', { name: 'Recommendations' }).getAttribute('aria-selected')).toBe(
      'true'
    );
  });

  it('supports arrow-key selection through OverflowTabs', () => {
    const onSectionChange = vi.fn();
    render(<ControlledInsights initialSection="best-time" onChange={onSectionChange} />);

    fireEvent.keyDown(screen.getByRole('tab', { name: 'Best time' }), { key: 'ArrowRight' });

    expect(onSectionChange).toHaveBeenCalledWith('recommendations');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Recommendations' }));
    expect(screen.getByRole('tab', { name: 'Recommendations' }).getAttribute('aria-selected')).toBe(
      'true'
    );
  });

  it('keeps an explicitly selected empty panel instead of advancing', () => {
    const onSectionChange = vi.fn();
    Object.assign(mockStatuses, { 'best-time': 'content', alerts: 'empty' });
    render(<InsightsTab section="alerts" onSectionChange={onSectionChange} />);

    expect(screen.getByTestId('alerts')).toBeTruthy();
    expect(screen.queryByTestId('best-time')).toBeNull();
    expect(onSectionChange).not.toHaveBeenCalled();
    expect(screen.getByRole('tab', { name: 'Alerts' }).getAttribute('data-overflow-slot')).toBe(
      'inline'
    );
  });

  it('defaults to the first panel with content', () => {
    const onSectionChange = vi.fn();
    Object.assign(mockStatuses, {
      'best-time': 'empty',
      recommendations: 'empty',
      content: 'content',
    });
    render(<InsightsTab onSectionChange={onSectionChange} />);

    expect(screen.getByTestId('content')).toBeTruthy();
    expect(onSectionChange).toHaveBeenCalledWith('content');
    expect(mockMounts).not.toHaveBeenCalledWith('mount:alerts');
    expect(mockMounts).not.toHaveBeenCalledWith('mount:health');
  });

  it('skips a panel error while discovering healthy content', () => {
    const onSectionChange = vi.fn();
    Object.assign(mockStatuses, { 'best-time': 'empty', recommendations: 'error' });
    render(<InsightsTab onSectionChange={onSectionChange} />);

    expect(screen.queryByTestId('recs')).toBeNull();
    expect(screen.getByTestId('content')).toBeTruthy();
    expect(onSectionChange).toHaveBeenCalledWith('content');
    expect(mockMounts).not.toHaveBeenCalledWith('mount:alerts');
  });

  it('falls back to Best time when every panel is empty', () => {
    const onSectionChange = vi.fn();
    for (const key of ['best-time', 'recommendations', 'content', 'alerts', 'health']) {
      mockStatuses[key] = 'empty';
    }
    render(<ControlledInsights onChange={onSectionChange} />);

    expect(onSectionChange).toHaveBeenLastCalledWith('best-time');
    expect(screen.getByTestId('best-time')).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Best time' }).getAttribute('aria-selected')).toBe(
      'true'
    );
  });

  it('replaces an invalid section through default discovery', () => {
    const onSectionChange = vi.fn();
    render(<InsightsTab section="unknown" onSectionChange={onSectionChange} />);

    expect(screen.getByTestId('best-time')).toBeTruthy();
    expect(onSectionChange).toHaveBeenCalledWith('best-time');
  });
});
