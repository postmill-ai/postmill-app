'use client';

import React, { FC, useState } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { Button } from '@postmill-ai/react/form/button';
import { Select } from '@postmill-ai/react/form/select';
import { useCampaigns } from '@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks';
import { TagsComponent } from '@postmill-ai/frontend/components/launches/tags.component';

interface MetadataTag {
  value: string;
  label: string;
}

export const PostMetadataEditor: FC<{
  postId: string;
  campaignId?: string | null;
  initialTags: MetadataTag[];
  onSaved: () => void;
}> = ({ postId, campaignId, initialTags, onSaved }) => {
  const fetch = useFetch();
  const toaster = useToaster();
  const t = useT();
  const { data: campaigns } = useCampaigns();
  const [selectedCampaign, setSelectedCampaign] = useState(campaignId || '');
  const [tags, setTags] = useState<MetadataTag[]>(initialTags);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const res = await fetch(`/posts/${postId}/metadata`, {
        method: 'PUT',
        body: JSON.stringify({
          campaignId: selectedCampaign || null,
          tags: tags.map(({ value, label }) => ({ value, label })),
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.message || t('metadata_save_failed', 'Failed to save post details'));
      }
      toaster.show(t('post_details_saved', 'Post details saved'), 'success');
      onSaved();
    } catch (error) {
      toaster.show(
        error instanceof Error && error.message
          ? error.message
          : t('metadata_save_failed', 'Failed to save post details'),
        'warning'
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-[12px] rounded-[8px] border border-newTableBorder bg-newTableHeader p-[14px]">
      <div className="text-[14px] font-[500]">
        {t('still_editable_in_postmill', 'Still editable in Postmill')}
      </div>
      <Select
        label={t('campaign', 'Campaign')}
        name="campaign"
        disableForm
        value={selectedCampaign}
        onChange={(event) => setSelectedCampaign(event.target.value)}
      >
        <option value="">{t('no_campaign', 'No campaign')}</option>
        {(campaigns || []).map((campaign) => (
          <option key={campaign.id} value={campaign.id}>
            {campaign.name}
          </option>
        ))}
      </Select>
      <div>
        <div className="mb-[6px] text-[14px]">{t('tags', 'Tags')}</div>
        <TagsComponent
          name="metadata-tags"
          label={t('tags', 'Tags')}
          initial={initialTags}
          onChange={(event) => setTags(event.target.value)}
        />
      </div>
      <Button loading={saving} onClick={save} className="self-start">
        {t('save_details', 'Save details')}
      </Button>
    </div>
  );
};
