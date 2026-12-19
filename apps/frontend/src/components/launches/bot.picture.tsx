'use client';

import { TopTitle } from '@postmill-ai/frontend/components/launches/helpers/top.title.component';
import React, { FC, FormEventHandler, useCallback, useState } from 'react';
import { Integrations } from '@postmill-ai/frontend/components/launches/calendar.context';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { Input } from '@postmill-ai/react/form/input';
import { Button } from '@postmill-ai/react/form/button';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { MediaSelectorItem } from '@postmill-ai/frontend/components/media-tools/media-selector-modal';
import { useMediaPicker } from '@postmill-ai/frontend/components/media-tools/use-media-picker';

export const BotPicture: FC<{
  integration: Integrations;
  canChangeProfilePicture: boolean;
  canChangeNickName: boolean;
  mutate: () => void;
}> = (props) => {
  const { integration, canChangeProfilePicture, canChangeNickName, mutate } =
    props;
  const t = useT();
  const modal = useModals();
  const toast = useToaster();
  const [nick, setNickname] = useState(integration.name);
  const [picture, setPicture] = useState(integration.picture || '/no-picture.jpg');
  const [saving, setSaving] = useState(false);
  const fetch = useFetch();
  const submitForm: FormEventHandler<HTMLFormElement> = useCallback(
    async (e) => {
      e.preventDefault();
      if (saving) {
        return;
      }
      setSaving(true);
      let res: Response;
      try {
        res = await fetch(`/integrations/${integration.id}/nickname`, {
          method: 'POST',
          body: JSON.stringify({
            name: nick,
            picture,
          }),
        });
      } catch {
        toast.show(
          t('failed_to_update_channel', 'Failed to update channel'),
          'warning'
        );
        setSaving(false);
        return;
      }
      if (!res.ok) {
        // The shared fetch resolves on 4xx/5xx — report the failure, keep the
        // dialog and the user's edits, and don't refetch stale server data.
        toast.show(
          (await res.json().catch(() => null))?.message ||
            t('failed_to_update_channel', 'Failed to update channel'),
          'warning'
        );
        setSaving(false);
        return;
      }
      mutate();
      toast.show(t('updated', 'Updated'), 'success');
      modal.closeAll();
    },
    [saving, nick, picture, mutate, integration.id, fetch, modal, t, toast]
  );
  const picturePicker = useMediaPicker({
    title: t('profile_picture', 'Profile picture'),
    kinds: ['image'],
    requireFile: true,
    onSelect: (item: MediaSelectorItem) => setPicture(item.url),
  });
  return (
    <div className="rounded-[4px] border border-newTableBorder bg-newBgColorInner px-[16px] pb-[16px] relative w-full">
      <TopTitle title={t('change_bot_picture_title', 'Change Bot Picture')} />
      <button
        className="outline-hidden absolute inset-e-[20px] top-[20px] mantine-UnstyledButton-root mantine-ActionIcon-root hover:bg-tableBorder cursor-pointer mantine-Modal-close mantine-1dcetaa"
        type="button"
        aria-label={t('close', 'Close')}
        onClick={() => modal.closeAll()}
      >
        <svg
          viewBox="0 0 15 15"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          width="16"
          height="16"
          aria-hidden="true"
        >
          <path
            d="M11.7816 4.03157C12.0062 3.80702 12.0062 3.44295 11.7816 3.2184C11.5571 2.99385 11.193 2.99385 10.9685 3.2184L7.50005 6.68682L4.03164 3.2184C3.80708 2.99385 3.44301 2.99385 3.21846 3.2184C2.99391 3.44295 2.99391 3.80702 3.21846 4.03157L6.68688 7.49999L3.21846 10.9684C2.99391 11.193 2.99391 11.557 3.21846 11.7816C3.44301 12.0061 3.80708 12.0061 4.03164 11.7816L7.50005 8.31316L10.9685 11.7816C11.193 12.0061 11.5571 12.0061 11.7816 11.7816C12.0062 11.557 12.0062 11.193 11.7816 10.9684L8.31322 7.49999L11.7816 4.03157Z"
            fill="currentColor"
            fillRule="evenodd"
            clipRule="evenodd"
          ></path>
        </svg>
      </button>

      <div className="mt-[16px]">
        <form onSubmit={submitForm} className="gap-[50px] flex flex-col">
          {canChangeProfilePicture && (
            <div className="flex items-center gap-[20px]">
              {/* eslint-disable-next-line @next/next/no-img-element -- external bot avatar */}
              <img
                src={picture}
                alt={t('bot_avatar', 'Bot avatar')}
                className="w-[100px] h-[100px] rounded-full"
              />
              <Button type="button" onClick={picturePicker.open}>
                {t('upload', 'Upload')}
              </Button>
            </div>
          )}
          {canChangeNickName && (
            <Input
              value={nick}
              onChange={(e) => setNickname(e.target.value)}
              name="Nickname"
              label={t('label_nickname', 'Nickname')}
              placeholder=""
              disableForm={true}
            />
          )}

          <div className="mt-[50px]">
            <Button type="submit" loading={saving} disabled={saving}>
              {t('save', 'Save')}
            </Button>
          </div>
        </form>
      </div>
      {picturePicker.element}
    </div>
  );
};
