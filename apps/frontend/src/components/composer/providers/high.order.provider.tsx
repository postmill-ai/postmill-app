'use client';

import React, {
  FC,
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
} from 'react';
import { useForm, FormProvider } from 'react-hook-form';
import { IsOptional } from 'class-validator';
import { classValidatorResolver } from '@hookform/resolvers/class-validator';
import { sanitizeProviderSettings } from '@postmill-ai/nestjs-libraries/dtos/posts/providers-settings/sanitize.settings';
import {
  SelectedIntegrations,
  useLaunchStore,
} from '@postmill-ai/frontend/components/composer/store';
import { useShallow } from 'zustand/react/shallow';
import { GeneralPreviewComponent } from '@postmill-ai/frontend/components/launches/general.preview.component';
import { IntegrationContext } from '@postmill-ai/frontend/components/launches/helpers/use.integration';
import { useExistingData } from '@postmill-ai/frontend/components/launches/helpers/use.existing.data';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import useSWR from 'swr';
import { InternalChannels } from '@postmill-ai/frontend/components/launches/internal.channels';
import { ChannelGlobalPlugs } from '@postmill-ai/frontend/components/composer/providers/channel.global.plugs';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import SafeImage from '@postmill-ai/react/helpers/safe.image';
import { applyDesignFormatMatches } from '@postmill-ai/frontend/components/composer/design-format-matching';

class Empty {
  @IsOptional()
  empty: string;
}

export { PostComment } from '@postmill-ai/frontend/components/composer/providers/post-comment.enum';
import { PostComment } from '@postmill-ai/frontend/components/composer/providers/post-comment.enum';

interface CharacterCondition {
  format: 'no-pictures' | 'with-pictures';
  type: 'post' | 'comment';
  maximumCharacters: number;
}

