'use client';

import { useCallback } from 'react';
import {
  PostComment,
  withProvider,
} from '@postmill-ai/frontend/components/composer/providers/high.order.provider';
import { ThreadFinisher } from '@postmill-ai/frontend/components/composer/finisher/thread.finisher';
import { Select } from '@postmill-ai/react/form/select';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useSettings } from '@postmill-ai/frontend/components/launches/helpers/use.values';
import { XDto } from '@postmill-ai/nestjs-libraries/dtos/posts/providers-settings/x.dto';
import { Input } from '@postmill-ai/react/form/input';
import { Checkbox } from '@postmill-ai/react/form/checkbox';
import { PollBuilder } from '@postmill-ai/frontend/components/composer/providers/shared/poll.builder';
import { FirstCommentField } from '@postmill-ai/frontend/components/composer/providers/shared/first-comment.field';

const whoCanReply = [
  {
    label: 'Everyone',
    value: 'everyone',
  },
  {
    label: 'Accounts you follow',
    value: 'following',
  },
  {
    label: 'Mentioned accounts',
    value: 'mentionedUsers',
  },
  {
    label: 'Subscribers',
    value: 'subscribers',
  },
  {
    label: 'Verified accounts',
    value: 'verified',
  },
];

const SettingsComponent = () => {
  const t = useT();
  const { register, watch, setValue } = useSettings();
  const onPollChange = useCallback(
    (poll: { options: string[]; duration: number } | undefined) =>
      setValue('poll', poll, {
        shouldValidate: true,
        shouldDirty: true,
        shouldTouch: true,
      }),
    [setValue]
  );

  return (
    <>
      <Select
        label={t(
          'label_who_can_reply_to_this_post',
          'Who can reply to this post?'
        )}
        className="mb-5"
        hideErrors={true}
        {...register('who_can_reply_post', {
          value: 'everyone',
        })}
      >
        {whoCanReply.map((item) => (
          <option key={item.value} value={item.value}>
            {item.label}
          </option>
        ))}
      </Select>

      <Input
        label={
          'Post to a community, URL (Ex: https://x.com/i/communities/1493446837214187523)'
        }
        {...register('community')}
      />

      <div className="mt-5 flex flex-col gap-[10px]">
        <Checkbox
          label={t('label_made_with_ai', 'Made with AI')}
          {...register('made_with_ai')}
        />
        <Checkbox
          label={t('label_paid_partnership', 'Paid partnership')}
          {...register('paid_partnership')}
        />
      </div>

      <PollBuilder
        value={watch('poll')}
        onChange={onPollChange}
        maxOptions={4}
        minOptions={2}
        maxDuration={168}
      />

      <FirstCommentField />

      <ThreadFinisher />
    </>
  );
};

export default withProvider({
  postComment: PostComment.POST,
  minimumCharacters: [],
  SettingsComponent: SettingsComponent,
  CustomPreviewComponent: undefined,
  dto: XDto,
  maximumCharacters: (settings) => {
    if (settings?.[0]?.value) {
      return 4000;
    }
    return 280;
  },
});
