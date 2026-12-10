import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from 'vitest';
import { render, screen } from '@testing-library/react';
import i18next from 'i18next';
import en from '@postmill-ai/react/translation/locales/en/translation.json';
import ru from '@postmill-ai/react/translation/locales/ru/translation.json';

const translation = vi.hoisted(() => ({
  t: ((_key: string, fallback: string, vars?: Record<string, unknown>) =>
    vars
      ? fallback.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k] ?? ''))
      : fallback) as (
    key: string,
    fallback: string,
    vars?: Record<string, unknown>
  ) => string,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => translation.t,
}));

const catalogs = { en, ru } as const;
const instances = {
  en: i18next.createInstance(),
  ru: i18next.createInstance(),
};

function useCatalog(lng: keyof typeof catalogs) {
  translation.t = (key, fallback, vars) =>
    instances[lng].t(key, { defaultValue: fallback, ...vars }) as string;
}

beforeAll(async () => {
  for (const [lng, catalog] of Object.entries(catalogs)) {
    await instances[lng as keyof typeof catalogs].init({
      lng,
      fallbackLng: 'en',
      defaultNS: 'translation',
      resources: { [lng]: { translation: catalog } },
    });
  }
});

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/dashboard',
}));

let mockUser = {
  profile: { name: 'Rick', timezone: 'UTC' },
  streakSince: null,
  setupCompleted: undefined as boolean | undefined,
};

vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => mockUser,
}));

const mockPermissions = {
  isResolved: true,
  isSuperAdmin: false,
  isOwner: false,
  isAdmin: false,
  hasPermission: vi.fn(() => true),
};

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => mockPermissions,
}));

vi.mock('@postmill-ai/frontend/components/launches/helpers/use.integration.list', () => ({
  useIntegrationList: () => ({ data: [] }),
}));

vi.mock('./hooks/useDashboardSummary', () => ({
  useDashboardSummary: () => ({
    data: {
      totalPosts: 12,
      scheduledPosts: 3,
      publishedNext7: 5,
      channelsConnected: 2,
      commentUnreadCount: 0,
      upcomingPosts: [],
    },
    isLoading: false,
  }),
}));

vi.mock('./hooks/useSchedule', () => ({
  useSchedule: () => ({
    data: { days: [], gaps: [] },
    isLoading: false,
  }),
}));

vi.mock('./hooks/useDashboardCampaigns', () => ({
  useDashboardCampaigns: () => ({ data: [], isLoading: false }),
}));

vi.mock('./hooks/useInboxPreview', () => ({
  useInboxPreview: () => ({ data: { comments: [] }, isLoading: false }),
}));

vi.mock('./hooks/useMediaJobs', () => ({
  useMediaJobs: () => ({ data: { jobs: [], counts: { pending: 0, processing: 0, failed7d: 0 } }, isLoading: false }),
}));

vi.mock('./hooks/useUsage', () => ({
  useUsage: () => ({ data: { billingEnabled: false }, isLoading: false }),
}));

vi.mock('./hooks/useAiUsage', () => ({
  useAiUsage: () => ({ data: undefined, error: new Error('ignored'), isLoading: false }),
}));

vi.mock('./hooks/useAttention', () => ({
  useAttention: () => ({ data: { items: [] }, isLoading: false, retryPost: vi.fn(), dismissAnomaly: vi.fn() }),
}));

