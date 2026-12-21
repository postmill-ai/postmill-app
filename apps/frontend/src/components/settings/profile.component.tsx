'use client';

import React, { FC, useCallback } from 'react';
import { Input } from '@postmill-ai/react/form/input';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { Button } from '@postmill-ai/react/form/button';
import { useMediaPicker } from '@postmill-ai/frontend/components/media-tools/use-media-picker';
import { UserAvatar } from '@postmill-ai/frontend/components/ui/user-avatar';

export const ProfileComponent: FC<{
  form?: any;
  isLoading?: boolean;
}> = ({ form, isLoading }) => {
  const t = useT();

  const onSelectPicture = useCallback(
    (item: { fileId?: string; url: string }) => {
      if (!item.fileId) return;
      form?.setValue(
        'picture',
        { id: item.fileId, path: item.url },
        { shouldDirty: true }
      );
    },
    [form]
  );

  const picturePicker = useMediaPicker({
    title: t('profile_picture', 'Profile picture'),
    kinds: ['image'],
    requireFile: true,
    importName: 'profile-picture',
    onSelect: onSelectPicture,
  });

  if (!form) return null;

  const picture = form.watch('picture') as { path?: string } | undefined;
  const name = form.watch('fullname') as string | undefined;

  return (
    <div className="bg-newBgColorInner border-newTableBorder border rounded-[12px] p-[24px] mt-[16px] mb-[16px] flex flex-col gap-[24px]">
      <h4 className="text-[16px] font-[600]">{t('profile', 'Profile')}</h4>
      <Input
        label={t('name', 'Name')}
        aria-label={t('name', 'Name')}
        {...form.register('fullname')}
      />
      <div className="flex flex-col gap-[8px]">
        <label className="text-[14px] font-[500]">{t('bio', 'Bio')}</label>
        <textarea
          {...form.register('bio')}
          aria-label={t('bio', 'Bio')}
          rows={3}
          className="bg-newBgColor border border-newTableBorder rounded-[6px] px-[12px] py-[8px] text-[13px] text-textColor outline-hidden resize-none"
        />
      </div>
      <div className="flex flex-col gap-[8px]">
        <span className="text-[14px] font-[500]">{t('profile_picture', 'Profile picture')}</span>
        <div className="flex items-center gap-[12px]">
          <UserAvatar src={picture?.path} name={name} size={56} />
          <Button type="button" secondary onClick={picturePicker.open} className="w-fit">
            {t('choose_image', 'Choose image')}
          </Button>
        </div>
      </div>
      {!isLoading && (
        <Button type="submit" className="w-fit">
          {t('save', 'Save')}
        </Button>
      )}
      {picturePicker.element}
    </div>
  );
};
