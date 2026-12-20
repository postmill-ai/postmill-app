'use client';

import { FC, useMemo, useState } from 'react';
import Link from 'next/link';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { Button } from '@postmill-ai/react/form/button';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { useIntegrationList } from '@postmill-ai/frontend/components/launches/helpers/use.integration.list';
import { Integrations } from '@postmill-ai/frontend/components/launches/calendar.context';
import {
  useAlertRules,
  AlertRule,
  AlertRuleInput,
  AlertRuleError,
} from '../hooks/useAlertRules';
import { ALERT_METRICS, CANONICAL_METRICS, isAlertMetric } from '../utils';
import { TabSkeleton, ErrorState } from '../kit/states';
import { formatChannelCompactLabel } from '@postmill-ai/frontend/components/shared/channel-identity';

const SELECT_CLS =
  'px-[10px] py-[7px] bg-newBgColor border border-newTableBorder rounded-[8px] text-[13px] outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60';

type AlertCondition = 'gte' | 'lte' | 'change_up' | 'change_down';

const CONDITIONS: { value: AlertCondition; labelKey: string; fallback: string }[] = [
  { value: 'gte', labelKey: 'alert_cmp_gte', fallback: 'is at or above' },
  { value: 'lte', labelKey: 'alert_cmp_lte', fallback: 'is at or below' },
  { value: 'change_up', labelKey: 'alert_cmp_up', fallback: 'goes up by' },
  { value: 'change_down', labelKey: 'alert_cmp_down', fallback: 'goes down by' },
];

const RULE_SENTENCES: Record<AlertCondition, { key: string; fallback: string }> = {
  gte: {
    key: 'alert_rule_sentence_gte',
    fallback: 'Tell me when {{metric}} on {{channel}} is at or above {{threshold}}',
  },
  lte: {
    key: 'alert_rule_sentence_lte',
    fallback: 'Tell me when {{metric}} on {{channel}} is at or below {{threshold}}',
  },
  change_up: {
    key: 'alert_rule_sentence_change_up',
    fallback: 'Tell me when {{metric}} on {{channel}} goes up by {{threshold}}%',
  },
  change_down: {
    key: 'alert_rule_sentence_change_down',
    fallback: 'Tell me when {{metric}} on {{channel}} goes down by {{threshold}}%',
  },
};

const conditionFor = (
  rule: Pick<AlertRuleInput, 'comparator' | 'direction'>
): AlertCondition => {
  if (rule.comparator === 'change_pct') {
    return rule.direction === 'down' ? 'change_down' : 'change_up';
  }
  return rule.comparator;
};

function emptyRule(): AlertRuleInput {
  return {
    integrationId: null,
    metric: 'followers',
    comparator: 'gte',
    threshold: 1000,
    direction: 'up',
    enabled: true,
  };
}

