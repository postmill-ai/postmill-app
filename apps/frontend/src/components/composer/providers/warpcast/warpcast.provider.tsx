'use client';

import {
  PostComment,
  withProvider,
} from '@postmill-ai/frontend/components/composer/providers/high.order.provider';
import { FC, useCallback } from 'react';
import { useSettings } from '@postmill-ai/frontend/components/launches/helpers/use.values';
import { useFieldArray } from 'react-hook-form';
import { deleteDialog } from '@postmill-ai/react/helpers/delete.dialog';
import { Button } from '@postmill-ai/react/form/button';
import { Subreddit } from './subreddit';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { FirstCommentField } from '@postmill-ai/frontend/components/composer/providers/shared/first-comment.field';
const WrapcastProvider: FC = () => {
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
              aria-label={t('remove_channel', 'Remove channel')}
              onClick={deleteField(index)}
              className="absolute inset-s-[-10px] justify-center items-center flex top-[-10px] w-[20px] h-[20px] bg-red-600 rounded-full text-textColor"
            >
              x
            </button>
            <Subreddit {...register(`subreddit.${index}.value`)} />
          </div>
        ))}
      </div>
      <Button onClick={addField}>{t('add_channel', 'Add channel')}</Button>
      <FirstCommentField />
    </>
  );
};
export default withProvider({
  postComment: PostComment.POST,
  minimumCharacters: [],
  SettingsComponent: WrapcastProvider,
  CustomPreviewComponent: undefined,
  dto: undefined,
  maximumCharacters: 800,
});
