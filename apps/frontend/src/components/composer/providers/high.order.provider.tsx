'use client';

import React, {
  FC,
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useForm, FormProvider, get } from 'react-hook-form';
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
import { PlatformIcon } from '@postmill-ai/frontend/components/shared/platform-icon';
import { getChannelPlatformName } from '@postmill-ai/frontend/components/shared/channel-platform-label';
import SafeImage from '@postmill-ai/react/helpers/safe.image';
import { applyDesignFormatMatches } from '@postmill-ai/frontend/components/composer/design-format-matching';
import { normalizeForComparison } from '@postmill-ai/frontend/components/composer/composer-dirty';
import { UserEditContext } from '@postmill-ai/react/form/user-edit-context';
import { shouldRetryReadError } from '@postmill-ai/frontend/components/shared/swr-read-retry';

class Empty {
  @IsOptional()
  empty: string;
}

const USER_INTERACTION_WINDOW_MS = 2000;

export const sameNormalizedValue = (left: any, right: any) =>
  JSON.stringify(normalizeForComparison({ value: left })) ===
  JSON.stringify(normalizeForComparison({ value: right }));

const findInteractionName = (
  target: HTMLElement | null,
  section: Element
): string | null => {
  let current = target;
  while (current && current !== section) {
    if (current.contains(section)) break;
    if (
      current !== target &&
      !section.contains(current) &&
      current.parentElement === document.body
    ) {
      break;
    }
    const name = current.getAttribute('name');
    if (name) return name;
    current = current.parentElement;
  }
  return null;
};

export { PostComment } from '@postmill-ai/frontend/components/composer/providers/post-comment.enum';
import { PostComment } from '@postmill-ai/frontend/components/composer/providers/post-comment.enum';

interface CharacterCondition {
  format: 'no-pictures' | 'with-pictures';
  type: 'post' | 'comment';
  maximumCharacters: number;
}

