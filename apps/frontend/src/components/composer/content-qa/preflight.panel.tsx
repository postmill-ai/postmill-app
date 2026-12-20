'use client';

import { FC, useId, useMemo } from 'react';
import {
  PreflightFinding,
  PreflightResponse,
  PreflightResultItem,
} from './usePreflight';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { Button } from '@postmill-ai/react/form/button';
import { PlatformIcon } from '@postmill-ai/frontend/components/shared/platform-icon';
import { getChannelPlatformName } from '@postmill-ai/frontend/components/shared/channel-platform-label';

interface PreflightPanelProps {
  data: PreflightResponse;
  expanded: boolean;
  onToggle: () => void;
  onFix: (finding: PreflightFinding) => void;
}

interface GroupedFinding {
  key: string;
  code: string;
  severity: PreflightFinding['severity'];
  field?: string;
  params: PreflightFinding['params'];
  findings: PreflightFinding[];
}

export const groupPreflightFindings = (
  findings: PreflightFinding[],
): GroupedFinding[] => {
  const groups = new Map<string, GroupedFinding>();
  for (const finding of findings) {
    const { platform: _platform, ...params } = finding.params;
    const key = JSON.stringify([
      finding.severity,
      finding.code,
      finding.field,
      params,
    ]);
    const existing = groups.get(key);
    if (existing) {
      existing.findings.push(finding);
      continue;
    }
    groups.set(key, {
      key,
      code: finding.code,
      severity: finding.severity,
      field: finding.field,
      params: finding.params,
      findings: [finding],
    });
  }
  return [...groups.values()];
};

const resultPlatform = (item: PreflightResultItem) =>
  getChannelPlatformName({
    identifier: item.identifier,
    providerName: item.providerName ?? item.platform,
  });

