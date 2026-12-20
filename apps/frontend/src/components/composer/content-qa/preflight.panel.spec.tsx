import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { groupPreflightFindings, PreflightPanel } from './preflight.panel';
import type {
  PreflightFinding,
  PreflightResponse,
  PreflightResultItem,
} from './usePreflight';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (
      key: string,
      fallback?: string,
      params?: Record<string, string | number>,
    ) => {
      const singular: Record<string, string> = {
        before_post_accounts_ready: '{{count}} account ready',
        before_post_too_many_media:
          '{{platform}}: up to {{count}} media item',
      };
      const text =
        (params?.count === 1 && singular[key]) || fallback || key;
      return text.replace(/\{\{(\w+)\}\}/g, (_match, name) =>
        String(params?.[name] ?? ''),
      );
    },
}));

vi.mock('@postmill-ai/frontend/components/shared/platform-icon', () => ({
  PlatformIcon: ({ name }: { name: string }) => (
    <span role="img" aria-label={`${name} icon`} />
  ),
}));

afterEach(() => cleanup());

const finding = (over: Partial<PreflightFinding> = {}): PreflightFinding => ({
  code: 'media_required',
  severity: 'block',
  integrationId: 'int-1',
  providerIdentifier: 'instagram',
  field: 'media',
  params: { platform: 'Instagram' },
  ...over,
});

const item = (
  over: Partial<PreflightResultItem> = {},
): PreflightResultItem => ({
  integrationId: 'int-1',
  identifier: 'instagram',
  name: 'My connected account',
  platform: 'Instagram',
  valid: true,
  warnings: [],
  blocks: [],
  findings: [],
  characterCount: 72,
  maximumCharacters: 2200,
  ...over,
});

const response = (results: PreflightResultItem[]): PreflightResponse => ({
  passed: results.every((result) => result.findings.length === 0),
  results,
  blocking: results.filter((result) =>
    result.findings.some((entry) => entry.severity === 'block'),
  ),
});

const renderPanel = (
  data: PreflightResponse,
  overrides: Partial<React.ComponentProps<typeof PreflightPanel>> = {},
) =>
  render(
    <PreflightPanel
      data={data}
      expanded
      onToggle={vi.fn()}
      onFix={vi.fn()}
      {...overrides}
    />,
  );