export const flattenProviderErrors = (errors: unknown): string[] => {
  const messages: string[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    const value = node as Record<string, unknown>;
    if (typeof value.message === 'string') {
      messages.push(value.message);
    } else if (value.types && typeof value.types === 'object') {
      const first = Object.values(value.types).find(
        (message): message is string => typeof message === 'string'
      );
      if (first) messages.push(first);
    }
    Object.entries(value).forEach(([key, child]) => {
      if (!['message', 'type', 'types', 'ref', 'root'].includes(key)) {
        walk(child);
      }
    });
  };
  walk(errors);
  return Array.from(new Set(messages));
};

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
      setProviderValidation,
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
        setProviderValidation: state.setProviderValidation,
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
      const response = await fetch(
        `/integrations/${selectedIntegration.integration.identifier}/internal-plugs`
      );
      if (!response.ok) {
        throw Object.assign(new Error('Could not load internal plugs'), {
          status: response.status,
        });
      }
      return response.json();
    }, [fetch, selectedIntegration.integration.identifier]);
    const { data, error } = useSWR(
      `internal-${selectedIntegration.integration.identifier}`,
      getInternalPlugs,
      { shouldRetryOnError: shouldRetryReadError }
    );
    const [internalPlugsReady, setInternalPlugsReady] = useState(false);
    const [removedSavedPlugs, setRemovedSavedPlugs] = useState<Set<string>>(
      new Set()
    );
    const removedSavedPlugIdentifiers = useRef(new Set<string>());
    const knownPlugTitles = useRef(new Map<string, string>());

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
    const [validationReady, setValidationReady] = useState(!dto);
    const [settingsTarget, setSettingsTarget] = useState<HTMLElement | null>(null);
    const { isValid, errors } = form.formState;

    useEffect(() => {
      setSettingsTarget(document.getElementById('social-settings'));
    }, []);

    useEffect(() => {
      if (data) {
        setInternalPlugsReady(!data.internalPlugs?.length);
      }
    }, [data]);
    useEffect(() => {
      if (error && !data) {
        setInternalPlugsReady(true);
      }
    }, [data, error]);
    const settingsReady = !!settingsTarget && internalPlugsReady;
    const initialSettings = useRef(
      structuredClone(
        sanitizeProviderSettings(
          selectedIntegration.integration.identifier,
          selectedIntegration.settings
        )
      )
    );
    const originalSavedSettings = useRef(structuredClone(initialSettings.current));
    const earlyEditedSettings = useRef(new Set<string>());
    const editedBaselineValues = useRef<Record<string, any>>({});
    const capturedBaselineSettings = useRef<Record<string, any> | null>(null);
    const preRecoverySettings = useRef<Record<string, any> | null>(null);
    const previousFormValues = useRef<Record<string, any>>(
      structuredClone(form.getValues())
    );
    const baselineCaptured = useRef(false);
    const userInteractionVersion = useRef(0);
    const pendingUserInteractions = useRef(
      new Map<
        number,
        {
          name: string | null;
          plugIdentifier: string | null;
          eventType: string;
          registered: boolean;
          claimed: boolean;
          timeout: ReturnType<typeof setTimeout>;
        }
      >()
    );
    const pendingInteractionEvent = useRef<{
      id: number;
      target: HTMLElement;
    } | null>(null);
    const browserInteractionId = useRef<number | null>(null);
    const clearPendingUserInteractions = useCallback(() => {
      for (const interaction of pendingUserInteractions.current.values()) {
        clearTimeout(interaction.timeout);
      }
      pendingUserInteractions.current.clear();
      pendingInteractionEvent.current = null;
      browserInteractionId.current = null;
    }, []);
    const previousSettingsReady = useRef<boolean | null>(null);
    const previousRecoveryData = useRef(data);
    const recoveryRequested = useRef(false);
    useLayoutEffect(() => {
      const readinessDropped =
        previousSettingsReady.current === true && !settingsReady;
      const previousPlugs = previousRecoveryData.current?.internalPlugs;
      const nextPlugs = data?.internalPlugs;
      const removedIdentifiers =
        Array.isArray(previousPlugs) && Array.isArray(nextPlugs)
          ? previousPlugs
              .map((plug: { identifier: string }) => plug.identifier)
              .filter(
                (identifier: string) =>
                  !nextPlugs.some(
                    (plug: { identifier: string }) =>
                      plug.identifier === identifier
                  )
              )
          : [];
      const removedFormKeys = Object.keys(form.getValues()).filter((key) =>
        removedIdentifiers.some((identifier: string) =>
          key.startsWith(`plug--${identifier}--`)
        )
      );
      const isDeliberatelyRemovedKey = (key: string) => {
        const identifier = /^plug--(.+?)--/.exec(key)?.[1];
        return !!identifier && removedSavedPlugIdentifiers.current.has(identifier);
      };
      const removedKeys = removedFormKeys.filter(
        (key) =>
          isDeliberatelyRemovedKey(key) ||
          !Object.prototype.hasOwnProperty.call(
            selectedIntegration.settings,
            key
          )
      );
      const restoredSavedKeys = removedFormKeys.filter(
        (key) =>
          !isDeliberatelyRemovedKey(key) &&
          Object.prototype.hasOwnProperty.call(
            selectedIntegration.settings,
            key
          ) &&
          !sameNormalizedValue(
            form.getValues(key),
            selectedIntegration.settings[key]
          )
      );
      const recoveryDataChanged =
        previousRecoveryData.current !== data && !!nextPlugs?.length;
      if (
        preRecoverySettings.current === null &&
        (readinessDropped ||
          recoveryDataChanged ||
          removedKeys.length > 0 ||
          restoredSavedKeys.length > 0)
      ) {
        preRecoverySettings.current = structuredClone(
          sanitizeProviderSettings(
            selectedIntegration.integration.identifier,
            form.getValues()
          )
        );
      }
      for (const key of restoredSavedKeys) {
        form.setValue(key, selectedIntegration.settings[key], {
          shouldValidate: true,
        });
      }
      for (const key of removedKeys) {
        form.unregister(key);
      }
      if (removedKeys.length > 0 || restoredSavedKeys.length > 0) {
        recoveryRequested.current = true;
        bumpSettingsRevision();
      }
      previousSettingsReady.current = settingsReady;
      previousRecoveryData.current = data;
    }, [
      data,
      form,
      selectedIntegration.integration.identifier,
      selectedIntegration.settings,
      settingsReady,
      bumpSettingsRevision,
    ]);
    const finishBrowserInteraction = useCallback(() => {
      const id = browserInteractionId.current;
      browserInteractionId.current = null;
      if (id === null) return;
      const interaction = pendingUserInteractions.current.get(id);
      if (interaction?.claimed) {
        pendingUserInteractions.current.delete(id);
      }
    }, []);
    const interactionBubbleHandlers = {
      onInput: finishBrowserInteraction,
      onChange: finishBrowserInteraction,
      onKeyDown: finishBrowserInteraction,
      onClick: finishBrowserInteraction,
    };
    const markUserInteraction = useCallback(
      (event: React.SyntheticEvent) => {
        const target = event.target as HTMLElement | null;
        if (target === event.currentTarget) return;
        if (pendingInteractionEvent.current?.target === target) return;
        const id = ++userInteractionVersion.current;
        previousFormValues.current = structuredClone(form.getValues());
        const name = findInteractionName(target, event.currentTarget);
        const registered = !!name && !!get(form.control._fields, name);
        const explicitlyDeferred = !!target?.closest('[data-deferred-write]');
        const control = target?.closest(
          'button, input, select, textarea, a[href], [role="button"], [role="option"], [role="combobox"], [role="switch"], [role="checkbox"], [role="radio"], [role="tab"], [role="menuitem"], [contenteditable="true"]'
        );
        const plugIdentifier = target
          ?.closest('[data-plug-identifier]')
          ?.getAttribute('data-plug-identifier');
        const tabOnNonInput =
          event.type === 'keydown' &&
          (event as React.KeyboardEvent).key === 'Tab' &&
          !target?.closest('input, select, textarea, [contenteditable="true"]');
        const localInput =
          !registered &&
          !explicitlyDeferred &&
          (event.type === 'input' || event.type === 'change') &&
          !!target?.closest('input, textarea');
        const deferred =
          explicitlyDeferred || (!!control && !tabOnNonInput && !localInput);
        const timeout = setTimeout(() => {
          pendingUserInteractions.current.delete(id);
        }, deferred ? USER_INTERACTION_WINDOW_MS : 0);
        pendingUserInteractions.current.set(id, {
          name,
          plugIdentifier,
          eventType: event.type,
          registered,
          claimed: false,
          timeout,
        });
        browserInteractionId.current = id;
        pendingInteractionEvent.current = { id, target };
        setTimeout(() => {
          if (pendingInteractionEvent.current?.id === id) {
            pendingInteractionEvent.current = null;
          }
        }, 0);
      },
      [form]
    );
    const markUserEdit = useCallback((name: string) => {
      if (baselineCaptured.current && settingsReady) return;
      const key = name.split('.')[0];
      if (!earlyEditedSettings.current.has(key)) {
        const values = form.getValues();
        editedBaselineValues.current[key] = structuredClone(
          Object.prototype.hasOwnProperty.call(values, key)
            ? values[key]
            : get(form.control._defaultValues, key)
        );
      }
      earlyEditedSettings.current.add(key);
    }, [form, settingsReady]);
    useEffect(
      () => () => clearPendingUserInteractions(),
      [clearPendingUserInteractions]
    );

    useEffect(() => {
      initialSettings.current = structuredClone(
        sanitizeProviderSettings(
          selectedIntegration.integration.identifier,
          selectedIntegration.settings
        )
      );
      earlyEditedSettings.current.clear();
      editedBaselineValues.current = {};
      capturedBaselineSettings.current = null;
      preRecoverySettings.current = null;
      previousRecoveryData.current = undefined;
      previousSettingsReady.current = null;
      previousFormValues.current = structuredClone(form.getValues());
      baselineCaptured.current = false;
      clearPendingUserInteractions();
    }, [
      form,
      selectedIntegration.integration.identifier,
      selectedIntegration.settings,
      clearPendingUserInteractions,
    ]);
    useEffect(() => {
      removedSavedPlugIdentifiers.current.clear();
      setRemovedSavedPlugs(new Set());
    }, [selectedIntegration.integration.identifier]);

    useEffect(() => {
      bumpSettingsRevision();
    }, [settingsReady, bumpSettingsRevision]);

    useEffect(() => {
      if (!dto || !settingsTarget) return;
      let active = true;
      void form.trigger().then(() => {
        if (active) setValidationReady(true);
      });
      return () => {
        active = false;
      };
    }, [form, settingsTarget]);

    useEffect(() => {
      if (!validationReady) return;
      setProviderValidation(props.id, {
        valid: dto ? isValid : true,
        errors: dto ? flattenProviderErrors(errors) : [],
      });
    }, [errors, isValid, props.id, setProviderValidation, validationReady]);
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
      const subscription = form.watch((values, { name }) => {
        if (name) {
          const key = name.split('.')[0];
          const pending = [...pendingUserInteractions.current].map(
            ([id, interaction]) => ({
              id,
              interaction,
              registered:
                interaction.registered ||
                (!!interaction.name &&
                  !!get(form.control._fields, interaction.name)),
            })
          );
          const matchesInteraction = (
            interaction: { name: string | null },
            registered: boolean
          ) =>
            !interaction.name ||
            !registered ||
            interaction.name.split('.')[0] === key;
          const hasNamedInteraction = pending.some(
            ({ interaction, registered }) =>
              registered && matchesInteraction(interaction, registered)
          );
          const attributed = pending.filter(
            ({ interaction, registered }) =>
              !(!registered && hasNamedInteraction) &&
              matchesInteraction(interaction, registered)
          );
          const removedIdentifier = /^plug--(.+?)--/.exec(key)?.[1];
          if (
            removedIdentifier &&
            attributed.some(
              ({ id, interaction }) =>
                interaction.plugIdentifier === removedIdentifier &&
                (interaction.eventType === 'input' ||
                  interaction.eventType === 'change' ||
                  browserInteractionId.current === id)
            ) &&
            removedSavedPlugIdentifiers.current.has(removedIdentifier)
          ) {
            removedSavedPlugIdentifiers.current.delete(removedIdentifier);
            const liveSettings = form.getValues();
            for (const [savedKey, savedValue] of Object.entries(
              originalSavedSettings.current
            )) {
              if (
                savedKey.startsWith(`plug--${removedIdentifier}--`) &&
                !Object.prototype.hasOwnProperty.call(liveSettings, savedKey)
              ) {
                form.register(savedKey);
                form.setValue(savedKey, structuredClone(savedValue), {
                  shouldValidate: true,
                });
              }
            }
          }
          if (!baselineCaptured.current || !settingsReady) {
            for (const { id, interaction, registered } of attributed) {
              if (!earlyEditedSettings.current.has(key)) {
                const previousValues = previousFormValues.current;
                editedBaselineValues.current[key] = structuredClone(
                  Object.prototype.hasOwnProperty.call(previousValues, key)
                    ? previousValues[key]
                    : get(form.control._defaultValues, key)
                );
              }
              earlyEditedSettings.current.add(key);
              if (!registered) {
                interaction.claimed = true;
                clearTimeout(interaction.timeout);
                if (pendingInteractionEvent.current?.id === id) {
                  pendingInteractionEvent.current = null;
                }
                queueMicrotask(() => pendingUserInteractions.current.delete(id));
                break;
              }
            }
          }
        }
        previousFormValues.current = structuredClone(values);
        bumpSettingsRevision();
      });
      return () => subscription.unsubscribe();
    }, [form, bumpSettingsRevision, settingsReady]);

    useEffect(() => {
      previousFormValues.current = structuredClone(form.getValues());
    });

    const fix = useCallback(
      (field?: string) => {
        setCurrent(props.id);
        if (field && field !== 'settings') {
          setTimeout(() => {
            form.setFocus(field, { shouldSelect: true });
          }, 0);
        }
      },
      [form, props.id, setCurrent]
    );
    const preview = useCallback(() => {
      setCurrent(props.id);
    }, [props.id, setCurrent]);

    const readBaselineSettings = useCallback(() => {
      const settings = structuredClone(
        sanitizeProviderSettings(
          selectedIntegration.integration.identifier,
          form.getValues()
        )
      );
      for (const key of earlyEditedSettings.current) {
        const removedIdentifier = /^plug--(.+?)--/.exec(key)?.[1];
        if (removedIdentifier && removedSavedPlugIdentifiers.current.has(removedIdentifier)) {
          const savedValue = originalSavedSettings.current[key];
          if (savedValue === undefined) {
            delete settings[key];
          } else {
            settings[key] = structuredClone(savedValue);
          }
          continue;
        }
        const captured = capturedBaselineSettings.current;
        const hasCaptured =
          !!captured && Object.prototype.hasOwnProperty.call(captured, key);
        const hasEditedDefault = Object.prototype.hasOwnProperty.call(
          editedBaselineValues.current,
          key
        );
        const baselineValue = hasCaptured
          ? captured[key]
          : hasEditedDefault
            ? editedBaselineValues.current[key]
            : initialSettings.current[key];
        if (baselineValue === undefined) {
          delete settings[key];
        } else {
          settings[key] = structuredClone(baselineValue);
        }
      }
      for (const [key, value] of Object.entries(originalSavedSettings.current)) {
        const identifier = /^plug--(.+?)--/.exec(key)?.[1];
        if (identifier && removedSavedPlugIdentifiers.current.has(identifier)) {
          settings[key] = structuredClone(value);
        }
      }
      return structuredClone(
        sanitizeProviderSettings(
          selectedIntegration.integration.identifier,
          settings
        )
      );
    }, [form, selectedIntegration.integration.identifier]);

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
        isSettingsReady: () => settingsReady,
        needsRecovery: () => recoveryRequested.current,
        hasRecoverySnapshot: () => preRecoverySettings.current !== null,
        getBaselineSettings: () => {
          const settings = readBaselineSettings();
          capturedBaselineSettings.current = structuredClone(settings);
          preRecoverySettings.current = null;
          recoveryRequested.current = false;
          baselineCaptured.current = true;
          earlyEditedSettings.current.clear();
          editedBaselineValues.current = {};
          previousFormValues.current = structuredClone(form.getValues());
          return settings;
        },
        getRecoverySettings: (modalBaseline?: Record<string, any>) => {
          const liveSettings = structuredClone(
            sanitizeProviderSettings(
              selectedIntegration.integration.identifier,
              form.getValues()
            )
          );
          const current = readBaselineSettings();
          const baseline =
            modalBaseline ||
            capturedBaselineSettings.current ||
            initialSettings.current;
          const preRecovery = preRecoverySettings.current || baseline;
          const hasOwn = (settings: Record<string, any>, key: string) =>
            Object.prototype.hasOwnProperty.call(settings, key);
          const recoveredPlugs = Object.fromEntries(
            Object.entries(current).filter(([key]) => {
              if (!key.startsWith('plug--')) return false;
              if (!hasOwn(preRecovery, key)) return true;
              return (
                JSON.stringify(preRecovery[key]) === JSON.stringify(baseline[key])
              );
            })
          );
          const merged = { ...baseline, ...recoveredPlugs };
          for (const key of Object.keys(merged)) {
            const identifier = /^plug--(.+?)--/.exec(key)?.[1];
            if (
              key.startsWith('plug--') &&
              !hasOwn(liveSettings, key) &&
              !(identifier && removedSavedPlugIdentifiers.current.has(identifier))
            ) {
              delete merged[key];
            }
          }
          const settings = structuredClone(
            sanitizeProviderSettings(
              selectedIntegration.integration.identifier,
              merged
            )
          );
          capturedBaselineSettings.current = structuredClone(settings);
          preRecoverySettings.current = null;
          recoveryRequested.current = false;
          baselineCaptured.current = true;
          earlyEditedSettings.current.clear();
          editedBaselineValues.current = {};
          previousFormValues.current = structuredClone(form.getValues());
          return settings;
        },
        finishRecovery: () => {
          preRecoverySettings.current = null;
          recoveryRequested.current = false;
          earlyEditedSettings.current.clear();
          editedBaselineValues.current = {};
          clearPendingUserInteractions();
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
      [
        value,
        form,
        props.id,
        selectedIntegration,
        fix,
        preview,
        settingsReady,
        readBaselineSettings,
        clearPendingUserInteractions,
      ]
    );
    const removeSavedPlug = useCallback(
      (identifier: string) => {
        removedSavedPlugIdentifiers.current.add(identifier);
        setRemovedSavedPlugs((current) => new Set(current).add(identifier));
        for (const key of Object.keys(form.getValues())) {
          if (key.startsWith(`plug--${identifier}--`)) {
            form.unregister(key);
          }
        }
        bumpSettingsRevision();
      },
      [form, bumpSettingsRevision]
    );
    const catalogPlugs = useMemo(
      () => (Array.isArray(data?.internalPlugs) ? data.internalPlugs : []),
      [data?.internalPlugs]
    );
    useEffect(() => {
      setRemovedSavedPlugs((current) => {
        const next = new Set(current);
        for (const plug of catalogPlugs) next.delete(plug.identifier);
        return next.size === current.size ? current : next;
      });
    }, [catalogPlugs]);
    useEffect(() => {
      for (const plug of catalogPlugs) {
        knownPlugTitles.current.set(plug.identifier, plug.title);
      }
    }, [catalogPlugs]);
    const visibleInternalPlugs = catalogPlugs.filter(
      (plug: { identifier: string }) => !removedSavedPlugs.has(plug.identifier)
    );
    const savedSettings = selectedIntegration.settings || {};
    const savedIdentifiers = new Set(
      Object.keys(savedSettings).flatMap((key) => {
        const match = /^plug--(.+?)--/.exec(key);
        return match ? [match[1]] : [];
      })
    );
    const omittedSavedPlugs = (
      Array.isArray(data?.internalPlugs) ? [...savedIdentifiers] : []
    )
      .filter(
        (identifier) =>
          !removedSavedPlugs.has(identifier) &&
          !removedSavedPlugIdentifiers.current.has(identifier) &&
          !catalogPlugs.some(
            (plug: { identifier: string }) => plug.identifier === identifier
          )
      )
      .map((identifier) => ({
        identifier,
        title: knownPlugTitles.current.get(identifier) ?? identifier,
        values: Object.fromEntries(
          Object.entries(savedSettings).filter(([key]) =>
            key.startsWith(`plug--${identifier}--`)
          )
        ),
      }));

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
        <UserEditContext.Provider value={markUserEdit}>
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
              {(SettingsComponent ||
                !!visibleInternalPlugs.length ||
                !!omittedSavedPlugs.length) &&
                settingsTarget &&
                createPortal(
                  <section
                    {...interactionBubbleHandlers}
                    data-id={props.id}
                    onInputCapture={markUserInteraction}
                    onChangeCapture={markUserInteraction}
                    onKeyDownCapture={markUserInteraction}
                    onClickCapture={markUserInteraction}
                    hidden={!current}
                    aria-label={t('platform_details', '{{platform}} details', {
                      platform: getChannelPlatformName(
                        selectedIntegration.integration
                      ),
                    })}
                    className={clsx(
                      'flex flex-col gap-[16px] rounded-[12px] border border-newTableBorder bg-newSettings p-[16px]',
                      !current && 'hidden'
                    )}
                  >
                    <h2 className="flex items-center gap-[8px] text-[16px] font-[600] text-textColor">
                      <span aria-hidden="true" className="flex shrink-0">
                        <PlatformIcon
                          identifier={selectedIntegration.integration.identifier}
                          name={getChannelPlatformName(
                            selectedIntegration.integration
                          )}
                          size={22}
                          rounded
                        />
                      </span>
                      {t('platform_details', '{{platform}} details', {
                        platform: getChannelPlatformName(
                          selectedIntegration.integration
                        ),
                      })}
                    </h2>
                    {SettingsComponent && <SettingsComponent />}
                    {!dummy && (
                      <ChannelGlobalPlugs
                        integration={selectedIntegration.integration}
                      />
                    )}
                    {(!!visibleInternalPlugs.length ||
                      !!omittedSavedPlugs.length) &&
                      !dummy && (
                        <InternalChannels
                          plugs={visibleInternalPlugs}
                          omittedSavedPlugs={omittedSavedPlugs}
                          onRemoveSavedPlug={removeSavedPlug}
                          onReady={() => setInternalPlugsReady(true)}
                        />
                      )}
                  </section>,
                  settingsTarget
                )}
            </div>
          </FormProvider>
        </UserEditContext.Provider>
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
