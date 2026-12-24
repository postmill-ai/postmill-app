'use client';

import { FC, useCallback } from 'react';
import {
  PostComment,
  withProvider,
} from '@postmill-ai/frontend/components/composer/providers/high.order.provider';
import { useSettings } from '@postmill-ai/frontend/components/launches/helpers/use.values';
import { useFieldArray } from 'react-hook-form';
import { Button } from '@postmill-ai/react/form/button';
import { deleteDialog } from '@postmill-ai/react/helpers/delete.dialog';
import { Subreddit } from './subreddit';
import { LemmySettingsDto } from '@postmill-ai/nestjs-libraries/dtos/posts/providers-settings/lemmy.dto';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { FirstCommentField } from '@postmill-ai/frontend/components/composer/providers/shared/first-comment.field';
const LemmySettings: FC = () => {
  const { register, control, markUserEdit } = useSettings();
  const { fields, append, remove } = useFieldArray({
    control,
    // control props comes from useForm (optional: if you are using FormContext)
    name: 'subreddit', // unique name for your Field Array
  });
  const t = useT();

  const addField = useCallback(() => {
    append({});
  }, [fields, append]);
  const deleteField = useCallback(
    (index: number) => async () => {
      if (
        !(await deleteDialog(
          t(
            'are_you_sure_you_want_to_delete_this_subreddit',
            'Are you sure you want to delete this Subreddit?'
          )
        ))
      )
        return;
      markUserEdit?.('subreddit');
      remove(index);
    },
    [fields, remove, markUserEdit]
  );
  return (
    <>
      <div className="flex flex-col gap-[20px] mb-[20px]">
        {fields.map((field, index) => (
          <div key={field.id} className="flex flex-col relative">
            <button
              type="button"
              aria-label={t('remove_community', 'Remove Community')}
              onClick={deleteField(index)}
              className="absolute inset-s-[-10px] justify-center items-center flex top-[-10px] w-[20px] h-[20px] bg-red-600 rounded-full text-textColor"
            >
              x
            </button>
            <Subreddit {...register(`subreddit.${index}.value`)} />
          </div>
        ))}
      </div>
      <Button onClick={addField}>{t('add_community', 'Add Community')}</Button>
      {fields.length === 0 && (
        <div className="text-red-500 text-[12px] mt-[10px]">
          {t(
            'please_add_at_least_one_subreddit',
            'Please add at least one Subreddit'
          )}
        </div>
      )}
      <FirstCommentField />
    </>
  );
};
export default withProvider({
  postComment: PostComment.COMMENT,
  minimumCharacters: [],
  SettingsComponent: LemmySettings,
  CustomPreviewComponent: undefined,
  dto: LemmySettingsDto,
  maximumCharacters: 10000,
});
