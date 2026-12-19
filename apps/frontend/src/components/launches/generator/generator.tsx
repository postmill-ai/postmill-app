'use client';
import { readApiError, providerErrorToastText } from '@postmill-ai/frontend/components/ai/provider-error';
import { aiErrorMessage, isBudgetRefusal } from '@postmill-ai/frontend/components/ai/ai-error-message';

import React, { FC, useCallback, useMemo, useState } from 'react';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { useRouter } from 'next/navigation';
import { deleteDialog } from '@postmill-ai/react/helpers/delete.dialog';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { FormProvider, SubmitHandler, useForm, useWatch } from 'react-hook-form';
import { classValidatorResolver } from '@hookform/resolvers/class-validator';
import { GeneratorDto } from '@postmill-ai/nestjs-libraries/dtos/generator/generator.dto';
import { Button } from '@postmill-ai/react/form/button';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { Textarea } from '@postmill-ai/react/form/textarea';
import { Checkbox } from '@postmill-ai/react/form/checkbox';
import dayjs from 'dayjs';
import { Select } from '@postmill-ai/react/form/select';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { saveGeneratorHandoff } from '@postmill-ai/frontend/components/launches/generator/generator.handoff';

const FirstStep: FC = (props) => {
  const router = useRouter();
  const fetch = useFetch();
  const toaster = useToaster();
  const [loading, setLoading] = useState(false);
  const [showStep, setShowStep] = useState('');
  const t = useT();
  const resolver = useMemo(() => {
    return classValidatorResolver(GeneratorDto);
  }, []);
  const form = useForm({
    mode: 'all',
    resolver,
    values: {
      research: '',
      isPicture: false,
      format: 'one_short',
      tone: 'personal',
    },
  });
  const research = useWatch({
    control: form.control,
    name: 'research',
    defaultValue: '',
  });
  const generateStep = useCallback(
    async (reader: ReadableStreamDefaultReader) => {
      const decoder = new TextDecoder('utf-8');
      let lastResponse = {} as any;
      let buffer = '';
      const processRecord = (record: string) => {
        if (!record || record.indexOf('{') === -1) {
          return;
        }
        // Parse in its own guard: an invalid record must be skipped, but a
        // successfully-parsed error line must NOT be swallowed (that hung the
        // wizard). So only JSON.parse is inside the try.
        let data: any;
        try {
          data = JSON.parse(record);
        } catch (e) {
          /** invalid record — skip **/
          return;
        }
        // Mid-stream error line from the controller's new NDJSON error contract.
        // Surface it as an exception so onSubmit's catch shows it and re-enables
        // the form (do NOT store it as lastResponse — that would hang the wizard).
        if (data.error) {
          // A mid-stream budget refusal carries the raw reason code too
          // (`{ error: 'org_budget_exceeded' }`), so resolve it the same way.
          throw new Error(aiErrorMessage(t, data.error));
        }
        switch (data.name) {
          case 'agent':
            setShowStep(t('agent_starting', 'Agent starting'));
            break;
          case 'research':
            setShowStep(
              t('researching_your_content', 'Researching your content...')
            );
            break;
          case 'find-category':
            setShowStep(
              t('understanding_the_category', 'Understanding the category...')
            );
            break;
          case 'find-topic':
            setShowStep(t('finding_the_topic', 'Finding the topic...'));
            break;
          case 'find-popular-posts':
            setShowStep(
              t(
                'finding_popular_posts_to_match_with',
                'Finding popular posts to match with...'
              )
            );
            break;
          case 'generate-hook':
            setShowStep(t('generating_hook', 'Generating hook...'));
            break;
          case 'generate-content':
            setShowStep(t('generating_content', 'Generating content...'));
            break;
          case 'generate-picture':
            setShowStep(t('generating_pictures', 'Generating pictures...'));
            break;
          case 'upload-pictures':
            setShowStep(t('uploading_pictures', 'Uploading pictures...'));
            break;
          case 'post-time':
            setShowStep(t('finding_time_to_post', 'Finding time to post...'));
            break;
        }
        lastResponse = data;
      };
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          // Flush any pending UTF-8 bytes, then parse a final record without a
          // trailing newline.
          buffer += decoder.decode();
          for (const record of buffer.split('\n')) {
            processRecord(record);
          }
          if (!lastResponse?.data?.output) {
            throw new Error(
              t('generator_no_output', 'Generator returned no output')
            );
          }
          return lastResponse.data.output;
        }

        // Convert chunked binary data to string and parse only complete NDJSON
        // records; keep the trailing partial line buffered for the next read.
        buffer += decoder.decode(value, {
          stream: true,
        });
        const records = buffer.split('\n');
        buffer = records.pop() ?? '';
        for (const record of records) {
          processRecord(record);
        }
      }
    },
    [t]
  );
  const onSubmit: SubmitHandler<{
    research: string;
  }> = useCallback(
    async (value) => {
      setLoading(true);
      try {
        const response = await fetch('/posts/generator', {
          method: 'POST',
          body: JSON.stringify(value),
        });
        // The controller now returns pre-flight 429/500 JSON {error} (e.g. an org
        // over its AI budget). Surface it instead of streaming a null body.
        if (!response.ok) {
          // {error} from the pre-flight catch, or the 502 provider envelope
          // ({message} naming the org's AI provider).
          const apiError = await readApiError(response, t('generation_failed', 'Generation failed'));
          // A budget refusal's `message` is the raw reason code
          // (org_budget_exceeded). Toasting it reads like a bug, so map the
          // typed body to the friendly cap sentence the other AI surfaces use.
          const message = apiError.providerError
            ? providerErrorToastText(t, apiError.providerError)
            : isBudgetRefusal(apiError.body)
              ? aiErrorMessage(t, apiError.body)
              : apiError.message;
          throw new Error(message);
        }
        if (!response.body) {
          throw new Error(t('generation_failed', 'Generation failed'));
        }
        const reader = response.body.getReader();
        const load = await generateStep(reader);
        const messages = load.content.map((p: any, index: number) => {
          if (index === 0) {
            return {
              content: load.hook + '\n' + p.content,
              ...(p?.image?.path
                ? {
                    image: [p.image],
                  }
                : {}),
            };
          }
          return {
            content: p.content,
            ...(p?.image?.path
              ? {
                  image: [p.image],
                }
              : {}),
          };
        });
        setShowStep('');
        const params = new URLSearchParams();
        params.set('date', dayjs.utc(load.date).local().format('YYYY-MM-DDTHH:mm:ss'));
        const posts = messages.map((message: any) => ({
          content: message?.content || '',
          imageIds: (message?.image || [])
            .map((image: any) => image?.id)
            .filter(
              (id: unknown): id is string => typeof id === 'string' && !!id
            ),
        }));
        // A whole thread can outgrow a proxy's request-line limit, so the
        // payload rides in this tab's session storage and the URL carries only
        // its id. A single post still fits in the URL, but never navigate with
        // only the first post of a multi-post thread: that would silently drop
        // the rest and let the user schedule an incomplete thread.
        const handoffId = saveGeneratorHandoff(posts);
        if (handoffId) {
          params.set('handoff', handoffId);
        } else if (posts.length === 1) {
          params.set('content', encodeURIComponent(posts[0]?.content || ''));
          if (posts[0]?.imageIds.length) {
            params.set('image', posts[0].imageIds.join(','));
          }
        } else {
          throw new Error(
            t(
              'generator_thread_storage_unavailable',
              'Your browser blocked saving this generated thread. Allow site storage for this tab, then try again.'
            )
          );
        }
        router.push(`/posts/post?${params.toString()}`);
      } catch (err: any) {
        setShowStep('');
        toaster.show(
          err?.message || t('generation_failed', 'Generation failed'),
          'warning'
        );
      } finally {
        setLoading(false);
      }
    },
    [fetch, generateStep, router, toaster, t]
  );
  return (
    <form
      onSubmit={form.handleSubmit(onSubmit)}
      className={loading ? 'pointer-events-none select-none opacity-75' : ''}
    >
      <FormProvider {...form}>
        <div className="flex flex-col">
          <div className="pb-[10px] rounded-[4px]">
            <div className="flex">
              <div className="flex-1">
                {!showStep ? (
                  <div className="loading-shimmer pb-[10px]">&nbsp;</div>
                ) : (
                  <div
                    className="loading-shimmer pb-[10px]"
                    data-text={showStep}
                  >
                    {showStep}
                  </div>
                )}
                <Textarea
                  label={t('write_anything', 'Write anything')}
                  disabled={loading}
                  placeholder={t(
                    'you_can_write_anything_you_want_and_also_add_links_we_will_do_the_research_for_you',
                    'You can write anything you want, and also add links, we will do the research for you...'
                  )}
                  {...form.register('research')}
                />
                <Select
                  label={t('output_format', 'Output format')}
                  {...form.register('format')}
                >
                  <option value="one_short">
                    {t('short_post', 'Short post')}
                  </option>
                  <option value="one_long">
                    {t('long_post', 'Long post')}
                  </option>
                  <option value="thread_short">
                    {t(
                      'a_thread_with_short_posts',
                      'A thread with short posts'
                    )}
                  </option>
                  <option value="thread_long">
                    {t('a_thread_with_long_posts', 'A thread with long posts')}
                  </option>
                </Select>
                <Select
                  label={t('output_format', 'Output format')}
                  {...form.register('tone')}
                >
                  <option value="personal">
                    {t(
                      'personal_voice_i_am_happy_to_announce',
                      'Personal voice ("I am happy to announce")'
                    )}
                  </option>
                  <option value="company">
                    {t(
                      'company_voice_we_are_happy_to_announce',
                      'Company voice ("We are happy to announce")'
                    )}
                  </option>
                </Select>
                <div className="flex items-center">
                  <Checkbox
                    disabled={loading}
                    {...form.register('isPicture')}
                    label={t('add_pictures', 'Add pictures?')}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
        <div className="mt-[20px] flex justify-end">
          <Button
            type="submit"
            disabled={research.length < 10}
            loading={loading}
          >
            {t('generate', 'Generate')}
          </Button>
        </div>
      </FormProvider>
    </form>
  );
};
export const GeneratorPopup = () => {
  const t = useT();

  const modals = useModals();
  const closeAll = useCallback(() => {
    modals.closeAll();
  }, [modals]);
  return (
    <div className="w-full flex flex-col rounded-[4px] relative">
      <FirstStep />
    </div>
  );
};
export const GeneratorComponent = () => {
  const t = useT();
  const user = useUser();
  const router = useRouter();
  const modal = useModals();
  const generate = useCallback(async () => {
    if (!user?.tier?.mcp) {
      if (
        await deleteDialog(
          t('upgrade_required', 'AI assistant access is available on Pro, Team, and Agency plans. Upgrade to generate posts with the AI agent.'),
          t('move_to_billing', 'Move to billing'),
          t('payment_required', 'Payment Required')
        )
      ) {
        router.push('/billing');
      }
      return;
    }
    modal.openModal({
      title: t('generate_posts', 'Generate Posts'),
      withCloseButton: false,
      classNames: {
        modal: 'bg-transparent text-textColor',
      },
      size: 'xl',
      children: <GeneratorPopup />,
    });
  }, [user, modal, router, t]);
  return (
    <button
      type="button"
      aria-label={t('generate_posts', 'Generate Posts')}
      className="h-[44px] w-[44px] group-[.sidebar]:w-full bg-ai justify-center items-center flex rounded-[8px] cursor-pointer p-0 border-0 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-white/70"
      onClick={generate}
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
        width="20"
        height="20"
        viewBox="0 0 20 20"
        fill="none"
      >
        <g clipPath="url(#clip0_1930_7370)">
          <path
            d="M5.41675 10.8337L6.07046 12.1411C6.2917 12.5836 6.40232 12.8048 6.55011 12.9965C6.68124 13.1667 6.83375 13.3192 7.00388 13.4503C7.19559 13.5981 7.41684 13.7087 7.85932 13.9299L9.16675 14.5837L7.85932 15.2374C7.41684 15.4586 7.19559 15.5692 7.00388 15.717C6.83375 15.8482 6.68124 16.0007 6.55011 16.1708C6.40232 16.3625 6.2917 16.5837 6.07046 17.0262L5.41675 18.3337L4.76303 17.0262C4.54179 16.5837 4.43117 16.3625 4.28339 16.1708C4.15225 16.0007 3.99974 15.8482 3.82962 15.717C3.6379 15.5692 3.41666 15.4586 2.97418 15.2374L1.66675 14.5837L2.97418 13.9299C3.41666 13.7087 3.6379 13.5981 3.82962 13.4503C3.99974 13.3192 4.15225 13.1667 4.28339 12.9965C4.43117 12.8048 4.54179 12.5836 4.76303 12.1411L5.41675 10.8337Z"
            stroke="white"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M12.5001 1.66699L13.4823 4.22067C13.7173 4.8317 13.8348 5.13721 14.0175 5.39419C14.1795 5.62195 14.3785 5.82095 14.6062 5.9829C14.8632 6.16563 15.1687 6.28313 15.7797 6.51814L18.3334 7.50033L15.7797 8.48251C15.1687 8.71752 14.8632 8.83502 14.6062 9.01775C14.3785 9.1797 14.1795 9.3787 14.0175 9.60646C13.8348 9.86344 13.7173 10.169 13.4823 10.78L12.5001 13.3337L11.5179 10.78C11.2829 10.169 11.1654 9.86344 10.9827 9.60646C10.8207 9.3787 10.6217 9.1797 10.3939 9.01775C10.137 8.83503 9.83145 8.71752 9.22043 8.48251L6.66675 7.50033L9.22043 6.51814C9.83145 6.28313 10.137 6.16563 10.3939 5.9829C10.6217 5.82095 10.8207 5.62195 10.9827 5.39419C11.1654 5.13721 11.2829 4.8317 11.5179 4.22067L12.5001 1.66699Z"
            stroke="white"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
        <defs>
          <clipPath id="clip0_1930_7370">
            <rect width="20" height="20" fill="white" />
          </clipPath>
        </defs>
      </svg>
    </button>
  );
};
