'use client';

import { FC, useMemo } from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import localizedFormat from 'dayjs/plugin/localizedFormat';
import i18next from 'i18next';
import { dayjsForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';

dayjs.extend(relativeTime);
dayjs.extend(localizedFormat);

interface AuditLog {
  id: string;
  action: string;
  entityName?: string | null;
  details?: string | null;
  createdAt: string;
  user?: { name?: string | null; email?: string | null } | null;
  userId?: string | null;
}

interface ChangelogPanelProps {
  logs: AuditLog[];
}

const parseDetails = (details?: string | null): Record<string, any> => {
  if (!details) return {};
  try {
    return JSON.parse(details);
  } catch {
    return {};
  }
};

export const ChangelogPanel: FC<ChangelogPanelProps> = ({ logs }) => {
  const t = useT();
  const language = i18next.resolvedLanguage;

  const items = useMemo(() => {
    return (logs || []).map((log) => {
      const details = parseDetails(log.details);
      const userName = log.user?.name || t('team_member_fallback', 'Team member');
      let text = '';

      switch (log.action) {
        case 'campaign.item.add':
          text = t(
            'changelog_item_add',
            '{{user}} added this campaign to {{itemName}}',
            {
              user: userName,
              itemName: details.itemName || t('unknown_item', 'an item'),
              interpolation: { escapeValue: false },
            }
          );
          break;
        case 'campaign.item.remove':
          text = t(
            'changelog_item_remove',
            '{{user}} removed this campaign from {{itemName}}',
            {
              user: userName,
              itemName: details.itemName || t('unknown_item', 'an item'),
              interpolation: { escapeValue: false },
            }
          );
          break;
        case 'campaign.copy':
          text = t(
            'changelog_copy',
            '{{user}} copied this campaign from {{sourceName}}',
            {
              user: userName,
              sourceName: details.sourceName || t('unknown_campaign', 'another campaign'),
              interpolation: { escapeValue: false },
            }
          );
          break;
        case 'campaign.promote':
          text = t(
            'changelog_promote',
            '{{user}} promoted {{count}} drafts',
            {
              user: userName,
              count: Number(details.count || 0),
              interpolation: { escapeValue: false },
            }
          );
          break;
        case 'campaign.draft.approve':
          text = t(
            'changelog_draft_approve',
            '{{user}} approved a draft',
            {
              user: userName,
              interpolation: { escapeValue: false },
            }
          );
          break;
        case 'campaign.draft.reject':
          text = t(
            'changelog_draft_reject',
            '{{user}} rejected a draft',
            {
              user: userName,
              interpolation: { escapeValue: false },
            }
          );
          break;
        case 'campaign.draft.client_approve': {
          const clientName = details.clientName || t('client', 'Client');
          text = t(
            'changelog_draft_client_approve',
            'Client ({{name}}) approved a draft via share link',
            { name: clientName, interpolation: { escapeValue: false } }
          );
          break;
        }
        case 'campaign.draft.client_request_changes': {
          const clientName = details.clientName || t('client', 'Client');
          text = t(
            'changelog_draft_client_request_changes',
            'Client ({{name}}) requested changes via share link',
            { name: clientName, interpolation: { escapeValue: false } }
          );
          break;
        }
        default:
          text = t(
            'changelog_fallback',
            '{{user}} performed {{action}}',
            {
              user: userName,
              action: log.action,
              interpolation: { escapeValue: false },
            }
          );
      }

      return {
        id: log.id,
        text,
        date: dayjsForLanguage(log.createdAt, language).fromNow(),
        // Pin the tooltip to the selected UI language instead of Dayjs's global
        // locale, which only follows the UI after the calendar has been visited.
        fullDate: dayjsForLanguage(log.createdAt, language).format('lll'),
      };
    });
  }, [logs, t, language]);

  return (
    <div className="p-[16px] border border-newTableBorder rounded-[12px] bg-newBgColor">
      <h3 className="text-[16px] font-semibold text-textColor mb-[12px]">{t('changelog', 'Changelog')}</h3>
      {items.length === 0 ? (
        <p className="text-[13px] text-newTableText">{t('changelog_empty', 'No recent activity.')}</p>
      ) : (
        <ul className="flex flex-col gap-[10px]">
          {items.map((item) => (
            <li key={item.id} className="flex items-start gap-[8px] text-[13px]">
              <span className="mt-[6px] w-[6px] h-[6px] rounded-full bg-btnPrimary shrink-0" />
              <div className="flex flex-col gap-[2px]">
                <span className="text-textColor">{item.text}</span>
                <span className="text-[11px] text-newTableText" title={item.fullDate}>
                  {item.date}
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};