export const AlertRulesModal: FC = () => {
  const t = useT();
  const toaster = useToaster();
  const { data: rules, isLoading, error, mutate, create, update, remove } = useAlertRules();
  const { data: integrationsData } = useIntegrationList();
  const integrations = useMemo(
    () => (integrationsData || []) as Integrations[],
    [integrationsData]
  );

  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<AlertRuleInput>(emptyRule());
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const channelLabel = (channel?: {
    name?: string;
    identifier?: string;
    providerName?: string | null;
  }) => {
    if (!channel) return t('unavailable_platform', 'Unavailable platform');
    return channel.providerName
      ? formatChannelCompactLabel({
          providerName: channel.providerName,
          accountName: channel.name,
        })
      : channel.name || channel.identifier || t('unavailable_platform', 'Unavailable platform');
  };

  const channelName = (id: string | null) => {
    if (!id) return t('alert_any_channel', 'Any channel');
    return channelLabel(integrations.find((i) => i.id === id));
  };
  const metricLabel = (metric: string) => {
    const found = CANONICAL_METRICS.find((m) => m.key === metric);
    return found ? t(found.labelKey, found.label) : metric;
  };
  const modal = useModals();

  // Server-side validation detail (e.g. a rejected post-only metric) is more
  // actionable than the generic "Failed to save" copy.
  const errorMessage = (err: unknown) => {
    const fe = err as AlertRuleError | undefined;
    if (fe?.detail) return fe.detail;
    if (fe?.messageKey) return t(fe.messageKey, fe.message);
    return t('alert_rule_save_failed', 'Failed to save alert rule');
  };

  // A rule persisted before the channel-only contract can carry a post-only
  // metric. It must be corrected (or disabled) before it can be saved again.
  const legacyMetric =
    editingId && form.metric && !isAlertMetric(form.metric) ? form.metric : null;

  const ruleSentence = (rule: AlertRule) => {
    const sentence = RULE_SENTENCES[conditionFor(rule)];
    return t(sentence.key, sentence.fallback, {
      metric: metricLabel(rule.metric),
      channel: channelName(rule.integrationId),
      threshold: rule.threshold.toLocaleString(),
      // Channel names are user text; i18next would HTML-escape ' and &.
      interpolation: { escapeValue: false },
    });
  };
  const setCondition = (condition: AlertCondition) => {
    setForm((current) => {
      if (condition === 'change_up' || condition === 'change_down') {
        return {
          ...current,
          comparator: 'change_pct',
          direction: condition === 'change_up' ? 'up' : 'down',
        };
      }
      return { ...current, comparator: condition };
    });
  };

  const startEdit = (rule: AlertRule) => {
    setEditingId(rule.id);
    setFormError(null);
    setForm({
      integrationId: rule.integrationId,
      metric: rule.metric,
      comparator: rule.comparator,
      threshold: rule.threshold,
      direction: rule.direction,
      enabled: rule.enabled,
    });
  };

  const resetForm = () => {
    setEditingId(null);
    setForm(emptyRule());
    setFormError(null);
  };

  const submit = async () => {
    if (!isAlertMetric(form.metric)) {
      const message = t(
        'alert_rule_metric_unsupported',
        'Choose a channel-level metric. Post-only metrics are never evaluated by alert rules.'
      );
      setFormError(message);
      toaster.show(message, 'warning');
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      if (editingId) {
        await update(editingId, form);
        toaster.show(t('alert_rule_saved', 'Alert rule saved'), 'success');
      } else {
        await create(form);
        toaster.show(t('alert_rule_created', 'Alert rule created'), 'success');
      }
      resetForm();
    } catch (err) {
      const message = errorMessage(err);
      setFormError(message);
      toaster.show(message, 'warning');
    } finally {
      setSaving(false);
    }
  };

  const disableRule = async (id: string) => {
    setSaving(true);
    setFormError(null);
    try {
      await update(id, { enabled: false });
      toaster.show(t('alert_rule_disabled', 'Alert rule disabled'), 'success');
      resetForm();
    } catch (err) {
      const message = errorMessage(err);
      setFormError(message);
      toaster.show(message, 'warning');
    } finally {
      setSaving(false);
    }
  };

  const del = async (id: string) => {
    try {
      await remove(id);
      if (editingId === id) resetForm();
      toaster.show(t('alert_rule_deleted', 'Alert rule deleted'), 'success');
    } catch {
      toaster.show(t('alert_rule_delete_failed', 'Failed to delete alert rule'), 'warning');
    }
  };

  const toggle = async (rule: AlertRule) => {
    // Re-enabling a legacy post-only rule would restore a rule that can never
    // fire; send the user to the form to replace the metric instead.
    if (!rule.enabled && !isAlertMetric(rule.metric)) {
      const message = t(
        'alert_rule_metric_unsupported',
        'Choose a channel-level metric. Post-only metrics are never evaluated by alert rules.'
      );
      startEdit(rule);
      setFormError(message);
      toaster.show(message, 'warning');
      return;
    }
    try {
      await update(rule.id, { enabled: !rule.enabled });
    } catch (err) {
      toaster.show(errorMessage(err), 'warning');
    }
  };

  return (
    <div className="w-full sm:w-[560px] max-w-full flex flex-col gap-[16px]">
      {/* Existing rules */}
      {isLoading ? (
        <TabSkeleton variant="list" />
      ) : error ? (
        <ErrorState
          title={t('alert_rules_load_failed', 'Failed to load alert rules')}
          onRetry={() => mutate()}
        />
      ) : (rules || []).length === 0 ? (
        <p className="text-[13px] text-newTableText">
          {t('alert_rules_empty', 'No alert rules yet. Create one below.')}
        </p>
      ) : (
        <div className="flex flex-col gap-[8px]">
          {(rules || []).map((rule) => (
            <div
              key={rule.id}
              className="flex items-center justify-between gap-[8px] flex-wrap p-[12px] bg-newBgColorInner border border-newTableBorder rounded-[10px]"
            >
              <div className="min-w-0 flex-1 text-[13px]">
                <div className="font-medium text-textColor">{ruleSentence(rule)}</div>
                {!isAlertMetric(rule.metric) && (
                  <div className="mt-[2px] text-[11px] font-medium text-dangerText">
                    {t(
                      'alert_rule_metric_unsupported_badge',
                      'Post-only metric — this rule never fires'
                    )}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-[6px]">
                <button
                  type="button"
                  onClick={() => toggle(rule)}
                  className={`px-[8px] py-[4px] text-[12px] rounded-[6px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60 ${
                    rule.enabled
                      ? 'bg-(--positive,#32d583) text-white'
                      : 'bg-newTableHeader text-newTableText'
                  }`}
                >
                  {rule.enabled ? t('enabled', 'Enabled') : t('disabled', 'Disabled')}
                </button>
                <button
                  type="button"
                  onClick={() => startEdit(rule)}
                  className="px-[8px] py-[4px] text-[12px] rounded-[6px] bg-newTableHeader text-newTableText hover:text-textColor focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60"
                >
                  {t('edit', 'Edit')}
                </button>
                <button
                  type="button"
                  onClick={() => del(rule.id)}
                  aria-label={t('alert_rule_delete', 'Delete rule')}
                  className="px-[8px] py-[4px] text-[12px] rounded-[6px] text-amber-600 hover:bg-newTableHeader focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60"
                >
                  {t('delete', 'Delete')}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Create / edit form */}
      <div className="border-t border-newTableBorder pt-[16px] flex flex-col gap-[12px]">
        <h4 className="text-[13px] font-semibold text-textColor">
          {editingId
            ? t('alert_rule_edit_title', 'Edit rule')
            : t('alert_rule_new_title', 'New rule')}
        </h4>
        <div className="flex flex-wrap items-center gap-[8px] text-[13px] text-textColor">
          <span>{t('alert_rule_prefix', 'Tell me when')}</span>
          <select
            aria-label={t('metric', 'Metric')}
            value={form.metric}
            onChange={(e) => {
              setFormError(null);
              setForm((f) => ({ ...f, metric: e.target.value }));
            }}
            className={`${SELECT_CLS} max-w-full`}
          >
            {legacyMetric && (
              <option value={legacyMetric} disabled>
                {metricLabel(legacyMetric)} —{' '}
                {t('alert_rule_metric_unsupported_suffix', 'not evaluated by alert rules')}
              </option>
            )}
            {ALERT_METRICS.map((m) => (
              <option key={m.key} value={m.key}>
                {t(m.labelKey, m.label)}
              </option>
            ))}
          </select>
          <span>{t('alert_rule_on', 'on')}</span>
          <select
            aria-label={t('alert_channel', 'Channel')}
            value={form.integrationId ?? ''}
            onChange={(e) =>
              setForm((f) => ({ ...f, integrationId: e.target.value || null }))
            }
            className={`${SELECT_CLS} max-w-full`}
          >
            <option value="">{t('alert_any_channel', 'Any channel')}</option>
            {integrations.map((i) => (
              <option key={i.id} value={i.id}>
                {channelLabel(i)}
              </option>
            ))}
          </select>
          <select
            aria-label={t('alert_rule_behavior', 'Rule behavior')}
            value={conditionFor(form)}
            onChange={(e) => setCondition(e.target.value as AlertCondition)}
            className={SELECT_CLS}
          >
            {CONDITIONS.map((condition) => (
              <option key={condition.value} value={condition.value}>
                {t(condition.labelKey, condition.fallback)}
              </option>
            ))}
          </select>
          <span className="flex items-center gap-[6px]">
            <input
              aria-label={t('alert_threshold', 'Threshold')}
              type="number"
              min={0}
              max={1_000_000_000}
              step="any"
              value={form.threshold}
              onChange={(e) =>
                setForm((f) => ({ ...f, threshold: Number(e.target.value) }))
              }
              className={`${SELECT_CLS} w-[110px]`}
            />
            {form.comparator === 'change_pct' && <span aria-hidden="true">%</span>}
          </span>
        </div>
        <label className="flex items-center gap-[8px] w-fit">
          <input
            type="checkbox"
            checked={form.enabled}
            onChange={(e) => setForm((f) => ({ ...f, enabled: e.target.checked }))}
            className="w-[16px] h-[16px] accent-btnPrimary"
          />
          <span className="text-[13px] text-newTableText">
            {t('alert_enabled', 'Enabled')}
          </span>
        </label>
        {editingId && legacyMetric && (
          <div
            role="status"
            className="flex flex-col gap-[8px] rounded-[8px] border border-amber-600/40 bg-amber-600/10 p-[10px] text-[12px] text-textColor"
          >
            <p>
              {t(
                'alert_rule_legacy_metric_notice',
                'This rule uses {{metric}}, which is only recorded for individual posts. Choose a supported metric to save it, or disable the rule.',
                { metric: metricLabel(legacyMetric) }
              )}
            </p>
            <button
              type="button"
              onClick={() => disableRule(editingId)}
              disabled={saving}
              className="self-start px-[10px] py-[5px] text-[12px] font-medium rounded-[6px] bg-newTableHeader text-newTableText hover:text-textColor disabled:opacity-50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60"
            >
              {t('alert_rule_disable', 'Disable rule')}
            </button>
          </div>
        )}
        {formError && (
          <p role="alert" className="text-[12px] text-dangerText">
            {formError}
          </p>
        )}
        <p className="text-[12px] leading-[1.6] text-newTableText">
          {t(
            'alert_rule_delivery',
            "Checked once a day. You'll get an in-app notification and an email digest (Analytics category)."
          )}{' '}
          {t('alert_rule_change_settings', 'Change this in')}{' '}
          <Link
            href="/user/me/notifications"
            onClick={modal.closeCurrent}
            className="text-btnPrimaryAccent hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60 rounded-[2px]"
          >
            {t('notification_settings', 'notification settings')}
          </Link>
          .
        </p>
        <div className="flex items-center gap-[8px]">
          <Button onClick={submit} disabled={saving || !!legacyMetric} loading={saving}>
            {editingId ? t('save', 'Save') : t('add', 'Add')}
          </Button>
          {editingId && (
            <Button secondary onClick={resetForm}>
              {t('cancel', 'Cancel')}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
};