export const PreflightPanel: FC<PreflightPanelProps> = ({
  data,
  expanded,
  onToggle,
  onFix,
}) => {
  const t = useT();
  const contentId = useId();
  const resultsByIntegrationId = useMemo(
    () => new Map(data.results.map((item) => [item.integrationId, item])),
    [data.results],
  );
  const findingPlatform = (finding: PreflightFinding) => {
    const result = resultsByIntegrationId.get(finding.integrationId);
    return getChannelPlatformName({
      identifier: finding.providerIdentifier,
      providerName:
        result?.providerName ?? finding.params.platform ?? result?.platform,
    });
  };
  const groups = useMemo(
    () => groupPreflightFindings(data.results.flatMap((item) => item.findings)),
    [data.results],
  );
  const blocks = groups.filter((group) => group.severity === 'block');
  const checks = groups.filter((group) => group.severity === 'check');
  const ready = data.results.filter(
    (item) => item.findings.length === 0,
  ).length;
  const number = (value: number) => new Intl.NumberFormat().format(value);
  const characterResults = useMemo(() => {
    const seen = new Set<string>();
    return data.results.filter((item) => {
      if (!item.maximumCharacters) {
        return false;
      }
      const key = JSON.stringify([
        resultPlatform(item),
        item.characterCount || 0,
        item.maximumCharacters,
      ]);
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
  }, [data.results]);

  const summary = [
    blocks.length > 0
      ? t('before_post_to_fix', '{{count}} to fix', { count: blocks.length })
      : null,
    checks.length > 0
      ? t('before_post_to_check', '{{count}} to check', {
          count: checks.length,
        })
      : null,
    ready > 0
      ? t('before_post_accounts_ready', '{{count}} accounts ready', {
          count: ready,
        })
      : null,
  ].filter(Boolean);

  const platformsFor = (group: GroupedFinding) => {
    const platforms = new Map<string, { identifier: string; name: string }>();
    for (const finding of group.findings) {
      const name = findingPlatform(finding);
      if (!platforms.has(name)) {
        platforms.set(name, {
          identifier: finding.providerIdentifier,
          name,
        });
      }
    }
    return [...platforms.values()];
  };

  const messageFor = (group: GroupedFinding) => {
    const platform = platformsFor(group)
      .map((item) => item.name)
      .join(', ');
    switch (group.code) {
      case 'empty_content':
        return t(
          'before_post_empty_content',
          '{{platform}}: text or an image required',
          { platform },
        );
      case 'too_long':
        return t('before_post_too_long', '{{platform}}: caption too long', {
          platform,
        });
      case 'invalid_settings':
        return group.field === 'title'
          ? t('before_post_title_required', '{{platform}}: title required', {
              platform,
            })
          : t(
              'before_post_invalid_settings',
              '{{platform}}: setting to fix',
              { platform },
            );
      case 'media_required':
        return t(
          'before_post_media_required',
          '{{platform}}: at least one image or video required',
          { platform },
        );
      case 'media_invalid':
        return t(
          'before_post_media_invalid',
          '{{platform}}: incompatible image or video',
          { platform },
        );
      case 'missing_alt_text':
        return t('before_post_missing_alt', 'Add an image description');
      case 'too_many_media':
        return t(
          'before_post_too_many_media',
          '{{platform}}: up to {{count}} media items',
          { platform, count: Number(group.params.maxMedia) },
        );
      case 'links_present':
        return t(
          'before_post_links_present',
          'Check that the links in your post are safe and work',
        );
      case 'first_comment_unsupported':
        return t(
          'before_post_first_comment',
          '{{platform}}: first comment unsupported',
          { platform },
        );
      default:
        return t(
          'before_post_generic_finding',
          '{{platform}}: attention required',
          { platform },
        );
    }
  };

  const detailFor = (group: GroupedFinding) =>
    ['invalid_settings', 'media_invalid', 'provider_error'].includes(
      group.code,
    ) && typeof group.params.message === 'string'
      ? group.params.message
      : null;

  const actionFor = (group: GroupedFinding) => {
    if (group.code === 'invalid_settings') {
      return group.field === 'title'
        ? t('before_post_add_title', 'Add title')
        : t('before_post_open_settings', 'Open settings');
    }
    switch (group.code) {
      case 'media_required':
        return t('before_post_add_media', 'Add media');
      case 'missing_alt_text':
        return t('before_post_add_description', 'Add description');
      case 'too_long':
        return t('before_post_edit_caption', 'Edit caption');
      case 'media_invalid':
      case 'too_many_media':
        return t('before_post_review_media', 'Review media');
      case 'first_comment_unsupported':
        return t('before_post_open_settings', 'Open settings');
      default:
        return t('before_post_edit_post', 'Edit post');
    }
  };

  const renderGroup = (group: GroupedFinding) => {
    const platforms = platformsFor(group);
    const detail = detailFor(group);
    return (
      <div
        key={group.key}
        className="rounded-[8px] border border-newTableBorder bg-newBgColor p-[12px] flex flex-col gap-[10px]"
      >
        <div className="flex items-start gap-[10px]">
          <div className="flex -space-x-1 pt-[2px]">
            {platforms.map((platform) => (
              <PlatformIcon
                key={`${platform.identifier}:${platform.name}`}
                identifier={platform.identifier}
                name={platform.name}
                size={22}
                rounded
                className="rounded-full bg-newBgColorInner ring-2 ring-newBgColor"
              />
            ))}
          </div>
          <div className="flex-1 min-w-0">
            <div className="text-[12px] font-[600] text-newTableText">
              {platforms.map((platform) => platform.name).join(', ')}
            </div>
            <div className="text-[14px] text-textColor">
              {messageFor(group)}
            </div>
            {detail && (
              <div className="text-[12px] text-newTableText mt-[4px]">
                {detail}
              </div>
            )}
          </div>
        </div>
        <div>
          <Button
            secondary
            className="h-[32px]! px-[12px]! text-[12px]!"
            aria-label={`${actionFor(group)}: ${platforms
              .map((platform) => platform.name)
              .join(', ')}`}
            onClick={() => onFix(group.findings[0])}
          >
            {actionFor(group)}
          </Button>
        </div>
      </div>
    );
  };

  return (
    <section
      aria-label={t('before_post_title', 'Before you post')}
      className="rounded-[12px] border border-newTableBorder bg-newBgColorInner overflow-hidden"
    >
      <div className="p-[12px] flex items-center gap-[10px] flex-wrap">
        <h2 className="text-[14px] font-[600] text-textColor">
          {t('before_post_title', 'Before you post')}
        </h2>
        <div className="flex-1 flex items-center gap-[6px] flex-wrap text-[12px] text-newTableText">
          {expanded ? (
            <>
              {blocks.length > 0 && (
                <span className="rounded-full bg-dangerText/10 text-dangerText px-[8px] py-[3px]">
                  {t('before_post_to_fix', '{{count}} to fix', {
                    count: blocks.length,
                  })}
                </span>
              )}
              {checks.length > 0 && (
                <span className="rounded-full bg-priorityMedium/10 text-priorityMedium px-[8px] py-[3px]">
                  {t('before_post_to_check', '{{count}} to check', {
                    count: checks.length,
                  })}
                </span>
              )}
              {ready > 0 && (
                <span className="rounded-full bg-(--positive)/10 text-(--positive) px-[8px] py-[3px]">
                  {t(
                    'before_post_accounts_ready',
                    '{{count}} accounts ready',
                    {
                      count: ready,
                    },
                  )}
                </span>
              )}
            </>
          ) : (
            <span>{summary.join(' · ')}</span>
          )}
        </div>
        <Button
          secondary
          className="h-[30px]! px-[10px]! text-[12px]!"
          onClick={onToggle}
          aria-expanded={expanded}
          aria-controls={expanded ? contentId : undefined}
        >
          {expanded
            ? t('before_post_hide', 'Hide')
            : t('before_post_show', 'Show')}
        </Button>
      </div>

      {expanded && (
        <div
          id={contentId}
          className="border-t border-newTableBorder p-[12px] flex flex-col gap-[16px]"
        >
          {blocks.length > 0 && (
            <div>
              <h3 className="text-[13px] font-[600] text-dangerText mb-[8px]">
                {t('before_post_fix_group', 'Fix before posting')}
              </h3>
              <div className="flex flex-col gap-[8px]">
                {blocks.map(renderGroup)}
              </div>
            </div>
          )}
          {checks.length > 0 && (
            <div>
              <h3 className="text-[13px] font-[600] text-priorityMedium mb-[8px]">
                {t('before_post_check_group', 'Good to check')}
              </h3>
              <div className="flex flex-col gap-[8px]">
                {checks.map(renderGroup)}
              </div>
            </div>
          )}
          {groups.length === 0 && (
            <p className="text-[13px] text-(--positive)">
              {t(
                'before_post_ready_message',
                'Your post is ready for every selected platform.',
              )}
            </p>
          )}
          {characterResults.length > 0 && (
            <div>
              <h3 className="text-[13px] font-[600] text-textColor mb-[8px]">
                {t('before_post_characters', 'Characters')}
              </h3>
              <div className="flex gap-[6px] flex-wrap">
                {characterResults.map((item) => (
                  <span
                    key={item.integrationId}
                    className="rounded-full border border-newTableBorder px-[9px] py-[4px] text-[12px] text-newTableText"
                  >
                    {resultPlatform(item)} {number(item.characterCount || 0)} /{' '}
                    {number(item.maximumCharacters)}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
};