export const withProvider = function <T extends object>(params: {
  comments?: boolean | 'no-media';
  postComment: PostComment;
  minimumCharacters: CharacterCondition[];
  SettingsComponent: FC<{
    values?: any;
  }> | null;
  CustomPreviewComponent?: FC<{
    maximumCharacters?: number;
  }>;
  dto?: any;
  maximumCharacters?: number | ((settings: any) => number);
}) {
  const {
    postComment,
    SettingsComponent,
    CustomPreviewComponent,
    dto,
    maximumCharacters,
  } = params;

  const Wrapped = forwardRef(function Wrapped(props: { id: string }, ref) {
    const selectedIntegration = useLaunchStore((state) =>
      state.selectedIntegrations.find((p) => p.integration.id === props.id)
    );

    if (!selectedIntegration) {
      return null;
    }

    return (
      <ProviderForm
        {...props}
        ref={ref}
        selectedIntegration={selectedIntegration}
      />
    );
  });

  const ProviderForm = forwardRef(function ProviderForm(
    props: { id: string; selectedIntegration: SelectedIntegrations },
    ref
  ) {
    const { selectedIntegration } = props;
    const t = useT();
    const fetch = useFetch();
    const existingData = useExistingData();
    const {
      current,
      setCurrent,
      internal,
      global,
      date,
      isGlobal,
      tab,
      setTotalChars,
      justCurrent,
      allIntegrations,
      setPostComment,
      setEditor,
      dummy,
      setChars,
      setComments,
      setHide,
      bumpSettingsRevision,
      designAttachments,
      designManualSelections,
      setChannelPostType,
    } = useLaunchStore(
      useShallow((state) => ({
        date: state.date,
        tab: state.tab,
        global: state.global,
        dummy: state.dummy,
        internal: state.internal.find((p) => p.integration.id === props.id),
        integrations: state.selectedIntegrations,
        setHide: state.setHide,
        allIntegrations: state.integrations,
        justCurrent: state.current,
        current: state.current === props.id,
        isGlobal: state.current === 'global',
        setCurrent: state.setCurrent,
        setComments: state.setComments,
        setTotalChars: state.setTotalChars,
        designAttachments: state.designAttachments,
        designManualSelections: state.designManualSelections,
        setChannelPostType: state.setChannelPostType,
        setPostComment: state.setPostComment,
        setEditor: state.setEditor,
        setChars: state.setChars,
        bumpSettingsRevision: state.bumpSettingsRevision,
      }))
    );

    useEffect(() => {
      if (!setTotalChars) {
        return;
      }

      setChars(
        props.id,
        typeof maximumCharacters === 'number'
          ? maximumCharacters
          : maximumCharacters(
              JSON.parse(
                selectedIntegration.integration.additionalSettings || '[]'
              )
            )
      );

      if (isGlobal) {
        setComments(true);
        setPostComment(PostComment.ALL);
        setTotalChars(0);
        setEditor('normal');
      }

      if (current) {
        setComments(
          typeof params.comments === 'undefined' ? true : params.comments
        );
        setEditor(selectedIntegration?.integration.editor);
        setPostComment(postComment);
        setTotalChars(
          typeof maximumCharacters === 'number'
            ? maximumCharacters
            : maximumCharacters(
                JSON.parse(
                  selectedIntegration.integration.additionalSettings || '[]'
                )
              )
        );
      }
    }, [
      justCurrent,
      current,
      isGlobal,
      setTotalChars,
      setChars,
      props.id,
      selectedIntegration,
      setComments,
      setPostComment,
      setEditor,
    ]);

    const getInternalPlugs = useCallback(async () => {
      return (
        await fetch(
          `/integrations/${selectedIntegration.integration.identifier}/internal-plugs`
        )
      ).json();
    }, [fetch, selectedIntegration.integration.identifier]);
    const { data, isLoading } = useSWR(
      `internal-${selectedIntegration.integration.identifier}`,
      getInternalPlugs,
      {
        revalidateOnReconnect: true,
      }
    );

    const sourceValue = useMemo(() => {
      if (internal?.integrationValue?.length) {
        return internal.integrationValue;
      }

      return global;
    }, [internal, global]);

    const form = useForm({
      resolver: classValidatorResolver(dto || Empty),
      ...(Object.keys(selectedIntegration.settings).length > 0
        ? { values: { ...selectedIntegration.settings } }
        : {}),
      mode: 'all',
      criteriaMode: 'all',
      reValidateMode: 'onChange',
    });
    const postType = form.watch('post_type') || selectedIntegration.settings?.post_type || 'post';

    useEffect(() => {
      setChannelPostType(props.id, postType);
    }, [postType, props.id, setChannelPostType]);

    const value = useMemo(() => {
      if (internal?.integrationValue?.length) return sourceValue;
      return applyDesignFormatMatches(
        sourceValue,
        designAttachments,
        props.id,
        selectedIntegration.integration.identifier,
        postType,
        designManualSelections,
      );
    }, [
      sourceValue,
      internal,
      designAttachments,
      designManualSelections,
      props.id,
      selectedIntegration.integration.identifier,
      postType,
    ]);

    useEffect(() => {
      const subscription = form.watch(() => bumpSettingsRevision());
      return () => subscription.unsubscribe();
    }, [form, bumpSettingsRevision]);

    const fix = useCallback(
      (field?: string) => {
        setCurrent(props.id);
        setHide(true);
        if (field && field !== 'settings') {
          setTimeout(() => {
            form.setFocus(field, { shouldSelect: true });
          }, 0);
        }
      },
      [form, props.id, setCurrent, setHide]
    );
    const preview = useCallback(() => {
      setCurrent(props.id);
      setHide(true);
    }, [props.id, setCurrent, setHide]);

    useImperativeHandle(
      ref,
      () => ({
        fix,
        preview,
        isValid: async () => {
          const settings = form.getValues();
          return {
            id: props.id,
            identifier: selectedIntegration.integration.identifier,
            integration: selectedIntegration.integration,
            valid: await form.trigger(),
            err: form.formState.errors,
            settings,
            values: value,
            maximumCharacters:
              typeof maximumCharacters === 'number'
                ? maximumCharacters
                : maximumCharacters(
                    JSON.parse(
                      selectedIntegration.integration.additionalSettings || '[]'
                    )
                  ),
            fix,
            preview,
          };
        },
        getFirstComment: () => String(form.getValues('firstComment') || ''),
        setFirstComment: (firstComment: string) => {
          form.setValue('firstComment', firstComment, {
            shouldDirty: true,
            shouldTouch: true,
          });
        },
        getValues: () => {
          return {
            id: props.id,
            identifier: selectedIntegration.integration.identifier,
            values: value,
            // The form registers shared fields (first comment, thread finisher)
            // regardless of the provider's own settings DTO — strip any key the
            // provider does not declare so only its own settings are submitted.
            settings: sanitizeProviderSettings(
              selectedIntegration.integration.identifier,
              form.getValues()
            ),
          };
        },
        trigger: () => {
          return form.trigger();
        },
      }),
      [value, form, props.id, selectedIntegration, fix, preview]
    );

    return (
      <IntegrationContext.Provider
        value={{
          date,
          postState: existingData.posts?.[0]?.state,
          integration: selectedIntegration.integration,
          allIntegrations,
          value: value.map((p) => ({
            id: p.id,
            content: p.content,
            image: p.media,
          })),
        }}
      >
        <FormProvider {...form}>
          <div
            className={clsx(
              'border border-borderPreview rounded-[12px] shadow-previewShadow',
              !current && 'hidden'
            )}
          >
            {current &&
              (tab === 0 ||
                (!SettingsComponent && !data?.internalPlugs?.length)) &&
              !value?.[0]?.content?.length && (
                <div>
                  {t(
                    'start_writing_your_post',
                    'Start writing your post for a preview'
                  )}
                </div>
              )}
            {current &&
              (tab === 0 ||
                (!SettingsComponent && !data?.internalPlugs?.length)) &&
              !!value?.[0]?.content?.length &&
              (CustomPreviewComponent ? (
                <CustomPreviewComponent
                  maximumCharacters={
                    typeof maximumCharacters === 'number'
                      ? maximumCharacters
                      : maximumCharacters(
                          JSON.parse(
                            selectedIntegration.integration
                              .additionalSettings || '[]'
                          )
                        )
                  }
                />
              ) : (
                <GeneralPreviewComponent
                  maximumCharacters={
                    typeof maximumCharacters === 'number'
                      ? maximumCharacters
                      : maximumCharacters(
                          JSON.parse(
                            selectedIntegration.integration
                              .additionalSettings || '[]'
                          )
                        )
                  }
                />
              ))}
            {(SettingsComponent || !!data?.internalPlugs?.length) &&
              createPortal(
                <div data-id={props.id} className={isGlobal ? 'bg-newSettings pb-[12px] px-[12px]' : 'hidden bg-newSettings px-[12px] pb-[12px]'}>
                  {isGlobal && (
                    <style>{`#wrapper-settings {display: flex !important} #social-empty {display: block !important;}`}</style>
                  )}
                  {isGlobal && (
                    <div className="flex py-[20px] items-center gap-[15px]">
                      <div className="relative">
                        <SafeImage
                          alt={selectedIntegration?.integration.name!}
                          width={42}
                          height={42}
                          className="min-w-[42px] min-h-[42px] w-[42px] h-[42px] rounded-full"
                          src={selectedIntegration?.integration.picture}
                        />
                        <SafeImage
                          alt={selectedIntegration?.integration.identifier}
                          width={16}
                          height={16}
                          className="rounded-[16px] min-w-[16px] min-h-[16px] w-[16px] h-[16px] absolute bottom-0 end-0"
                          src={`/icons/platforms/${selectedIntegration?.integration.identifier}.png`}
                        />
                      </div>
                      <div className="text-[20px]">{selectedIntegration?.integration.name}</div>
                    </div>
                  )}
                  {SettingsComponent && <SettingsComponent />}
                  {!dummy && (
                    <ChannelGlobalPlugs
                      integration={selectedIntegration.integration}
                    />
                  )}
                  {!!data?.internalPlugs?.length && !dummy && (
                    <InternalChannels plugs={data?.internalPlugs} />
                  )}
                </div>,
                document.querySelector('#social-settings') ||
                  document.createElement('div')
              )}
            {current &&
              !SettingsComponent &&
              createPortal(
                <style>{`#wrapper-settings {display: none !important;} #social-empty {display: block !important;}`}</style>,
                document.querySelector('#social-settings') ||
                  document.createElement('div')
              )}
          </div>
        </FormProvider>
      </IntegrationContext.Provider>
    );
  });

  // Expose the settings configuration as static metadata so the preview /
  // mobile settings page can render <SettingsComponent /> in isolation
  // without pulling the launch store + DOM portals.
  (Wrapped as any).__settings = {
    SettingsComponent,
    CustomPreviewComponent,
    dto,
    postComment,
    maximumCharacters,
  };

  return Wrapped;
};

/** Pulls the settings metadata off a withProvider-wrapped component. */
export const getProviderSettingsMeta = (component: unknown) => {
  return (component as any)?.__settings as
    | {
        SettingsComponent: FC<{ values?: any }> | null;
        CustomPreviewComponent?: FC<{ maximumCharacters?: number }>;
        dto?: any;
        postComment: PostComment;
        maximumCharacters?: number | ((settings: any) => number);
      }
    | undefined;
};
