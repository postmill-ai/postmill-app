'use client';

import { FC, useCallback } from 'react';
import {
  PostComment,
  withProvider,
} from '@postmill-ai/frontend/components/composer/providers/high.order.provider';
import { useIntegration } from '@postmill-ai/frontend/components/launches/helpers/use.integration';
import { Subreddit } from '@postmill-ai/frontend/components/composer/providers/reddit/subreddit';
import { useSettings } from '@postmill-ai/frontend/components/launches/helpers/use.values';
import { useFieldArray, useWatch } from 'react-hook-form';
import { Button } from '@postmill-ai/react/form/button';
import {
  RedditSettingsDto,
  RedditSettingsValueDto,
} from '@postmill-ai/nestjs-libraries/dtos/posts/providers-settings/reddit.dto';
import clsx from 'clsx';
import { useMediaDirectory } from '@postmill-ai/react/helpers/use.media.directory';
import { deleteDialog } from '@postmill-ai/react/helpers/delete.dialog';
import SafeImage from '@postmill-ai/react/helpers/safe.image';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useFormatting } from '@postmill-ai/frontend/components/launches/helpers/use.formatting';
import { SocialTextContent } from '@postmill-ai/frontend/components/composer/social-text/social-text-content';
import { FirstCommentField } from '@postmill-ai/frontend/components/composer/providers/shared/first-comment.field';
const RenderRedditComponent: FC<{
  type: string;
  images?: Array<{
    id: string;
    path: string;
  }>;
}> = (props) => {
  const { value: topValue } = useIntegration();
  const showMedia = useMediaDirectory();
  const t = useT();

  const { type, images } = props;
  const [firstPost] = topValue;
  switch (type) {
    case 'self':
      return (
        <SocialTextContent
          className="whitespace-pre-wrap text-[14px]"
          content={firstPost?.content || ''}
        />
      );
    case 'link':
      return (
        <div className="h-[375px] bg-primary rounded-[16px] flex justify-center items-center">
          {t('link', 'Link')}
        </div>
      );
    case 'media':
      return (
        <div className="h-[375px] bg-primary rounded-[16px] flex justify-center items-center">
          {!!images?.length &&
            images.map((image) => (
              <a
                key={image.id}
                href={showMedia.set(image.path)}
                className="flex-1 h-full"
                target="_blank"
              >
                {/* eslint-disable-next-line @next/next/no-img-element -- external media file */}
                <img
                  alt=""
                  className="w-full h-full object-cover"
                  src={showMedia.set(image.path)}
                />
              </a>
            ))}
        </div>
      );
  }
  return <></>;
};
const RedditPreview: FC = (props) => {
  const t = useT();
  const { value: topValue, integration } = useIntegration();
  const settings = useWatch({
    name: 'subreddit',
  }) as Array<RedditSettingsValueDto>;
  const [, ...restOfPosts] = useFormatting(topValue, {
    removeMarkdown: true,
    saveBreaklines: true,
    specialFunc: (text: string) => {
      return text.slice(0, 280);
    },
  });
  if (!settings || !settings.length) {
    return <>{t('reddit_add_subreddit_hint', 'Please add at least one Subreddit from the settings')}</>;
  }
  return (
    <div className="flex flex-col gap-[40px] w-full">
      {settings
        .filter(({ value }) => value?.subreddit)
        .map(({ value }) => (
          <div
            key={value.subreddit}
            className={clsx(
              `bg-newBgColorInner w-full p-[10px] flex flex-col border-newTableBorder border`
            )}
          >
            <div className="flex flex-col">
              <div className="flex flex-row gap-[8px]">
                <div className="w-[40px] h-[40px] bg-white rounded-full" />
                <div className="flex flex-col">
                  <div className="text-[12px] font-[700]">
                    {value.subreddit}
                  </div>
                  <div className="text-[12px]">{integration?.name}</div>
                </div>
              </div>
              <div className="font-[600] text-[24px] mb-[16px]">
                {value.title}
              </div>
              <div
                className={clsx(
                  restOfPosts.length && 'mt-[40px] flex flex-col gap-[20px]'
                )}
              >
                {restOfPosts.map((p) => (
                  <div className="flex gap-[8px]" key={p.id}>
                    <div className="w-[32px] h-[32px] relative">
                      <SafeImage
                        width={48}
                        height={48}
                        src={integration?.picture!}
                        alt="x"
                        className="rounded-full w-full h-full relative z-2"
                      />
                      <SafeImage
                        width={24}
                        height={24}
                        src={`/icons/platforms/${integration?.identifier!}.png`}
                        alt="x"
                        className="rounded-full absolute inset-e-[-5px] bottom-[-5px] z-2"
                      />
                    </div>
                    <div className="flex-1 flex flex-col leading-[16px] w-full pe-[64px] pb-[8px] rounded-[8px]">
                      <div className="text-[14px] font-[600]">
                        {integration?.name}
                      </div>
                      <SocialTextContent
                        className="whitespace-pre-wrap"
                        content={p.text}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        ))}
    </div>
  );
};
const RedditSettings: FC = () => {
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
              aria-label={t('remove_subreddit', 'Remove Subreddit')}
              onClick={deleteField(index)}
              className="absolute inset-s-[-10px] justify-center items-center flex top-[-10px] w-[20px] h-[20px] bg-red-600 rounded-full text-textColor"
            >
              x
            </button>
            <Subreddit {...register(`subreddit.${index}.value`)} />
          </div>
        ))}
      </div>
      <Button onClick={addField}>{t('add_subreddit', 'Add Subreddit')}</Button>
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
  postComment: PostComment.POST,
  minimumCharacters: [],
  SettingsComponent: RedditSettings,
  CustomPreviewComponent: undefined,
  dto: RedditSettingsDto,
  maximumCharacters: 10000,
});
