'use client';

import { FC, useCallback, useMemo } from 'react';
import type { ChangeEvent } from 'react';
import { FormProvider, useFieldArray, useForm, useWatch } from 'react-hook-form';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useSWRConfig } from 'swr';
import { Button } from '@postmill-ai/react/form/button';
import { Input } from '@postmill-ai/react/form/input';
import { Textarea } from '@postmill-ai/react/form/textarea';
import { Select } from '@postmill-ai/react/form/select';
import { Checkbox } from '@postmill-ai/react/form/checkbox';
import type { Campaign } from '@postmill-ai/frontend/components/campaigns/campaign-types';
import { TagsInput } from '@postmill-ai/frontend/components/campaigns/index/tags-input';
import { ColorPicker } from '@postmill-ai/frontend/components/ui/color-picker';
import { DatePicker } from '@postmill-ai/frontend/components/launches/helpers/date.picker';
import { formatDisplayDate } from '@postmill-ai/frontend/components/launches/helpers/date.display';
import { useBrands } from '@postmill-ai/frontend/components/settings/brand/use-brands';
import {
  CAMPAIGN_GOAL_METRICS,
  campaignGoalDescription,
  campaignGoalLabel,
  campaignGoalWindowLabel,
} from '@postmill-ai/frontend/components/campaigns/goal-metrics';

dayjs.extend(utc);

interface CampaignGoalFormValue {
  metric: string;
  target: number | string;
}

interface CampaignFormValues {
  name: string;
  color: string;
  description: string;
  startDate: dayjs.Dayjs | null;
  endDate: dayjs.Dayjs | null;
  utmEnabled: boolean;
  brandId: string;
  client: string;
  project: string;
  tags: string[];
  goals: CampaignGoalFormValue[];
}

export interface CreateEditCampaignModalProps {
  editing?: Campaign | null;
  onDone: () => void;
}

