import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

const { mockI18next } = vi.hoisted(() => ({
  mockI18next: { resolvedLanguage: 'en' as string | undefined },
}));

vi.mock('@postmill-ai/react/translation/i18next', () => ({ default: mockI18next }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string, vars?: Record<string, unknown>) =>
    vars
      ? fallback.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(vars[name] ?? ''))
      : fallback,
}));

// Pin the runtime west of UTC: date-only catalog values arrive as UTC midnight
// and used to render as the previous day in US timezones.
process.env.TZ = 'America/New_York';

import ProviderListShell, {
  type ProviderConfigItem,
} from './provider-list-shell';

const renderShell = (provider: Partial<ProviderConfigItem> = {}) =>
  render(
    <ProviderListShell
      providers={[
        {
          id: 's3',
          identifier: 's3',
          name: 'AWS S3',
          enabled: true,
          version: 'v1',
          versionStatus: 'deprecated',
          sunsetAt: '2027-01-01T00:00:00.000Z',
          ...provider,
        },
      ]}
      onConfigure={() => undefined}
      onRemove={() => undefined}
      title="Storage"
      ProviderIconComponent={() => <span aria-hidden="true" />}
    />,
  );

describe('ProviderListShell deprecation banner', () => {
  beforeEach(() => {
    mockI18next.resolvedLanguage = 'en';
  });

  it.each(['2027-01-01', '2027-01-01T00:00:00.000Z'])(
    'renders %s as its calendar date west of UTC',
    (sunsetAt) => {
      renderShell({ sunsetAt });

      expect(
        screen.getByText(/will be retired on January 1, 2027/),
      ).toBeDefined();
    },
  );

  it("formats the sunset date in the app's language", () => {
    mockI18next.resolvedLanguage = 'fr';

    renderShell();

    expect(screen.getByText(/1 janvier 2027/)).toBeDefined();
  });
});