vi.mock('./hooks/useDailyBrief', () => ({
  useDailyBrief: () => ({ data: { cached: false }, isLoading: false, generate: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/layout/use-ai-active', () => ({
  useAiActive: () => false,
}));

let mockOverview: any = { data: undefined, isLoading: false };
let mockOverviewParams: any = undefined;
vi.mock('@postmill-ai/frontend/components/analytics/hooks/useOverview', () => ({
  useOverview: (params: any) => {
    mockOverviewParams = params;
    return mockOverview;
  },
}));

vi.mock('@postmill-ai/frontend/components/analytics/hooks/useRecommendations', () => ({
  useRecommendations: () => ({ data: { recommendations: [] }, isLoading: false }),
}));

vi.mock('@postmill-ai/frontend/components/analytics/charts/line.chart', () => ({
  LineChart: ({
    series,
    formatDate,
  }: {
    series: Array<{ date: string }>;
    formatDate?: (date: string, compact: boolean) => string;
  }) => (
    <div
      data-testid="line-chart"
      data-dates={series.map((point) => point.date).join(',')}
      data-labels={formatDate ? series.map((point) => formatDate(point.date, false)).join(',') : ''}
    />
  ),
}));

vi.mock('./widgets/channels.widget', () => ({
  ChannelsWidget: () => <div data-testid="channels-widget">Channels widget</div>,
}));

vi.mock('./widgets/kpi.strip', () => ({
  KpiStrip: () => <div data-testid="kpi-strip" />,
}));

import { DashboardComponent } from './dashboard.component';

describe('DashboardComponent shell', () => {
  beforeEach(() => {
    useCatalog('en');
    localStorage.clear();
    mockUser = {
      profile: { name: 'Rick', timezone: 'UTC' },
      streakSince: null,
      setupCompleted: undefined,
    };
    mockPermissions.isResolved = true;
    mockPermissions.isSuperAdmin = false;
    mockPermissions.isOwner = false;
    mockPermissions.isAdmin = false;
    mockPermissions.hasPermission.mockReturnValue(true);
    mockOverview = { data: undefined, isLoading: false };
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  it('renders the header, setup, attention, channels, kpi, trend, schedule, campaigns, inbox, media, usage, and recommendations sections', () => {
    render(<DashboardComponent />);

    expect(screen.getByText(/Rick/)).toBeTruthy();
    expect(screen.getByLabelText('Customize dashboard')).toBeTruthy();
    expect(screen.getByText('Welcome to Postmill')).toBeTruthy();
    expect(screen.getByText('Needs attention')).toBeTruthy();
    expect(screen.getByText('Your channels')).toBeTruthy();
    expect(screen.getByTestId('channels-widget')).toBeTruthy();
    expect(screen.getByText('At a glance')).toBeTruthy();
    expect(screen.getByText('7-day engagement')).toBeTruthy();
    expect(screen.getByText('Next 7 days')).toBeTruthy();
    expect(screen.getByText('Active campaigns')).toBeTruthy();
    expect(screen.getByText('Inbox')).toBeTruthy();
    expect(screen.getByText('Media queue')).toBeTruthy();
    expect(screen.getByText('Usage & budget')).toBeTruthy();
    expect(screen.getByText('Recommendations')).toBeTruthy();
  });

  it('hides a section when its id is in dashboard_prefs', () => {
    localStorage.setItem('dashboard_prefs', JSON.stringify({ hidden: ['kpi'], v: 1 }));
    render(<DashboardComponent />);

    expect(screen.queryByText('At a glance')).toBeNull();
    expect(screen.getByText('7-day engagement')).toBeTruthy();
  });

  it('hides billing/media sections for a viewer-role member', () => {
    mockPermissions.hasPermission.mockImplementation(
      (resource: string) => resource === 'analytics' || resource === 'posts'
    );

    render(<DashboardComponent />);

    expect(screen.getByText('At a glance')).toBeTruthy();
    expect(screen.getByText('Next 7 days')).toBeTruthy();
    expect(screen.queryByText('Usage & budget')).toBeNull();
    expect(screen.queryByText('Media queue')).toBeNull();
    expect(screen.queryByText('Your channels')).toBeNull();
  });

  it('passes the original ISO date to the Home chart for current-year tooltips', () => {
    mockOverview = {
      data: {
        kpis: [{ metric: 'views', format: 'number' }],
        series: { views: [{ date: '2026-12-09', value: 1 }] },
      },
      isLoading: false,
    };
    render(<DashboardComponent />);

    expect(screen.getByTestId('line-chart').getAttribute('data-dates')).toBe('2026-12-09');
    // Display labels use the catalog's chart_date_format (en: "MMM D").
    expect(screen.getByTestId('line-chart').getAttribute('data-labels')).toBe('Dec 9');
  });

  it('preserves the ISO date when using the real Russian catalog', () => {
    mockOverview = {
      data: {
        kpis: [{ metric: 'views', format: 'number' }],
        series: { views: [{ date: '2026-12-09', value: 1 }] },
      },
      isLoading: false,
    };
    useCatalog('ru');
    render(<DashboardComponent />);

    expect(screen.getByTestId('line-chart').getAttribute('data-dates')).toBe('2026-12-09');
    // The ISO source keeps the year; the label is localized with ru "D.M".
    expect(screen.getByTestId('line-chart').getAttribute('data-labels')).toBe('9.12');
  });

  it('shows the setup notice to a member of an unfinished organization', () => {
    mockUser.setupCompleted = false;
    render(<DashboardComponent />);

    expect(screen.getByRole('note').textContent).toBe(
      'Your workspace owner or an admin still needs to finish setup.',
    );
  });

  it.each(['isAdmin', 'isOwner', 'isSuperAdmin'] as const)(
    'hides the setup notice for a privileged user: %s',
    (role) => {
      mockUser.setupCompleted = false;
      mockPermissions[role] = true;
      render(<DashboardComponent />);

      expect(screen.queryByRole('note')).toBeNull();
    },
  );

  it('hides the setup notice after setup is complete', () => {
    mockUser.setupCompleted = true;
    render(<DashboardComponent />);

    expect(screen.queryByRole('note')).toBeNull();
  });

  it('does not show the setup notice before permissions resolve', () => {
    mockUser.setupCompleted = false;
    mockPermissions.isResolved = false;
    render(<DashboardComponent />);

    expect(screen.queryByRole('note')).toBeNull();
  });

  describe('when the configured timezone differs from the browser', () => {
    const originalTz = process.env.TZ;

    beforeEach(() => {
      process.env.TZ = 'America/Los_Angeles';
      vi.useFakeTimers({ toFake: ['Date'] });
      // 16:00 in Los Angeles is already the next calendar day in Auckland.
      vi.setSystemTime(new Date('2026-12-10T16:00:00.000Z'));
      localStorage.setItem('timezone', 'Pacific/Auckland');
    });

    afterEach(() => {
      vi.useRealTimers();
      process.env.TZ = originalTz;
    });

    it('ends the 7-day tile on the configured-zone today', () => {
      mockOverviewParams = undefined;

      render(<DashboardComponent />);

      expect(mockOverviewParams?.to).toBe('2026-12-11');
      expect(mockOverviewParams?.from).toBe('2026-12-04');
    });
  });
});