export const CreateEditCampaignModal: FC<CreateEditCampaignModalProps> = ({ editing, onDone }) => {
  const fetch = useFetch();
  const { mutate } = useSWRConfig();
  const toast = useToaster();
  const t = useT();
  const { data: brands, isLoading: brandsLoading } = useBrands();
  const form = useForm<CampaignFormValues>({
    defaultValues: {
      name: editing?.name || '',
      color: editing?.color || '',
      description: editing?.description || '',
      startDate: editing?.startDate ? dayjs.utc(editing.startDate).startOf('day') : null,
      endDate: editing?.endDate ? dayjs.utc(editing.endDate).startOf('day') : null,
      utmEnabled: editing?.utmEnabled ?? false,
      brandId: editing?.brandId || '',
      client: editing?.client || '',
      project: editing?.project || '',
      tags: editing?.tags || [],
      goals: (editing?.goals || []).map((goal) => ({
        metric: goal.metric,
        target: String(goal.target),
      })),
    },
  });
  const { fields, append, remove } = useFieldArray({
    control: form.control,
    name: 'goals',
  });
  const values = useWatch({ control: form.control }) as CampaignFormValues;
  const brandOptions = useMemo<{ id: string; name: string | null }[]>(() => {
    const options: { id: string; name: string | null }[] = [...(brands || [])];
    if (editing?.brand && !options.some((brand) => brand.id === editing.brand?.id)) {
      options.unshift(editing.brand);
    }
    return options;
  }, [brands, editing]);
  const goalWindow = campaignGoalWindowLabel(
    {
      startDate: values.startDate?.toISOString() || null,
      endDate: values.endDate?.toISOString() || null,
    },
    t,
  );

  const changeBrand = useCallback((event: ChangeEvent<HTMLSelectElement>) => {
    const brandId = event.target.value;
    form.setValue('brandId', brandId, { shouldDirty: true });
    const brand = brandOptions.find((option) => option.id === brandId);
    if (brand) form.setValue('client', brand.name || '', { shouldDirty: true });
  }, [form, brandOptions]);

  const save = useCallback(async (values: CampaignFormValues) => {
    if (!values.name.trim()) return;
    const goals = values.goals
      .filter((goal) => goal.target !== '' && Number.isFinite(Number(goal.target)) && Number(goal.target) >= 0)
      .map((goal) => ({ metric: goal.metric, target: Number(goal.target) }));
    const payload = {
      name: values.name.trim(),
      color: values.color || (editing ? null : undefined),
      description: values.description.trim() || (editing ? null : undefined),
      startDate: values.startDate?.format('YYYY-MM-DD') || (editing ? null : undefined),
      endDate: values.endDate?.format('YYYY-MM-DD') || (editing ? null : undefined),
      utmEnabled: values.utmEnabled,
      brandId: values.brandId || (editing ? null : undefined),
      client: values.client.trim(),
      project: values.project.trim(),
      tags: values.tags,
      goals: values.goals.length ? goals : editing ? null : undefined,
    };

    let res: Response;
    try {
      res = await fetch(editing ? `/campaigns/${editing.id}` : '/campaigns', {
        method: editing ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch {
      // A rejected request (offline, DNS, connection reset) gets the same
      // feedback as a non-OK response; the form stays open for a retry.
      toast.show(t('campaign_save_failed', 'Failed to save campaign'), 'warning');
      return;
    }
    if (!res.ok) {
      toast.show(t('campaign_save_failed', 'Failed to save campaign'), 'warning');
      return;
    }

    await mutate('/campaigns').catch(() => undefined);
    if (editing) await mutate(`campaign-dashboard-${editing.id}`).catch(() => undefined);
    toast.show(
      editing ? t('campaign_updated', 'Campaign updated') : t('campaign_created', 'Campaign created'),
      'success'
    );
    onDone();
  }, [editing, fetch, mutate, toast, t, onDone]);

  return (
    <FormProvider {...form}>
      <form className="flex h-full min-h-0 flex-1 flex-col overflow-hidden" onSubmit={form.handleSubmit(save)}>
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-[24px] overflow-y-auto pe-[4px] md:grid-cols-2">
          <div className="flex flex-col gap-[16px]">
            <Input
              required
              removeError
              name="name"
              label={t('name', 'Name')}
              placeholder={t('campaign_name_placeholder', 'Campaign name')}
            />
            <Select
              name="brandId"
              label={t('brand', 'Brand')}
              value={values.brandId}
              onChange={changeBrand}
              hideErrors
            >
              <option value="">{brandsLoading ? t('loading', 'Loading') : t('no_brand', 'No brand')}</option>
              {brandOptions.map((brand) => (
                <option key={brand.id} value={brand.id}>{brand.name}</option>
              ))}
            </Select>
            <div className="grid grid-cols-1 gap-[12px] sm:grid-cols-2">
              <Input
                removeError
                name="client"
                label={t('client_optional', 'Client (optional)')}
                placeholder={t('campaign_client_placeholder', 'Filled from the brand')}
              />
              <Input
                removeError
                name="project"
                label={t('project_optional', 'Project (optional)')}
                placeholder={t('campaign_project_placeholder', 'Which project?')}
              />
            </div>
            <Textarea
              name="description"
              label={t('description', 'Description')}
              placeholder={t('campaign_desc_placeholder', 'Optional description')}
              className="min-h-[80px] resize-none bg-newBgColor"
            />
            <div className="grid grid-cols-1 gap-[12px] sm:grid-cols-2">
              {(['startDate', 'endDate'] as const).map((field) => (
                <div key={field} className="flex flex-col gap-[6px]">
                  <div className="text-[14px]">
                    {field === 'startDate' ? t('starts', 'Starts') : t('ends', 'Ends')}
                  </div>
                  <DatePicker
                    date={values[field]}
                    onChange={(date) => form.setValue(field, date, { shouldDirty: true })}
                    onClear={() => form.setValue(field, null, { shouldDirty: true })}
                    showTime={false}
                    allowPast
                    showTimezone={false}
                    className="ml-0! w-full bg-newBgColor font-normal"
                  />
                </div>
              ))}
            </div>
            <div className="flex flex-col gap-[6px]">
              <div className="text-[14px]">{t('tags', 'Tags')}</div>
              <TagsInput
                value={values.tags}
                onChange={(tags) => form.setValue('tags', tags, { shouldDirty: true })}
                placeholder={t('campaign_tags_placeholder', 'tag1, tag2, tag3')}
              />
            </div>
            <ColorPicker
              label={t('color_on_calendar', 'Color on the calendar')}
              value={values.color || null}
              onChange={(color) => form.setValue('color', color || '', { shouldDirty: true })}
            />
            <div className="flex items-start gap-[12px] rounded-[8px] border border-newTableBorder bg-newBgColor p-[12px]">
              <Checkbox name="utmEnabled" label={t('track_campaign_clicks', 'Track link clicks from this campaign')} />
              <div className="flex flex-col gap-[2px]">
                <div className="text-[11px] text-newTableText">
                  {t('track_campaign_clicks_hint', 'Adds a small tag to links in this campaign’s posts, so clicks show up in your results.')}
                </div>
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-[16px] md:border-s md:border-newTableBorder md:ps-[24px]">
            <div className="flex flex-col gap-[4px]">
              <div className="text-[18px] font-[600] text-textColor">{t('goals', 'Goals')}</div>
              <div className="text-[13px] text-newTableText">
                {values.endDate
                  ? t('campaign_goals_deadline', 'What should this campaign reach by {{date}}? Optional.', { date: formatDisplayDate(values.endDate) })
                  : t('campaign_goals_optional', 'What should this campaign reach? Optional.')}
              </div>
              <div className="text-[11px] text-newTableText">{goalWindow}</div>
            </div>
            {fields.length === 0 && (
              <p className="text-[12px] text-newTableText">{t('no_goals', 'No goals set yet.')}</p>
            )}
            <div className="flex flex-col">
              {fields.map((field, index) => {
                const metric = values.goals[index]?.metric || field.metric;
                return (
                  <div key={field.id} className="flex flex-col gap-[8px] border-b border-newTableBorder py-[12px] first:pt-0 last:border-b-0">
                    <div className="grid grid-cols-[minmax(0,1fr)_100px] items-end gap-[8px]">
                      <Select
                        name={`goals.${index}.metric`}
                        label={t('goal_type', 'Goal type')}
                        hideErrors
                      >
                        {CAMPAIGN_GOAL_METRICS.map((option) => (
                          <option key={option} value={option}>{campaignGoalLabel(option, t)}</option>
                        ))}
                      </Select>
                      <Input
                        removeError
                        name={`goals.${index}.target`}
                        label={t('target', 'Target')}
                        type="number"
                        min={0}
                        step="any"
                        aria-label={t('target', 'Target')}
                      />
                    </div>
                    <div className="flex items-start justify-between gap-[12px]">
                      <p className="flex-1 text-[11px] leading-[16px] text-newTableText">
                        {campaignGoalDescription(metric, t)} {goalWindow}
                      </p>
                      <Button type="button" secondary onClick={() => remove(index)}>
                        {t('remove', 'Remove')}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
            <div>
              <Button type="button" secondary onClick={() => append({ metric: CAMPAIGN_GOAL_METRICS[0], target: '' })}>
                {t('add_goal', '+ Add goal')}
              </Button>
            </div>
          </div>
        </div>

        <div className="sticky bottom-0 z-10 mt-[16px] flex shrink-0 flex-wrap items-center justify-end gap-[12px] border-t border-newTableBorder bg-newBgColorInner pt-[16px] pb-[env(safe-area-inset-bottom)]">
          <div className="me-auto min-w-[200px] flex-1 text-[12px] text-newTableText">
            {t('campaign_edit_later_hint', 'Everything except the name can be changed later.')}
          </div>
          <Button type="button" secondary onClick={onDone}>{t('cancel', 'Cancel')}</Button>
          <Button type="submit" loading={form.formState.isSubmitting} disabled={!values.name.trim()}>
            {editing ? t('save_changes', 'Save changes') : t('create_campaign', 'Create campaign')}
          </Button>
        </div>
      </form>
    </FormProvider>
  );
};
