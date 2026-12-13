'use client';

import { Slider } from '@postmill-ai/react/form/slider';
import clsx from 'clsx';
import { Editor } from '@postmill-ai/frontend/components/composer/editor';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useIntegration } from '@postmill-ai/frontend/components/launches/helpers/use.integration';
import { useSettings } from '@postmill-ai/frontend/components/launches/helpers/use.values';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';

export const ThreadFinisher = () => {
  const integration = useIntegration();
  const { register, watch, setValue } = useSettings();
  const dummy = useLaunchStore((p) => p.dummy);
  const t = useT();
  const username =
    integration.integration?.display || integration.integration?.name;
  const isX = integration.integration?.identifier === 'x';
  const finisherLabel = t('thread_finisher_content', 'Thread finisher content');

  register('active_thread_finisher', {
    value: false,
  });

  const defaultFinisher = isX
    ? t('that_a_wrap', { username })
    : t(
        'that_a_wrap_generic',
        "That's a wrap!\n\nIf you enjoyed this thread:\n\n1. Follow me @{{username}} for more of these\n2. Share this thread with your audience\n",
        { username }
      );

  register('thread_finisher', {
    value: defaultFinisher,
  });

  const slider = watch('active_thread_finisher');
  const value = watch('thread_finisher') ?? defaultFinisher;

  return (
    <div className="flex flex-col gap-[10px] border-newTableBorder border p-[15px] rounded-lg mb-5">
      <div className="flex items-center">
        <div className="flex-1">{t('add_a_thread_finisher', 'Add a thread finisher')}</div>
        <div>
          <Slider
            value={slider ? 'on' : 'off'}
            onChange={(p) => setValue('active_thread_finisher', p === 'on')}
            fill={true}
            ariaLabel={t('add_a_thread_finisher', 'Add a thread finisher')}
          />
        </div>
      </div>
      <div className="text-[12px] text-newTableText">
        {t(
          'thread_finisher_description',
          'Automatically add a closing post to the end of your thread.'
        )}
      </div>
      <div className="w-full mt-[20px]">
        <div
          className={clsx(
            !slider && 'relative opacity-25 pointer-events-none editor'
          )}
        >
          <div>
            <div className="mb-[6px] text-[14px]">{finisherLabel}</div>
            <div className="flex gap-[4px]">
              <div className="flex-1 editor text-textColor">
                <Editor
                  ariaLabel={finisherLabel}
                  comments={true}
                  chars={{}}
                  selectedIntegration={[]}
                  onChange={(val) => setValue('thread_finisher', val)}
                  value={value}
                  totalPosts={1}
                  dummy={dummy}
                  disableMedia={true}
                />
              </div>
            </div>
          </div>
          {/* The finisher stores text only, so media dropped here is persisted
              to the Files library rather than attached. Keep that destination
              visible, including for rows saved before this notice existed. */}
          <p className="mt-[8px] text-[12px] text-textColor/70">
            {t(
              'thread_finisher_text_only',
              'Thread finishers publish text only. Media added here is saved to Files rather than attached.'
            )}{' '}
            <a href="/files" className="font-medium text-btnPrimaryAccent underline">
              {t('open_files', 'Open Files')}
            </a>
          </p>
        </div>
      </div>
    </div>
  );
};