describe('PreflightPanel', () => {
  it('uses plain grouped wording, platform identity, actions, and character counts', () => {
    const onFix = vi.fn();
    renderPanel(
      response([
        item({
          valid: false,
          blocks: ['Should have at least one media'],
          findings: [finding()],
        }),
        item({
          integrationId: 'int-2',
          identifier: 'facebook',
          name: 'Facebook account',
          platform: 'Facebook',
          findings: [
            finding({
              code: 'missing_alt_text',
              severity: 'check',
              integrationId: 'int-2',
              providerIdentifier: 'facebook',
              field: 'alt',
              params: { platform: 'Facebook' },
            }),
          ],
          characterCount: 72,
          maximumCharacters: 63206,
        }),
      ]),
      { onFix },
    );

    expect(screen.getByText('Before you post')).toBeTruthy();
    expect(screen.getByText('Fix before posting')).toBeTruthy();
    expect(screen.getByText('Good to check')).toBeTruthy();
    expect(
      screen.getByText('Instagram: at least one image or video required'),
    ).toBeTruthy();
    expect(screen.getByText('Add an image description')).toBeTruthy();
    expect(screen.getByText(/Instagram\s+72\s*\/\s*2,200/)).toBeTruthy();
    expect(screen.getByText(/Facebook\s+72\s*\/\s*63,206/)).toBeTruthy();
    expect(
      screen.queryByText(/Preflight|Blocking issues|Fix issues/),
    ).toBeNull();
    expect(screen.queryByText('My connected account')).toBeNull();

    fireEvent.click(
      screen.getByRole('button', { name: 'Add media: Instagram' }),
    );
    expect(onFix).toHaveBeenCalledWith(
      expect.objectContaining({
        integrationId: 'int-1',
        code: 'media_required',
      }),
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'Add description: Facebook' }),
    );
    expect(onFix).toHaveBeenLastCalledWith(
      expect.objectContaining({ integrationId: 'int-2', field: 'alt' }),
    );
  });

  it('merges the same finding from three accounts into one platform row and action', () => {
    const onFix = vi.fn();
    const fixtures = [
      ['int-1', 'instagram', 'Instagram'],
      ['int-2', 'facebook', 'Facebook'],
      ['int-3', 'threads', 'Threads'],
    ] as const;
    const results = fixtures.map(
      ([integrationId, providerIdentifier, platform]) =>
        item({
          integrationId,
          identifier: providerIdentifier,
          name: `Account ${integrationId}`,
          platform,
          valid: false,
          findings: [
            finding({
              integrationId,
              providerIdentifier,
              params: { platform },
            }),
          ],
        }),
    );

    expect(
      groupPreflightFindings(results.flatMap((result) => result.findings)),
    ).toHaveLength(1);
    renderPanel(response(results), { onFix });

    expect(screen.getByText('Instagram, Facebook, Threads')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /Add media:/ })).toHaveLength(
      1,
    );
    expect(screen.queryByText('Account int-2')).toBeNull();
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Add media: Instagram, Facebook, Threads',
      }),
    );
    expect(onFix).toHaveBeenCalledWith(
      expect.objectContaining({ integrationId: 'int-1' }),
    );
  });

  it('collapses to one summary line and exposes an accessible Show control', () => {
    const onToggle = vi.fn();
    renderPanel(
      response([
        item({ findings: [finding()] }),
        item({
          integrationId: 'int-2',
          findings: [
            finding({
              code: 'missing_alt_text',
              severity: 'check',
              integrationId: 'int-2',
              field: 'alt',
            }),
          ],
        }),
      ]),
      { expanded: false, onToggle },
    );

    const toggle = screen.getByRole('button', { name: 'Show' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByText('1 to fix · 1 to check')).toBeTruthy();
    expect(screen.queryByText('Fix before posting')).toBeNull();
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('references the checklist region only while it is mounted', () => {
    const data = response([item({ findings: [finding()] })]);
    const view = renderPanel(data, { expanded: false });

    const collapsed = screen.getByRole('button', { name: 'Show' });
    expect(collapsed.getAttribute('aria-expanded')).toBe('false');
    expect(collapsed.getAttribute('aria-controls')).toBeNull();

    view.rerender(
      <PreflightPanel
        data={data}
        expanded
        onToggle={vi.fn()}
        onFix={vi.fn()}
      />,
    );

    const expanded = screen.getByRole('button', { name: 'Hide' });
    const contentId = expanded.getAttribute('aria-controls');
    expect(contentId).toBeTruthy();
    expect(document.getElementById(contentId as string)).not.toBeNull();
  });

  it('shows a ready state when every platform passes', () => {
    renderPanel(response([item(), item({ integrationId: 'int-2' })]));

    expect(screen.getByText('2 accounts ready')).toBeTruthy();
    expect(
      screen.getByText('Your post is ready for every selected platform.'),
    ).toBeTruthy();
    expect(screen.queryByText('Fix before posting')).toBeNull();
    expect(screen.getAllByText(/Instagram\s+72\s*\/\s*2,200/)).toHaveLength(1);
  });

  it('uses the singular account label', () => {
    renderPanel(response([item()]));

    expect(screen.getByText('1 account ready')).toBeTruthy();
  });

  it('deduplicates Instagram Business and Standalone by providerName, not account name', () => {
    const results = [
      {
        integrationId: 'business-1',
        identifier: 'instagram',
        accountName: 'Business account',
      },
      {
        integrationId: 'standalone-1',
        identifier: 'instagram-standalone',
        accountName: 'Standalone account',
      },
    ].map(({ integrationId, identifier, accountName }) =>
      item({
        integrationId,
        identifier,
        name: accountName,
        providerName: 'Instagram',
        platform: 'Legacy platform label',
        findings: [
          finding({
            integrationId,
            providerIdentifier: identifier,
            params: { platform: 'Legacy platform label' },
          }),
        ],
      }),
    );

    renderPanel(response(results));

    expect(screen.getByText('Instagram')).toBeTruthy();
    expect(screen.getAllByRole('img', { name: 'Instagram icon' })).toHaveLength(
      1,
    );
    expect(
      screen.getByRole('button', { name: 'Add media: Instagram' }),
    ).toBeTruthy();
    expect(screen.queryByText('Instagram, Instagram')).toBeNull();
    expect(screen.queryByText(/Business account|Standalone account/)).toBeNull();
    expect(screen.queryByText(/Legacy platform label/)).toBeNull();
  });

  it('supports legacy platform labels and final identifier fallbacks', () => {
    const view = renderPanel(
      response([
        item({
          providerName: undefined,
          findings: [finding()],
        }),
      ]),
    );
    expect(screen.getByText('Instagram')).toBeTruthy();
    expect(
      screen.getByText(/Instagram\s+72\s*\/\s*2,200/),
    ).toBeTruthy();

    view.unmount();
    renderPanel(
      response([
        item({
          providerName: undefined,
          platform: undefined,
          findings: [finding({ params: { platform: undefined } })],
        }),
      ]),
    );
    expect(screen.getByText('Instagram')).toBeTruthy();
    expect(
      screen.getByText('Instagram: at least one image or video required'),
    ).toBeTruthy();
    expect(screen.getByText(/Instagram\s+72\s*\/\s*2,200/)).toBeTruthy();
    expect(screen.queryByText('My connected account')).toBeNull();
  });

  it('shows provider reasons for media, settings, and generic findings', () => {
    renderPanel(
      response([
        item({
          findings: [
            finding({
              code: 'media_invalid',
              params: {
                platform: 'Pinterest',
                message:
                  'If posting a video you have to also include a cover image as second media',
              },
            }),
            finding({
              code: 'invalid_settings',
              field: 'privacy_level',
              params: {
                platform: 'TikTok',
                message: 'privacy_level is required',
              },
            }),
            finding({
              code: 'provider_error',
              params: {
                platform: 'Google Business',
                message: 'Event posts require an event title',
              },
            }),
          ],
        }),
      ]),
    );

    expect(
      screen.getByText(
        'If posting a video you have to also include a cover image as second media',
      ),
    ).toBeTruthy();
    expect(screen.getByText('privacy_level is required')).toBeTruthy();
    expect(
      screen.getByText('Event posts require an event title'),
    ).toBeTruthy();
  });

  it('pluralizes the maximum-media label', () => {
    const view = renderPanel(
      response([
        item({
          findings: [
            finding({
              code: 'too_many_media',
              severity: 'check',
              params: { platform: 'Instagram', maxMedia: 1 },
            }),
          ],
        }),
      ]),
    );
    expect(
      screen.getByText('Instagram: up to 1 media item'),
    ).toBeTruthy();

    view.unmount();
    renderPanel(
      response([
        item({
          findings: [
            finding({
              code: 'too_many_media',
              severity: 'check',
              params: { platform: 'Instagram', maxMedia: 2 },
            }),
          ],
        }),
      ]),
    );
    expect(
      screen.getByText('Instagram: up to 2 media items'),
    ).toBeTruthy();
  });

  it('keeps character pills that differ across accounts on one platform', () => {
    renderPanel(
      response([
        item(),
        item({ integrationId: 'int-2', characterCount: 73 }),
      ]),
    );

    expect(screen.getByText(/Instagram\s+72\s*\/\s*2,200/)).toBeTruthy();
    expect(screen.getByText(/Instagram\s+73\s*\/\s*2,200/)).toBeTruthy();
  });
});
