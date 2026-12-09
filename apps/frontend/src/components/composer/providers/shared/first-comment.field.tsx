'use client';

import { Textarea } from '@postmill-ai/react/form/textarea';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

export const FirstCommentField = () => {
  const t = useT();
  const label = t('first_comment_label', 'First comment');

  return (
    <div className="mt-[12px]">
      <Textarea
        name="firstComment"
        label={label}
        aria-label={label}
        className="bg-newBgColorInner border border-newTableBorder rounded-[8px] min-h-[60px] p-[8px] text-textColor resize-y bg-newBgColor w-full text-[13px]"
        placeholder={t(
          'first_comment_placeholder',
          'First comment (auto-posted after publish)...'
        )}
      />
    </div>
  );
};
