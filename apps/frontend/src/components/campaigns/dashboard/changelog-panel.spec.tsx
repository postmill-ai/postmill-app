import React from 'react';
import { render, screen } from '@testing-library/react';
import { ChangelogPanel } from './changelog-panel';

const mockT = (_key: string, fallback: string, params?: Record<string, any>) =>
  Object.entries(params || {})
    .filter(([key]) => key !== 'interpolation')
    .reduce((text, [key, value]) => {
      const raw = String(value);
      const escaped =
        params?.interpolation?.escapeValue === false
          ? raw
          : raw.replaceAll('&', '&amp;').replaceAll("'", '&#39;').replaceAll('/', '&#x2F;');
      return text.replaceAll(`{{${key}}}`, escaped);
    }, fallback);

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => mockT,
}));

const log = (overrides: Record<string, any>) => ({
  id: 'log-1',
  action: 'campaign.item.add',
  details: JSON.stringify({ itemName: 'Spring/Summer' }),
  createdAt: new Date('2026-01-02T03:04:05Z').toISOString(),
  user: { name: "O'Brien & Co" },
  ...overrides,
});

describe('ChangelogPanel', () => {
  it('uses the translated teammate fallback instead of an email or user id', () => {
    render(
      <ChangelogPanel
        logs={[log({ user: { name: null, email: 'private@example.com' }, userId: 'user-1' })]}
      />
    );

    expect(screen.getByText('Team member added this campaign to Spring/Summer')).toBeTruthy();
    expect(screen.queryByText(/private@example.com|user-1/)).toBeNull();
  });

  it('renders interpolated user and item text literally instead of HTML entities', () => {
    render(<ChangelogPanel logs={[log({})]} />);

    expect(screen.getByText("O'Brien & Co added this campaign to Spring/Summer")).toBeTruthy();
    expect(screen.queryByText(/&amp;|&#39;|&#x2F;/)).toBeNull();
  });
});
