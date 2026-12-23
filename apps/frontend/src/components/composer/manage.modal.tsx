'use client';

import React, {
  FC,
  ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { AddEditModalProps } from '@postmill-ai/frontend/components/composer/composer.types';
import clsx from 'clsx';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { PicksSocialsComponent } from '@postmill-ai/frontend/components/composer/picks.socials.component';
import { EditorWrapper } from '@postmill-ai/frontend/components/composer/editor';
import { SelectCurrent } from '@postmill-ai/frontend/components/composer/select.current';
import {
  Providers,
  ShowAllProviders,
} from '@postmill-ai/frontend/components/composer/providers/show.all.providers';
import { useExistingData } from '@postmill-ai/frontend/components/launches/helpers/use.existing.data';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { DatePicker } from '@postmill-ai/frontend/components/launches/helpers/date.picker';
import { useShallow } from 'zustand/react/shallow';
import { RepeatComponent } from '@postmill-ai/frontend/components/launches/repeat.component';
import { TagsComponent } from '@postmill-ai/frontend/components/launches/tags.component';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { deleteDialog } from '@postmill-ai/react/helpers/delete.dialog';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import {
  createComposerDirtySnapshot,
  createEmptyComposerDirtySnapshot,
  isComposerDirty,
  type ComposerDirtyState,
} from '@postmill-ai/frontend/components/composer/composer-dirty';
import { hasLinks } from '@postmill-ai/helpers/utils/strip.links';
import { makeId } from '@postmill-ai/nestjs-libraries/services/make.is';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { CopilotChat } from '@copilotkit/react-ui';
import { Input as AssistantInput } from '@postmill-ai/frontend/components/agents/agent.input';
import { createPortal } from 'react-dom';
import { useAiActive } from '@postmill-ai/frontend/components/layout/use-ai-active';
import { DummyCodeComponent } from '@postmill-ai/frontend/components/composer/dummy.code.component';
import { CreationMethodBadge } from '@postmill-ai/frontend/components/launches/creation.method.badge';
import {
  ColorPicker,
  DEFAULT_POST_COLOR,
} from '@postmill-ai/frontend/components/ui/color-picker';
import {
  TrashIcon,
  SettingsIcon,
  ChevronDownIcon,
  DropdownArrowSmallIcon,
} from '@postmill-ai/frontend/components/ui/icons';
import { useHasScroll } from '@postmill-ai/frontend/components/ui/is.scroll.hook';
import { useShortlinkPreference } from '@postmill-ai/frontend/components/settings/shortlink-preference.component';
import { BrandPicker } from '@postmill-ai/frontend/components/launches/brand-picker';
import { ShortlinkPicker } from '@postmill-ai/frontend/components/composer/shortlink-picker';
import { usePreflight, PreflightFinding } from '@postmill-ai/frontend/components/composer/content-qa/usePreflight';
import { PreflightPanel } from '@postmill-ai/frontend/components/composer/content-qa/preflight.panel';
import { useDebouncedCallback } from 'use-debounce';
import SafeImage from '@postmill-ai/react/helpers/safe.image';
import dayjs from 'dayjs';
import { Button } from '@postmill-ai/react/form/button';
import { useRouter } from 'next/navigation';
import { getChannelPlatformName } from '@postmill-ai/frontend/components/shared/channel-platform-label';
import { PlatformIcon } from '@postmill-ai/frontend/components/shared/platform-icon';
import { ComposerLibraryModal } from '@postmill-ai/frontend/components/composer/composer-library.modal';
import { OverflowTabs } from '@postmill-ai/frontend/components/ui/overflow-tabs';
import { KebabMenu } from '@postmill-ai/frontend/components/ui/kebab-menu';
import { BestTimePicker } from '@postmill-ai/frontend/components/launches/helpers/best-time.picker';
import { useDefaultPostDate } from '@postmill-ai/frontend/components/launches/helpers/use.default.post.date';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import { MediaComponentInner } from '@postmill-ai/frontend/components/launches/helpers/media.settings.component';
import { serializeComposerMedia } from '@postmill-ai/frontend/components/composer/media';
import {
  buildTemplateContent,
  buildTemplatePayload,
} from '@postmill-ai/frontend/components/composer/template.content';

const ColorPick: FC<{
  initial: string | null;
  onApply: (color: string | null) => void;
}> = ({ initial, onApply }) => {
  const t = useT();
  const [value, setValue] = useState<string | null>(initial);
  return (
    <div className="flex flex-col gap-[18px] min-w-[280px]">
      <ColorPicker value={value} onChange={setValue} />
      <Button onClick={() => onApply(value)}>{t('apply', 'Apply')}</Button>
    </div>
  );
};

type SubmitType = 'draft' | 'now' | 'schedule' | 'update';

/**
 * Short desktop viewports (the 1366x768 laptop layout) start with the "Before
 * you post" checklist folded to its one-line summary so the editor keeps room
 * for the caption. A blocked Schedule still expands it, and the Show control
 * reveals it at any height. Mirrors the `custom:` Tailwind variant
 * (`max-height: 800px`) plus the `lg:` width floor.
 */
const SHORT_DESKTOP_QUERY = '(max-height: 800px) and (min-width: 1024px)';
const startsPreflightFolded = () =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia(SHORT_DESKTOP_QUERY).matches;

export const ManageModal: FC<AddEditModalProps> = (props) => {
  const t = useT();
  const aiActive = useAiActive();
  const fetch = useFetch();
  const ref = useRef(null);
  const existingData = useExistingData();
  const editingScheduledPost =
    !!existingData?.integration &&
    !!existingData?.posts?.[0]?.state &&
    existingData.posts[0].state !== 'DRAFT';
  const [loading, setLoading] = useState(false);
  const saveSent = useRef(false);
  const toaster = useToaster();
  const modal = useModals();
  const router = useRouter();
  const [channelPickerOpen, setChannelPickerOpen] = useState(false);
  const socialContentRef = useRef<HTMLDivElement>(null);
  const channelPickerScrollTop = useRef(0);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [preflightExpanded, setPreflightExpanded] = useState(
    () => !startsPreflightFolded()
  );
  const [mobileTab, setMobileTab] = useState<'compose' | 'preview'>('compose');
  const [submitMode, setSubmitMode] = useState<'now' | 'schedule'>('schedule');
  const { data: shortlinkPreferenceData } = useShortlinkPreference();
  const [shortLinkEnabled, setShortLinkEnabled] = useState(false);
  const shortlinkUserToggled = useRef(false);
  // One idempotency key and one group id per submit attempt: reused while the
  // request may still have succeeded server-side, so a 502/504 retry dedups
  // instead of creating a second group (or publishing twice). The server binds
  // the key to the payload, so the retry must send the same group too. Cleared
  // after a successful response so the next deliberate submit is a new create.
  const submitIdempotencyKey = useRef<string | null>(null);
  const submitGroup = useRef<string | null>(null);
  const {
    runPreflight,
    data: preflightData,
    reset: resetPreflight,
  } = usePreflight();
  const inlinePreflightController = useRef<AbortController | null>(null);

  // Per-post heading colour (stored in each post's `settings`). null = default
  // primary blue. A ref keeps the submit callbacks reading the latest value.
  const readInitialColor = (): string | null => {
    const raw = (existingData as any)?.posts?.[0]?.settings;
    let parsed: any = raw;
    if (typeof raw === 'string') {
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = {};
      }
    }
    return parsed?.color ?? null;
  };
  const [groupColor, setGroupColor] = useState<string | null>(readInitialColor);
  // Once the user picks a colour themselves, tag selection stops overriding it.
  // Editing a post that already carries a colour counts as a deliberate choice.
  const colorUserToggled = useRef(readInitialColor() !== null);
  const groupColorRef = useRef<string | null>(groupColor);
  groupColorRef.current = groupColor;
  const colorize = useCallback((settings: any) => {
    const next = { ...(settings || {}) };
    if (groupColorRef.current) next.color = groupColorRef.current;
    else delete next.color;
    return next;
  }, []);

  const { addEditSets, mutate, customClose, dummy } = props;

  // The store date freezes at composer mount; a user who never opens the date
  // picker and submits minutes later hits a 400 "Cannot schedule a post in the
  // past" (seen live 2026-08-28). Track deliberate picks so submit can snap an
  // untouched, expired default to the current minute instead of dead-ending.

  const {
    selectedIntegrations,
    hide,
    date,
    setDate,
    dateUserPicked,
    setDateUserPicked,
    repeater,
    setRepeater,
    tags,
    setTags,
    integrations,
    locked,
    hasPendingOperations,
    current,
    setCurrent,
    settingsRevision,
    designAttachments,
    designManualSelections,
    designFormatReadiness,
    activateExitButton,
    setHide,
    setSubmissionPending,
    brandId,
    campaignId,
    global,
    internal,
    providerValidation,
    setGlobalValueMedia,
    setInternalValueMedia,
  } = useLaunchStore(
    useShallow((state) => ({
      hide: state.hide,
      setHide: state.setHide,
      date: state.date,
      setDate: state.setDate,
      dateUserPicked: state.dateUserPicked,
      setDateUserPicked: state.setDateUserPicked,
      repeater: state.repeater,
      setRepeater: state.setRepeater,
      tags: state.tags,
      setTags: state.setTags,
      selectedIntegrations: state.selectedIntegrations,
      integrations: state.integrations,
      locked: state.locked,
      current: state.current,
      setCurrent: state.setCurrent,
      settingsRevision: state.settingsRevision,
      designAttachments: state.designAttachments,
      designManualSelections: state.designManualSelections,
      designFormatReadiness: state.designFormatReadiness,
      hasPendingOperations: state.hasPendingOperations,
      setSubmissionPending: state.setSubmissionPending,
      activateExitButton: state.activateExitButton,
      brandId: state.brandId,
      campaignId: state.campaignId,
      global: state.global,
      internal: state.internal,
      providerValidation: state.providerValidation,
      setGlobalValueMedia: state.setGlobalValueMedia,
      setInternalValueMedia: state.setInternalValueMedia,
    }))
  );

  const selectedIntegrationIds = useMemo(
    () =>
      selectedIntegrations
        .map(({ integration }) => integration.id)
        .sort(),
    [selectedIntegrations]
  );
  const templateFallbackPosts = useMemo(() => {
    const connected = props.integrations || [];
    if (
      !existingData.group ||
      !existingData.integration ||
      !connected.some((item) => item.id === existingData.integration)
    ) {
      return [];
    }
    const rootPosts = (existingData.posts || []).filter(
      (post: any) => !post.parentPostId
    );
    const hasUnavailableChannel = rootPosts.some((post: any) => {
      const integrationId = post.integration?.id || post.integrationId;
      return (
        !!integrationId &&
        !connected.some((item) => item.id === integrationId)
      );
    });
    if (hasUnavailableChannel) return [];
    return rootPosts.flatMap((post: any) => {
      const integrationId = post.integration?.id || post.integrationId;
      if (
        !integrationId ||
        !connected.some((item) => item.id === integrationId)
      ) {
        return [];
      }
      let settings = post.settings;
      if (!settings || typeof settings !== 'object') {
        try {
          settings = JSON.parse(post.settings || '{}');
        } catch {
          settings = existingData.settings;
        }
      }
      return [
        {
          ...post,
          integration: { id: integrationId },
          settings:
            settings && typeof settings === 'object'
              ? settings
              : existingData.settings,
        },
      ];
    });
  }, [existingData, props.integrations]);

  const { data: defaultPostDate } = useDefaultPostDate(
    !!props.autoDate,
    selectedIntegrationIds,
    props.timezone
  );

  useEffect(() => {
    if (!props.autoDate || !defaultPostDate?.date || dateUserPicked) {
      return;
    }
    setDate(newDayjs(dayjs.utc(defaultPostDate.date), props.timezone));
  }, [props.autoDate, props.timezone, defaultPostDate?.date, setDate, dateUserPicked]);

  const pickDate = useCallback(
    (d: dayjs.Dayjs) => {
      setDateUserPicked(true);
      setDate(d);
    },
    [setDate, setDateUserPicked]
  );

  const buildPosts = useCallback(
    async (type: SubmitType) => {
      // Recovering a post whose channel was disconnected saves a fresh group.
      // Reusing the old group id would make the server soft-delete every
      // healthy channel left in that group, so start a new one. Key this to the
      // stored channel's absence from the page's channel list (as
      // `ComposerInner` does), not to an empty selection: applying a template
      // on a recovery page selects a healthy channel and still must not reuse
      // the stored group.
      const isDisconnectedRecovery =
        !!existingData.integration &&
        !(props.integrations || []).some(
          (item) => item.id === existingData.integration
        );
      // A mixed group can contain a disconnected channel that is not part of
      // the connected channel scope passed to the composer. Saving a connected
      // channel back under the old group would reconcile (soft-delete) that
      // detached channel's live rows, so move the submitted channels to a
      // fresh group and leave the detached rows untouched.
      const hasUnavailableGroupChannel =
        !isDisconnectedRecovery &&
        (existingData.posts || []).some((post: any) => {
          if (post.parentPostId) {
            return false;
          }
          const integrationId = post.integration?.id || post.integrationId;
          return (
            !!integrationId &&
            !(props.integrations || []).some(
              (item) => item.id === integrationId
            )
          );
        });
      const group =
        existingData.group &&
        !isDisconnectedRecovery &&
        !hasUnavailableGroupChannel &&
        !(type === 'draft' &&
          selectedIntegrations.length === 0 &&
          existingData.integration &&
          !isDisconnectedRecovery)
          ? existingData.group
          : (submitGroup.current ??= makeId(10));
      if (type === 'draft' && selectedIntegrations.length === 0) {
        return [
          {
            group,
            type: 'draft',
            settings: colorize({}),
            value: global.map((value: any) => ({
              ...(value.id ? { id: value.id } : {}),
              content: value.content,
              delay: value.delay || 0,
              image: (value.media || []).map(
                ({ id, path, alt, thumbnail, thumbnailTimestamp }: any) => ({
                  id,
                  path,
                  alt,
                  thumbnail,
                  thumbnailTimestamp,
                })
              ),
            })),
          },
        ];
      }
      if (!ref.current?.getAllValues) {
        return [];
      }
      const allValues = await ref.current.getAllValues();
      return allValues.map((post: any) => ({
        integration: { id: post.id },
        group,
        // Per-post `type` mirrors the submit mode. Required for drafts: create.post.dto skips
        // per-provider settings validation only when the POST's own `type === 'draft'`
        // (@ValidateIf on Post.settings) — without it, a draft with X/provider settings is
        // rejected by forbidNonWhitelisted and silently fails to save (data loss).
        ...(type === 'draft' ? { type: 'draft' } : {}),
        // `__type` discriminates the per-provider settings on the server;
        // getAllValues returns `identifier` per post.
        settings: { ...colorize(post.settings), __type: post.identifier },
        value: post.values.map((value: any) => ({
          ...(value.id ? { id: value.id } : {}),
          content: value.content,
          delay: value.delay || 0,
          // Preserve stored width/height so Facebook and LinkedIn previews can
          // keep the image aspect ratio (#501). `serializeComposerMedia`
          // forwards only valid dimensions and leaves the rest untouched.
          image: (value?.media || []).map(serializeComposerMedia),
        })),
      }));
    },
    [
      colorize,
      existingData.group,
      existingData.integration,
      existingData.posts,
      global,
      props.integrations,
      selectedIntegrations.length,
    ]
  );
  const handleChannelPickerOpenChange = useCallback((open: boolean) => {
    if (open) {
      channelPickerScrollTop.current = socialContentRef.current?.scrollTop ?? 0;
    }
    setChannelPickerOpen(open);
  }, []);

  useEffect(() => {
    if (!channelPickerOpen && socialContentRef.current) {
      socialContentRef.current.scrollTop = channelPickerScrollTop.current;
    }
  }, [channelPickerOpen]);

  useEffect(() => {
    if (hide) {
      setHide(false);
    }
  }, [hide, setHide]);

  // The short-link picker only makes sense once there's something to shorten.
  // `hasLinks` shares its pattern with the short-link service, so the pill shows
  // exactly when the shortener would actually act on the post.
  const contentHasLink = useMemo(
    () =>
      [
        ...global,
        ...internal.flatMap((i) => i.integrationValue),
      ].some((v) => hasLinks(v?.content)),
    [global, internal]
  );

  const runInlinePreflight = useDebouncedCallback(async () => {
    const posts = await buildPosts('schedule');
    if (!posts.length) {
      return;
    }
    inlinePreflightController.current?.abort();
    const controller = new AbortController();
    inlinePreflightController.current = controller;
    await runPreflight(
      {
        type: 'schedule',
        posts,
        date: date.utc().format('YYYY-MM-DDTHH:mm:ss'),
      },
      { background: true, signal: controller.signal }
    );
  }, 2000);

  useEffect(() => {
    runInlinePreflight.cancel();
    inlinePreflightController.current?.abort();
    if (dummy || addEditSets || selectedIntegrations.length === 0) {
      resetPreflight();
      return;
    }
    runInlinePreflight();
  }, [
    global,
    internal,
    selectedIntegrations,
    settingsRevision,
    dummy,
    addEditSets,
    runInlinePreflight,
    resetPreflight,
  ]);

  useEffect(
    () => () => {
      runInlinePreflight.cancel();
      inlinePreflightController.current?.abort();
    },
    [runInlinePreflight]
  );

  // Default the short-link picker from the org's saved preference (YES = on)
  // until the user explicitly chooses in the composer.
  useEffect(() => {
    if (dummy || addEditSets || shortlinkUserToggled.current) return;
    setShortLinkEnabled(shortlinkPreferenceData?.shortlink === 'YES');
  }, [shortlinkPreferenceData, dummy, addEditSets]);

  const invalidIntegrations = selectedIntegrations.filter(
    ({ integration }) => providerValidation[integration.id]?.valid === false
  );

  // Selecting a channel reveals its details; the disclosure stays available so
  // the section can be collapsed without changing tabs.
  const previousCurrent = useRef(current);
  useEffect(() => {
    if (previousCurrent.current === current) return;
    previousCurrent.current = current;
    if (current !== 'global') {
      setShowSettings(true);
    }
  }, [current]);

  const currentIntegrationText = useMemo(() => {
    if (current === 'global') {
      return (
        <div className="flex items-center gap-[10px]">
          <div className="relative">
            <SettingsIcon size={15} className="text-textColor" />
          </div>
          <div>{t('settings', 'Settings')}</div>
        </div>
      );
    }

    const currentIntegration = integrations.find((p) => p.id === current)!;

    return (
      <div className="flex items-center gap-[10px]">
        <div className="relative">
          <SafeImage
            src={`/icons/platforms/${currentIntegration.identifier}.png`}
            className="w-[20px] h-[20px] rounded-[4px]"
            alt={currentIntegration.identifier}
          />
          <SettingsIcon
            size={15}
            className="text-textColor absolute inset-e-[-5px] bottom-[-5px]"
          />
        </div>
        <div>
          {currentIntegration.name} {t('channel_settings', 'Settings')}
        </div>
      </div>
    );
  }, [current, integrations, t]);

  const loadedDate = useRef((props.date ?? date).valueOf());
  if (!dateUserPicked) {
    loadedDate.current = date.valueOf();
  }
  const loadedShortLink = useRef(shortLinkEnabled);
  if (!shortlinkUserToggled.current) {
    loadedShortLink.current = shortLinkEnabled;
  }

  const providerFormReadiness = useMemo(() => {
    void settingsRevision;
    return selectedIntegrations.map((selected) => ({
      id: selected.integration.id,
      ready:
        !Providers.some(
          (provider) => provider.identifier === selected.integration.identifier
        ) ||
        !selected.ref ||
        (!!selected.ref.current &&
          selected.ref.current.isSettingsReady?.() !== false),
    }));
  }, [selectedIntegrations, settingsRevision]);
  const providerFormsReady = providerFormReadiness.every(
    ({ ready }) => ready
  );
  const providerChannelSet = providerFormReadiness
    .map(({ id }) => id)
    .sort()
    .join('\n');
  const designFormatsReady = global.every(
    (value) => !value.media.length || designFormatReadiness?.[value.id]
  );
  const currentDirtyState = useMemo<ComposerDirtyState>(
    () => {
      void settingsRevision;
      void providerFormsReady;
      return {
        global,
        internal,
        channels: selectedIntegrations.map((selected) => ({
          id: selected.integration.id,
          settings:
            selected.ref?.current?.getValues?.().settings ?? selected.settings,
        })),
        date:
          dateUserPicked && date.valueOf() !== loadedDate.current
            ? date.valueOf()
            : null,
        repeater,
        tags,
        color: groupColor,
        shortLink:
          shortlinkUserToggled.current &&
          shortLinkEnabled !== loadedShortLink.current
            ? shortLinkEnabled
            : null,
        brandId,
        campaignId,
        designAttachments,
        designManualSelections,
      };
    },
    [
      global,
      internal,
      selectedIntegrations,
      settingsRevision,
      providerFormsReady,
      date,
      dateUserPicked,
      repeater,
      tags,
      groupColor,
      shortLinkEnabled,
      brandId,
      campaignId,
      designAttachments,
      designManualSelections,
    ]
  );
  const currentDirtySnapshot = useMemo(
    () => createComposerDirtySnapshot(currentDirtyState),
    [currentDirtyState]
  );
  const latestDirtyState = useRef(currentDirtyState);
  latestDirtyState.current = currentDirtyState;
  const mountDirtyState = useRef(currentDirtyState);
  const dirtyBaselineState = useRef(currentDirtyState);
  const initialDirtySnapshot = useRef<string | null>(null);
  const dirtyBaselineCaptured = useRef(false);
  const [dirtyBaselineReady, setDirtyBaselineReady] = useState(false);
  const [dirtyBaselineRevision, setDirtyBaselineRevision] = useState(0);
  const previousDirtySnapshot = useRef(currentDirtySnapshot);
  const previousProviderFormReadiness = useRef(providerFormReadiness);
  const previousProviderChannelSet = useRef(providerChannelSet);
  const providerRecoveryChannels = useRef(new Set<string>());
  const previousDesignAttachments = useRef(designAttachments);
  const createDirtyBaselineSnapshot = useCallback(
    (state: ComposerDirtyState) =>
      existingData.group && !props.onlyValues
        ? createComposerDirtySnapshot(state)
        : createEmptyComposerDirtySnapshot(state),
    [existingData.group, props.onlyValues]
  );

  useEffect(() => {
    if (dirtyBaselineCaptured.current) return;
    if (!providerFormsReady || !designFormatsReady) return;
    // Let the editor and provider forms finish their initialization writes first.
    const timer = window.setTimeout(() => {
      const initialState = {
        ...mountDirtyState.current,
        date: dateUserPicked ? null : mountDirtyState.current.date,
      };
      const initializedState = latestDirtyState.current;
      const initializedAttachmentKeys = Object.keys(
        initializedState.designAttachments || {}
      );
      const baselineState = {
        ...initialState,
        channels: initialState.channels.map((channel) => {
          const selected = selectedIntegrations.find(
            ({ integration }) => integration.id === channel.id
          );
          return {
            id: channel.id,
            settings:
              selected?.ref?.current?.getBaselineSettings?.() ??
              initializedState.channels.find(({ id }) => id === channel.id)
                ?.settings ??
              channel.settings,
          };
        }),
        designAttachments: initializedState.designAttachments,
        designManualSelections: Object.fromEntries(
          Object.entries(initialState.designManualSelections || {}).filter(([key]) =>
            initializedAttachmentKeys.some((attachmentKey) =>
              key.startsWith(`${attachmentKey}:`)
            )
          )
        ),
      };
      dirtyBaselineState.current = baselineState;
      initialDirtySnapshot.current = createDirtyBaselineSnapshot(baselineState);
      dirtyBaselineCaptured.current = true;
      setDirtyBaselineReady(true);
      setDirtyBaselineRevision((revision) => revision + 1);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [
    providerFormsReady,
    designFormatsReady,
    selectedIntegrations,
    createDirtyBaselineSnapshot,
    dateUserPicked,
  ]);

  useLayoutEffect(() => {
    const providerChannelsUnchanged =
      previousProviderChannelSet.current === providerChannelSet;
    const previousReadiness = new Map(
      previousProviderFormReadiness.current.map(({ id, ready }) => [id, ready])
    );
    const recoveredChannels: string[] = [];
    const settledChannels: string[] = [];
    const designDataRecovered =
      previousDesignAttachments.current !== designAttachments;
    if (!providerChannelsUnchanged) {
      const currentChannels = new Set(
        providerFormReadiness.map(({ id }) => id)
      );
      for (const id of providerRecoveryChannels.current) {
        if (!currentChannels.has(id)) {
          providerRecoveryChannels.current.delete(id);
        }
      }
    }
    for (const current of providerFormReadiness) {
      const previous = previousReadiness.get(current.id);
      if (previous === true && !current.ready) {
        providerRecoveryChannels.current.add(current.id);
      }
      if (
        previous === false &&
        current.ready &&
        dirtyBaselineCaptured.current
      ) {
        settledChannels.push(current.id);
        if (providerRecoveryChannels.current.delete(current.id)) {
          recoveredChannels.push(current.id);
        }
      }
    }
    const foldDesignData =
      designDataRecovered &&
      !isComposerDirty(
        initialDirtySnapshot.current,
        previousDirtySnapshot.current
      );
    if (
      dirtyBaselineCaptured.current &&
      (recoveredChannels.length > 0 || foldDesignData)
    ) {
      const baseline = dirtyBaselineState.current;
      const baselineState = {
        ...baseline,
        channels: baseline.channels.map((channel) => {
          if (!recoveredChannels.includes(channel.id)) return channel;
          const selected = selectedIntegrations.find(
            ({ integration }) => integration.id === channel.id
          );
          return {
            ...channel,
            settings:
              selected?.ref?.current?.getRecoverySettings?.(channel.settings) ??
              selected?.ref?.current?.getBaselineSettings?.() ??
              latestDirtyState.current.channels.find(
                ({ id }) => id === channel.id
              )?.settings ?? channel.settings,
          };
        }),
        designAttachments: foldDesignData
          ? latestDirtyState.current.designAttachments
          : baseline.designAttachments,
        designManualSelections: foldDesignData
          ? latestDirtyState.current.designManualSelections
          : baseline.designManualSelections,
      };
      dirtyBaselineState.current = baselineState;
      initialDirtySnapshot.current = createDirtyBaselineSnapshot(baselineState);
      setDirtyBaselineRevision((revision) => revision + 1);
    }
    for (const id of settledChannels) {
      const selected = selectedIntegrations.find(
        ({ integration }) => integration.id === id
      );
      selected?.ref?.current?.finishRecovery?.();
    }
    previousDirtySnapshot.current = currentDirtySnapshot;
    previousProviderFormReadiness.current = providerFormReadiness;
    previousProviderChannelSet.current = providerChannelSet;
    previousDesignAttachments.current = designAttachments;
  }, [
    providerFormReadiness,
    providerChannelSet,
    selectedIntegrations,
    designAttachments,
    currentDirtySnapshot,
    createDirtyBaselineSnapshot,
  ]);

  const hasUnsavedChanges = useMemo(() => {
    void dirtyBaselineRevision;
    return (
      dirtyBaselineReady &&
      isComposerDirty(initialDirtySnapshot.current, currentDirtySnapshot)
    );
  }, [dirtyBaselineReady, dirtyBaselineRevision, currentDirtySnapshot]);

  // Warn before navigating away (refresh / tab close / back button / new URL) with unsaved changes.
  useEffect(() => {
    if (!activateExitButton || dummy || !hasUnsavedChanges) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [activateExitButton, dummy, hasUnsavedChanges]);

  // Guard soft in-app navigation (clicking a link/nav item) the same way: App Router has no
  // route-change block, so intercept internal-link clicks in the capture phase, confirm via the
  // shared dialog, and only navigate on approval. Only active with unsaved changes.
  useEffect(() => {
    if (!activateExitButton || dummy || !hasUnsavedChanges) return;
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
        return;
      const anchor = (e.target as HTMLElement | null)?.closest?.(
        'a[href]'
      ) as HTMLAnchorElement | null;
      if (!anchor) return;
      const href = anchor.getAttribute('href') || '';
      // Skip external, new-tab, hash, mailto/tel, download and same-path links.
      if (
        !href ||
        href.startsWith('http') ||
        href.startsWith('#') ||
        href.startsWith('mailto:') ||
        href.startsWith('tel:') ||
        anchor.target === '_blank' ||
        anchor.hasAttribute('download') ||
        href === window.location.pathname
      )
        return;
      e.preventDefault();
      e.stopPropagation();
      deleteDialog(
        t(
          'leave_composer_unsaved',
          'You have unsaved changes. Leave and lose them?'
        ),
        t('yes_leave', 'Yes, leave')
      ).then((confirmed) => {
        if (confirmed) router.push(href);
      });
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [activateExitButton, dummy, hasUnsavedChanges, router, t]);

  const deletePost = useCallback(async () => {
    setLoading(true);
    if (
      !(await deleteDialog(
        t(
          'are_you_sure_you_want_to_delete_post',
          'Are you sure you want to delete this post?'
        ),
        t('yes_delete_it', 'Yes, delete it!')
      ))
    ) {
      setLoading(false);
      return;
    }
    const res = await fetch(`/posts/${existingData.group}`, {
      method: 'DELETE',
    });
    if (!res.ok) {
      toaster.show(
        (await res.json().catch(() => null))?.message ||
          t('failed_to_delete_post', 'Failed to delete post'),
        'warning'
      );
      setLoading(false);
      return;
    }
    mutate();
    if (customClose) {
      customClose();
      return;
    }
    // The post is gone — close the composer, but never every modal on the
    // stack: the composer may itself sit above unrelated dialogs.
    modal.closeCurrent();
    return;
  }, [existingData, mutate, modal, customClose, fetch, t, toaster]);

  const saveAsTemplate = useCallback(async () => {
    if (!ref.current?.getAllValues) return;
    const allValues = await ref.current.getAllValues();
    const inter = repeater && repeater > 0 ? repeater : undefined;
    const posts = allValues.map((post: any) => ({
      integration: { id: post.id },
      settings: colorize(post.settings),
      value: post.values.map((value: any) => ({
        content: value.content,
        delay: value.delay || 0,
        image: (value?.media || []).map(serializeComposerMedia),
      })),
    }));
    // `getAllValues` returns each channel's effective content, so it cannot tell
    // a customized channel from one using the shared draft. Persist the store's
    // global/internal split alongside it; apply restores both layers.
    const content = buildTemplateContent({ inter, posts, global, internal });

    modal.openModal({
      title: t('save_as_template', 'Save as Template'),
      // Close only this dialog on save/cancel — closeAll() would also close the
      // composer (and any modal beneath it), discarding the post.
      children: (close) => (
        <div className="flex flex-col gap-4 p-[16px]">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const input = e.currentTarget.elements.namedItem(
                'templateName'
              ) as HTMLInputElement;
              const name = input?.value.trim();
              if (!name) return;
              try {
                const res = await fetch('/sets', {
                  method: 'POST',
                  body: JSON.stringify({ name, content }),
                });
                if (!res.ok) throw new Error('template_save_failed');
                close();
                toaster.show(
                  t('template_saved', 'Template saved successfully'),
                  'success'
                );
              } catch {
                toaster.show(
                  t('template_save_failed', 'Failed to save template'),
                  'warning'
                );
              }
            }}
          >
            <label className="text-[12px] text-newTableText mb-[6px] block">
              {t('template_name', 'Template name')}
            </label>
            <input
              name="templateName"
              type="text"
              placeholder={t(
                'template_name_placeholder',
                'e.g. Product launch boilerplate'
              )}
              className="w-full bg-newBgColor border border-newTableBorder rounded-[8px] px-[12px] py-[8px] text-[14px] text-textColor outline-hidden focus:border-btnPrimary mb-[16px]"
            />

            <div className="flex gap-2 justify-end">
              <Button type="button" secondary onClick={close}>
                {t('cancel', 'Cancel')}
              </Button>
              <Button type="submit">{t('save', 'Save')}</Button>
            </div>
          </form>
        </div>
      ),
    });
  }, [fetch, modal, toaster, t, colorize, global, internal, repeater]);

  const fixPreflightFinding = useCallback(
    (finding: PreflightFinding) => {
      const selected = selectedIntegrations.find(
        (item) => item.integration.id === finding.integrationId
      );
      if (!selected) {
        return;
      }

      if (
        finding.code === 'invalid_settings' ||
        finding.code === 'first_comment_unsupported'
      ) {
        setShowSettings(true);
        selected.ref?.current?.fix(finding.field);
        return;
      }

      const hasOverride = internal.some(
        (item) => item.integration.id === finding.integrationId
      );
      const target = hasOverride ? finding.integrationId : 'global';
      const values = hasOverride
        ? internal.find((item) => item.integration.id === finding.integrationId)
            ?.integrationValue || []
        : global;
      setShowSettings(false);
      setCurrent(target);
      setHide(false);

      const openMediaSettings = (
        valueIndex: number,
        mediaIndex: number,
        focusAltText: boolean
      ) => {
        const media = values[valueIndex]?.media?.[mediaIndex];
        if (!media) return;
        modal.openModal({
          title: t('media_settings', 'Media Settings'),
          children: (close) => (
            <MediaComponentInner
              media={media as any}
              focusAltText={focusAltText}
              onClose={close}
              onSelect={(selectedValue) => {
                const latest = useLaunchStore.getState();
                const latestValues = hasOverride
                  ? latest.internal.find(
                      (item) => item.integration.id === finding.integrationId
                    )?.integrationValue || []
                  : latest.global;
                const nextMedia = (latestValues[valueIndex]?.media || []).map(
                  (item, index) =>
                    index === mediaIndex ? { ...item, ...selectedValue } : item
                );
                if (hasOverride) {
                  setInternalValueMedia(
                    finding.integrationId,
                    valueIndex,
                    nextMedia
                  );
                } else {
                  setGlobalValueMedia(valueIndex, nextMedia);
                }
              }}
            />
          ),
        });
      };

      if (finding.code === 'media_invalid') {
        const mediaLocations = values.flatMap((value, valueIndex) =>
          (value.media || []).map((_, mediaIndex) => ({ valueIndex, mediaIndex }))
        );
        if (mediaLocations.length === 1) {
          openMediaSettings(
            mediaLocations[0].valueIndex,
            mediaLocations[0].mediaIndex,
            false
          );
        } else {
          const listIndex = mediaLocations[0]?.valueIndex ?? 0;
          setTimeout(() => {
            document
              .querySelector('#social-content')
              ?.querySelectorAll<HTMLElement>('[data-composer-media-list]')
              [listIndex]?.focus();
          }, 0);
        }
        return;
      }
      if (finding.field === 'alt') {
        const valueIndex = values.findIndex((item) =>
          item.media?.some((media: any) => !media.alt)
        );
        const mediaIndex =
          valueIndex < 0
            ? -1
            : values[valueIndex].media?.findIndex((media: any) => !media.alt) ??
              -1;
        if (valueIndex >= 0 && mediaIndex >= 0) {
          openMediaSettings(valueIndex, mediaIndex, true);
        }
        return;
      }

      setTimeout(() => {
        const root = document.querySelector('#social-content');
        if (finding.code === 'media_required') {
          root
            ?.querySelector<HTMLButtonElement>('[data-composer-media-picker]')
            ?.click();
          return;
        }
        if (finding.code === 'too_many_media') {
          root
            ?.querySelector<HTMLElement>('[data-composer-media-remove]')
            ?.focus();
          return;
        }
        root
          ?.querySelector<HTMLElement>(
            '[data-composer-content] [contenteditable="true"]'
          )
          ?.focus();
      }, 0);
    },
    [
      global,
      internal,
      selectedIntegrations,
      setCurrent,
      setHide,
      setGlobalValueMedia,
      setInternalValueMedia,
      modal,
      t,
    ]
  );

  const submit = useCallback(
    (type: SubmitType) => async () => {
      // The footer sits outside the channel picker, so a submit click must not
      // silently discard the picker's uncommitted draft and save the previous
      // selection. Ask the user to apply it with Done first.
      if (channelPickerOpen) {
        toaster.show(
          t(
            'apply_channel_changes_before_saving',
            'Select Done to apply your channel changes before saving'
          ),
          'warning'
        );
        return;
      }
      // 3.8: claim the loading lock at the very top so a second click during the
      // (network) preflight/getAllValues round-trip can't start a duplicate flow.
      setLoading(true);

      // An upload/media-generation operation can still be in flight even if the
      // button was enabled by a stale render. Never construct or send a payload
      // while the store reports unfinished Composer media work.
      const blockIfPendingOperation = () => {
        if (!hasPendingOperations()) return false;
        toaster.show(
          t(
            'upload_in_progress',
            'Upload current in progress, please wait and then try again.'
          ),
          'warning'
        );
        setLoading(false);
        return true;
      };

      if (blockIfPendingOperation()) return;

      runInlinePreflight.cancel();
      inlinePreflightController.current?.abort();
      if (
        type === 'schedule' &&
        existingData.group &&
        !existingData.posts?.[0]?.publishDate &&
        !dateUserPicked &&
        !props.dateExplicit
      ) {
        toaster.show(
          t('choose_schedule_date', 'Choose a date before scheduling this draft'),
          'warning'
        );
        setLoading(false);
        return;
      }
      if (
        (type === 'now' || type === 'schedule') &&
        (existingData?.posts?.[0]?.state === 'PUBLISHED' ||
          (existingData?.posts?.[0]?.state === 'QUEUE' &&
            dayjs().isAfter(date.utc())))
      ) {
        const whatToDo = await new Promise<
          'update' | 'republish' | 'cancel'
        >((resolve) => {
          modal.openModal({
            title: t('what_do_you_want_to_do', 'What do you want to do?'),
            onClose: () => resolve('cancel'),
            children: (close) => (
              <div className="flex flex-col">
                <div className="text-[20px] mb-[20px]">
                  {t(
                    'post_already_published_what_to_do',
                    'This post was already published, what do you want to do?'
                  )}
                </div>
                <div className="flex w-full gap-[10px]">
                  <div className="flex-1 flex">
                    <Button
                      type="button"
                      className="flex-1"
                      onClick={() => {
                        // Resolve before closing: close() runs the modal's
                        // onClose synchronously, which resolves to 'cancel'.
                        resolve('update');
                        close();
                      }}
                    >
                      Just update the post details
                    </Button>
                  </div>
                  <div className="flex-1 flex">
                    <Button
                      type="button"
                      className="flex-1"
                      onClick={() => {
                        // Resolve before closing — see the update handler.
                        resolve('republish');
                        close();
                      }}
                    >
                      Republish the post
                    </Button>
                  </div>
                </div>
              </div>
            ),
          });
        });

        if (whatToDo === 'cancel') {
          setLoading(false);
          return;
        }
        if (whatToDo === 'update') {
          type = 'update';
        }
      }

      // Snap an untouched, expired default date past the current minute before
      // preflight/submit. Deliberate picks keep the server's 400 so a chosen
      // past time stays visible instead of being silently rewritten. The server
      // compares millisecond-precise (posts.service: isBefore(dayjs())), so
      // "now" is already marginally past when the request lands — round UP.
      let effectiveDate = date;
      if (
        type === 'schedule' &&
        !dateUserPicked &&
        date.isBefore(dayjs())
      ) {
        effectiveDate = dayjs().add(1, 'minute').startOf('minute');
        setDate(effectiveDate);
      }

      // Pull the local values to build the payload, but rely on the server
      // (`/posts/valid`) for the actual validation — checkValidity now lives
      // server-side so it can't be bypassed.
      if (blockIfPendingOperation()) return;
      // From here on the payload is being frozen. An upload that completes
      // after this snapshot cannot be attached to the post, so the editor
      // turns it into a persistent saved-to-Files notice instead.
      setSubmissionPending(true);
      const posts = await buildPosts(type);
      // buildPosts can await provider work, so re-check before the payload is
      // used for validation or sent with whatever media has been attached.
      if (blockIfPendingOperation()) {
        setSubmissionPending(false);
        return;
      }
      if (type === 'schedule' || type === 'now') {
        const preflightResult = await runPreflight({
          type,
          posts,
          date: effectiveDate.utc().format('YYYY-MM-DDTHH:mm:ss'),
        });
        if (preflightResult?.blocking.length) {
          setPreflightExpanded(true);
          setLoading(false);
          setSubmissionPending(false);
          return;
        }
        // Preflight is another network round-trip: an upload might have started
        // while it was in flight. Stop before the validation request too.
        if (blockIfPendingOperation()) {
          setSubmissionPending(false);
          return;
        }
      }

      const integrationById = (id: string) =>
        selectedIntegrations.find((p) => p.integration.id === id);
      const platformForValidation = (item: any) => {
        const integration = integrationById(item.id)?.integration;
        return getChannelPlatformName(integration?.identifier ? integration : item);
      };

      if (!dummy) {
        const validRes = await fetch('/posts/valid', {
          method: 'POST',
          body: JSON.stringify({ type, posts }),
        });
        if (!validRes.ok) {
          toaster.show(
            (await validRes.json().catch(() => null))?.message ||
              t('failed_to_validate_post', 'Failed to validate your post'),
            'warning'
          );
          setLoading(false);
          setSubmissionPending(false);
          return;
        }
        const checkAllValid = await validRes.json();

        const focus = (id: string, where: 'fix' | 'preview') => {
          integrationById(id)?.ref?.current?.[where]?.();
        };

        const notEnoughChars = checkAllValid.filter((p: any) => p.emptyContent);

        for (const item of notEnoughChars) {
          toaster.show(
            `${platformForValidation(item)} (${item.name}):` +
              ' ' +
              t(
                'post_needs_content_or_image',
                'Your post should have at least one character or one image.'
              ),
            'warning'
          );
          setLoading(false);
          setSubmissionPending(false);
          focus(item.id, 'preview');
          return;
        }

        if (type !== 'draft') {
          for (const item of checkAllValid) {
            if (item.valid === false) {
              toaster.show(
                `${platformForValidation(item)} (${item.name}): ${
                  item.settingsError ||
                  t('please_fix_your_settings', 'Please fix your settings')
                }`,
                'warning'
              );
              // This can fail for the already-current tab (for example when the
              // background preflight aborted), so reveal the disclosure before
              // routing focus the same way the preflight Fix path does.
              setShowSettings(true);
              focus(item.id, 'fix');
              setLoading(false);
              setSubmissionPending(false);
              return;
            }

            if (item.errors !== true) {
              toaster.show(
                `${platformForValidation(item)} (${item.name}): ${
                  item.errors
                }`,
                'warning'
              );
              focus(item.id, 'preview');
              setLoading(false);
              setSubmissionPending(false);
              return;
            }

            if (item.tooLong) {
              toaster.show(
                t(
                  'post_name_identifier_too_long',
                  '{{name}} ({{identifier}}) post is too long, please fix it',
                  {
                    name: platformForValidation(item),
                    identifier: item.name,
                  }
                ),
                'warning'
              );
              focus(item.id, 'preview');
              setLoading(false);
              setSubmissionPending(false);
              return;
            }
          }
        }
      }

      // Validation is another network round-trip: an upload might have started
      // while it was in flight. This is the final guard before the payload is
      // sent (or handed to the caller as a set/output).
      if (blockIfPendingOperation()) {
        setSubmissionPending(false);
        return;
      }

      // The composer's short-link provider picker decides application; publish
      // still only rewrites foreign URLs, so this flag is intent, not presence.
      const shortLink = !dummy && shortLinkEnabled;

      const data = {
        // Settings → Templates stores this payload verbatim, so persist the
        // composer's shared/per-channel split in the same v2 format its own
        // "Save as Template" path writes. Without it, reopening the template
        // treats the effective per-channel values as a legacy template and
        // loses the shared draft.
        ...(addEditSets
          ? buildTemplatePayload({ posts, global, internal })
          : {}),
        type,
        ...(repeater ? { inter: repeater } : {}),
        tags,
        shortLink,
        brandId,
        ...(campaignId ? { campaignId } : {}),
        ...(!(
          type === 'draft' &&
          !dateUserPicked &&
          !props.dateExplicit &&
          !existingData?.posts?.[0]?.publishDate
        )
          ? { date: effectiveDate.utc().format('YYYY-MM-DDTHH:mm:ss') }
          : {}),
        posts,
      };

      if (dummy) {
        modal.openModal({
          title: '',
          children: <DummyCodeComponent code={data} />,
          classNames: {
            modal: 'w-[100%] bg-transparent text-textColor',
          },
          size: '100%',
          withCloseButton: false,
          closeOnEscape: true,
          closeOnClickOutside: true,
        });

        setLoading(false);
        setSubmissionPending(false);
      }

      if (!dummy) {
        if (addEditSets) {
          addEditSets(data);
          setSubmissionPending(false);
        } else {
          const url =
            campaignId && type === 'draft'
              ? `/campaigns/${campaignId}/drafts`
              : '/posts';
          if (!submitIdempotencyKey.current) {
            submitIdempotencyKey.current = makeId(20);
          }
          saveSent.current = true;
          const res = await fetch(url, {
            method: 'POST',
            body: JSON.stringify(data),
            headers: {
              'x-idempotency-key': submitIdempotencyKey.current,
            },
          });
          if (res.status === 409) {
            // The key already belongs to a create that finished or is still
            // running: a changed payload after a 502, a concurrent duplicate,
            // or a process that crashed mid-create. Retrying with the same key
            // would keep returning 409, so keep the loading lock and ask for a
            // refresh (the new submit gets a fresh key). Same treatment as an
            // ambiguous final save (#983).
            mutate();
            toaster.show(
              t(
                'we_are_experiencing_some_difficulty_try_to_refresh_the_page',
                'We are experiencing some difficulty, try to refresh the page'
              ),
              'warning'
            );
            setSubmissionPending(false);
            return;
          }
          if (!res.ok) {
            // 0.11: the shared fetch does not throw on 4xx/5xx — surface the
            // server message, keep the modal open, and clear loading so the
            // user can retry without losing their composed content. Keep the
            // idempotency key: the server may have created the post before the
            // error, and the retry must replay that result rather than duplicate.
            toaster.show(
              (await res.json().catch(() => null))?.message ||
                t('failed_to_save_post', 'Failed to save your post'),
              'warning'
            );
            setLoading(false);
            setSubmissionPending(false);
            return;
          }
          // Success is final for this submit → the next one is a new create.
          submitIdempotencyKey.current = null;
          submitGroup.current = null;
        }

        if (!addEditSets) {
          mutate();
          toaster.show(
            !existingData.integration
              ? t('added_successfully', 'Added successfully')
              : t('updated_successfully', 'Updated successfully')
          );
        }
        if (customClose) {
          // 3.8: keep the loading lock until customClose fires so the deferred
          // close can't re-enable the button and reopen a second submit window.
          setTimeout(() => {
            customClose();
          }, 2000);
          return;
        }

        if (!addEditSets) {
          // Close the composer modal only; closeAll() would tear down unrelated
          // dialogs stacked beneath it.
          modal.closeCurrent();
        }
      }
    },
    [
      repeater,
      tags,
      date,
      setDate,
      dateUserPicked,
      addEditSets,
      dummy,
      shortLinkEnabled,
      brandId,
      campaignId,
      customClose,
      existingData,
      fetch,
      modal,
      mutate,
      buildPosts,
      runInlinePreflight,
      runPreflight,
      selectedIntegrations,
      global,
      setShowSettings,
      internal,
      props.dateExplicit,
      hasPendingOperations,
      setSubmissionPending,
      t,
      toaster,
    ]
  );

  const schedule = useCallback(
    (type: SubmitType) => async () => {
      // The footer sits outside the channel picker, so a submit click must not
      // silently discard the picker's uncommitted draft and save the previous
      // selection. Ask the user to apply it with Done first.
      if (channelPickerOpen) {
        toaster.show(
          t(
            'apply_channel_changes_before_saving',
            'Select Done to apply your channel changes before saving'
          ),
          'warning'
        );
        return;
      }
      // 3.8: claim the loading lock at the very top so a second click during the
      // (network) preflight/getAllValues round-trip can't start a duplicate flow.
      setLoading(true);
      saveSent.current = false;
      try {
        await submit(type)();
      } catch {
        if (saveSent.current) {
          mutate();
          toaster.show(
            t(
              'we_are_experiencing_some_difficulty_try_to_refresh_the_page',
              'We are experiencing some difficulty, try to refresh the page'
            ),
            'warning'
          );
          return;
        }
        // The post request never started, so the payload is no longer frozen:
        // a later upload can still attach instead of being diverted to Files.
        setSubmissionPending(false);
        toaster.show(t('failed_to_save_post', 'Failed to save your post'), 'warning');
        setLoading(false);
      }
    },
    [channelPickerOpen, mutate, setSubmissionPending, submit, t, toaster]
  );

  const renderTags = useCallback(
    (key: string) => (
      <TagsComponent
        key={key}
        name="tags"
        label={t('tags', 'Tags')}
        initial={tags}
        onChange={(event) => {
          setTags(event.target.value);
        }}
        onTagColor={(color) => {
          // The tag's colour becomes the post colour — until the user
          // picks one themselves, after which theirs wins for good.
          if (colorUserToggled.current || !color) {
            return;
          }
          setGroupColor(color);
        }}
      />
    ),
    [setTags, t, tags]
  );

  const openTags = useCallback(() => {
    modal.openModal({
      title: t('tags', 'Tags'),
      children: <div className="min-w-[280px]">{renderTags('modal-tags')}</div>,
    });
  }, [modal, renderTags, t]);

  const openColorPicker = useCallback(() => {
    modal.openModal({
      title: t('post_color', 'Post color'),
      withCloseButton: true,
      // Close only this picker on apply — closeAll() would close the composer
      // too and discard the post.
      children: (close) => (
        <ColorPick
          initial={groupColor}
          onApply={(color) => {
            colorUserToggled.current = true;
            setGroupColor(color);
            close();
          }}
        />
      ),
    });
  }, [groupColor, modal, t]);

  const openRepeat = useCallback(() => {
    modal.openModal({
      title: t('repeat', 'Repeat'),
      children: (close) => (
        <div className="min-w-[280px]">
          <RepeatComponent
            repeat={repeater}
            onChange={(value) => {
              setRepeater(value);
              close();
            }}
          />
        </div>
      ),
    });
  }, [modal, repeater, setRepeater, t]);

  return (
    <div className={clsx('w-full h-full flex-1 flex relative', props.padding ?? 'p-[8px] lg:p-[40px] lg:custom:p-[8px]')}>
      <div className="flex flex-1 bg-newBgColorInner rounded-[20px] flex-col overflow-hidden">
        <div className="lg:hidden flex items-center justify-center p-[8px] border-b border-newBorder bg-newBgColor">
          <div className="flex bg-newBgColorInner border border-newBorder rounded-[8px] overflow-hidden">
            <button
              type="button"
              onClick={() => setMobileTab('compose')}
              className={clsx(
                'px-[16px] py-[6px] text-[13px] font-[500] transition-colors',
                mobileTab === 'compose'
                  ? 'bg-btnPrimary text-white'
                  : 'text-textColor hover:bg-boxHover'
              )}
            >
              {t('compose_post', 'Compose Post')}
            </button>
            <button
              type="button"
              onClick={() => setMobileTab('preview')}
              className={clsx(
                'px-[16px] py-[6px] text-[13px] font-[500] transition-colors',
                mobileTab === 'preview'
                  ? 'bg-btnPrimary text-white'
                  : 'text-textColor hover:bg-boxHover'
              )}
            >
              {t('preview', 'Preview')}
            </button>
          </div>
        </div>
        <div className="flex-1 flex flex-col lg:flex-row min-h-0">
          <div
            className={clsx(
              'flex flex-col flex-1 border-b lg:border-b-0 lg:border-e border-newBorder min-h-0',
              mobileTab === 'preview' ? 'hidden lg:flex' : 'flex'
            )}
          >
            <div className="bg-newBgColor h-[65px] lg:custom:h-[44px] shrink-0 lg:rounded-s-[20px] rounded-b-none! hidden lg:flex items-center gap-[12px] px-[20px] text-[20px] font-[600]">
              {existingData?.integration
                ? t('edit_post', 'Edit post')
                : t('create_post_title', 'Create post')}
              <CreationMethodBadge
                creationMethod={existingData?.posts?.[0]?.creationMethod}
                size="sm"
              />
            </div>
            <div className="flex-1 flex flex-col gap-[16px] min-h-0">
              <div className="flex-1 relative">
                <div
                  id="social-content"
                  ref={socialContentRef}
                  className="gap-[12px] md:gap-[32px] lg:custom:gap-[8px] flex flex-col pe-[8px] pt-[12px] md:pt-[20px] lg:custom:pt-[12px] ps-[20px] lg:custom:ps-[12px] absolute top-0 left-0 w-full h-full overflow-x-hidden overflow-y-scroll scrollbar scrollbar-thumb-newColColor scrollbar-track-newBgColorInner"
                >
                  {/* Two groups, reordered below 2xl: the destination pickers
                      (channels + brand) sit on their own full-width row below
                      the actions, which is the only way three pills and two
                      buttons fit without wrapping mid-group. At lg–xl widths the
                      shared row squeezes this group (min-w-0) until the
                      shrink-proof "Select Channels" pill paints over the brand
                      pill, so the swap holds until 2xl, where the row is wide
                      enough for both groups side by side. */}
                  <div className="flex w-full items-center gap-[8px] flex-wrap lg:custom:flex-nowrap">
                    <div className="order-2 2xl:order-1 w-full 2xl:w-auto 2xl:flex-1 flex items-center gap-[8px] min-w-0 lg:custom:order-1 lg:custom:w-auto lg:custom:flex-1">
                      <div
                        className="flex min-w-0"
                        data-tour={
                          existingData.integration
                            ? 'create-post-channels'
                            : undefined
                        }
                      >
                        {existingData.integration && (
                          <PicksSocialsComponent toolTip={true} />
                        )}
                      </div>
                      {!dummy && <BrandPicker openDirection="down" />}
                    </div>
                    <div className="order-1 2xl:order-2 flex items-center gap-[8px] flex-wrap lg:custom:order-2 lg:custom:flex-nowrap">
                    {!dummy && !addEditSets && (
                      <button
                        type="button"
                        onClick={() =>
                          modal.openModal({
                            title: t('templates_and_drafts', 'Templates & drafts'),
                            // Applying a template/signature closes only the
                            // library — the composer must stay open with its
                            // content. Loading a draft navigates to it, so that
                            // one also closes this composer when it is
                            // modal-mounted (no-op on the route composer).
                            children: (close) => (
                              <ComposerLibraryModal
                                templateFallbackPosts={templateFallbackPosts}
                                onLoadDraft={(group) => {
                                  if (props.onLoadDraft) {
                                    props.onLoadDraft(group);
                                  } else {
                                    router.push(`/posts/post/${group}`);
                                  }
                                  modal.closeCurrent();
                                }}
                                onClose={close}
                              />
                            ),
                          })
                        }
                        className="border border-newTableBorder bg-btnSimple text-textColor rounded-[8px] px-[12px] lg:px-[16px] h-[36px] lg:h-[44px] text-[13px] lg:text-[15px] font-[500] hover:bg-boxHover"
                      >
                        {t('templates_and_drafts', 'Templates & drafts')}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        // B4: no active AI provider → guide instead of a silent
                        // no-op (CopilotKit must not mount without one).
                        if (!aiActive) {
                          toaster.show(
                            t(
                              'connect_ai_provider_for_assistant',
                              'Connect an AI provider in Settings to use the assistant'
                            ),
                            'warning'
                          );
                          return;
                        }
                        setAssistantOpen(true);
                      }}
                      aria-label={t('your_assistant', 'Your Assistant')}
                      data-tooltip-id="tooltip"
                      data-tooltip-content={t('your_assistant', 'Your Assistant')}
                      className="border border-newTableBorder bg-btnSimple text-textColor rounded-[8px] px-[12px] lg:px-[16px] h-[36px] lg:h-[44px] flex items-center gap-[6px] text-[13px] lg:text-[15px] font-[500] hover:bg-boxHover"
                    >
                      <svg
                        width="18"
                        height="18"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="text-btnPrimaryAccent"
                      >
                        <path d="M12 3l1.9 4.6L18.5 9.5 13.9 11.4 12 16l-1.9-4.6L5.5 9.5l4.6-1.9L12 3Z" />
                        <path d="M19 15l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7.7-1.8Z" />
                      </svg>
                      <span className="hidden sm:inline lg:custom:hidden">
                        {t('assistant', 'Assistant')}
                      </span>
                    </button>
                    </div>
                  </div>
                  <div className="flex flex-1 gap-[6px] flex-col">
                    <div
                      className="relative"
                      data-tour={
                        existingData.integration
                          ? undefined
                          : 'create-post-channels'
                      }
                    >
                      {!existingData.integration && (
                        <>
                          <SelectCurrent
                            onEditChannels={() =>
                              handleChannelPickerOpenChange(true)
                            }
                          />
                          <PicksSocialsComponent
                            toolTip={true}
                            open={channelPickerOpen}
                            onOpenChange={handleChannelPickerOpenChange}
                            hideTrigger
                            forcePanel
                          />
                        </>
                      )}
                    </div>
                    <div
                      data-tour="create-post-editor"
                      // fit-content, not 0: the editor must never be shorter than
                      // its own content, or the toolbar, thread button and the
                      // "Before you post" panel below draw on top of each other
                      // when the column runs short. The column scrolls instead.
                      className="flex-1 flex min-h-fit"
                    >
                      <EditorWrapper totalPosts={1} value="" />
                    </div>
                    {current === 'global' && invalidIntegrations.length > 0 && (
                      <section
                        aria-label={t(
                          'channels_needing_details',
                          'Channels needing details'
                        )}
                        className="flex flex-col gap-[8px] rounded-[12px] border border-newTableBorder bg-newSettings p-[12px]"
                      >
                        <h2 className="text-[14px] font-[600] text-textColor">
                          {t(
                            'channels_needing_details',
                            'Channels needing details'
                          )}
                        </h2>
                        {invalidIntegrations.map(({ integration }) => {
                          const count =
                            providerValidation[integration.id]?.errors.length || 1;
                          const platform = getChannelPlatformName(integration);
                          return (
                            <Button
                              key={integration.id}
                              secondary
                              className="w-full justify-start px-[12px]"
                              innerClassName="justify-start gap-[10px]"
                              onClick={() => setCurrent(integration.id)}
                            >
                              <span aria-hidden="true" className="flex shrink-0">
                                <PlatformIcon
                                  identifier={integration.identifier}
                                  name={platform}
                                  size={20}
                                  rounded
                                />
                              </span>
                              <span>
                                {t(
                                  'platform_needs_details',
                                  '{{platform}} needs {{count}} details',
                                  { platform, count }
                                )}
                              </span>
                            </Button>
                          );
                        })}
                      </section>
                    )}
                    {preflightData && (
                      <PreflightPanel
                        data={preflightData}
                        expanded={preflightExpanded}
                        onToggle={() => setPreflightExpanded((value) => !value)}
                        onFix={fixPreflightFinding}
                      />
                    )}
                    <div
                      className={clsx(
                        'flex-1 flex flex-col rounded-[12px] gap-[12px] overflow-hidden bg-newSettings',
                        current === 'global' && 'hidden'
                      )}
                    >
                      <button
                        type="button"
                        aria-expanded={showSettings}
                        aria-controls="social-settings"
                        onClick={() => setShowSettings(!showSettings)}
                        className={clsx(
                          'bg-newSettings text-textColor border border-newTableBorder rounded-[12px] flex items-center gap-[8px] cursor-pointer p-[12px] text-start',
                          showSettings ? 'rounded-b-none!' : ''
                        )}
                      >
                        <div className="flex-1 text-[14px] font-[600]">
                          {currentIntegrationText}
                        </div>
                        <div>
                          <ChevronDownIcon
                            rotated={showSettings}
                            className="text-newTableText"
                          />
                        </div>
                      </button>
                      <div
                        className={clsx(
                          !showSettings ? 'hidden' : 'flex-1',
                          'text-[14px] text-textColor font-[500] relative'
                        )}
                      >
                        <div className="flex flex-col gap-[12px] text-[14px] text-textColor">
                          <div
                            id="social-settings"
                            className="flex flex-col gap-[12px] text-[14px] text-textColor"
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div
            data-tour="create-post-preview"
            className={clsx(
              // flex-1 is load-bearing on mobile: the parent switches to
              // flex-col there, so height becomes the main axis and without a
              // grow factor this column collapsed to 0px — the preview rendered
              // as a 40px sliver of padding. Desktop keeps the fixed 580px.
              'w-full lg:w-[580px] flex-1 lg:flex-none flex flex-col min-h-0',
              mobileTab === 'compose' ? 'hidden lg:flex' : 'flex'
            )}
          >
            <div className="bg-newBgColor h-[65px] lg:custom:h-[44px] shrink-0 lg:rounded-e-[20px] rounded-b-none! hidden lg:flex items-center px-[20px] text-[20px] font-[600]">
              <div className="flex-1">{t('post_preview', 'Post preview')}</div>
            </div>
            <div className="flex-1 relative min-h-0">
              <Scrollable
                scrollClasses="pe-[20px]!"
                className="absolute top-0 p-[20px] pe-[8px] left-0 w-full h-full overflow-x-hidden overflow-y-scroll scrollbar scrollbar-thumb-newColColor scrollbar-track-newBgColorInner"
              >
                <ShowAllProviders ref={ref} />
              </Scrollable>
            </div>
          </div>
        </div>
        <div
          data-composer-footer
          className={clsx(
            // Keep the desktop footer on one row; secondary options move to
            // More when width or height is constrained. When the row still
            // does not fit (editing adds Delete Post), the publish controls
            // wrap to a second row instead of being overlapped.
            'select-none h-auto lg:min-h-[84px] lg:custom:min-h-[56px] py-[10px] lg:py-[20px] lg:custom:py-[6px] shrink-0 border-t border-newBorder flex-col lg:flex-row lg:flex-wrap items-start lg:items-center gap-[8px] lg:gap-x-0 lg:gap-y-[8px]',
            // Preview is a preview: no fields, no actions.
            mobileTab === 'preview' ? 'hidden lg:flex' : 'flex'
          )}
        >
          <div className="flex-1 flex ps-[20px] lg:custom:ps-[12px] gap-[8px] flex-wrap lg:flex-nowrap min-w-0 lg:min-w-max">
            {!dummy && (
              <div className="lg:maxMedia:hidden lg:custom:hidden">
                {renderTags('inline-tags')}
              </div>
            )}
            {!dummy && (
              <button
                type="button"
                aria-label={t('color_on_the_calendar', 'Color on the calendar')}
                onClick={() =>
                  modal.openModal({
                    title: t('color_on_the_calendar', 'Color on the calendar'),
                    withCloseButton: true,
                    // Self-close on apply so the composer (and the post) stay.
                    children: (close) => (
                      <ColorPick
                        initial={groupColor}
                        onApply={(color) => {
                          colorUserToggled.current = true;
                          setGroupColor(color);
                          close();
                        }}
                      />
                    ),
                  })
                }
                className="border rounded-[8px] border-newTextColor/10 h-[36px] lg:h-[44px] px-[12px] lg:px-[16px] flex items-center gap-[8px] text-[13px] lg:text-[15px] font-[600] text-textColor select-none lg:maxMedia:hidden lg:custom:hidden"
              >
                <span
                  className="w-[16px] h-[16px] rounded-full border border-newTableBorder"
                  style={{ backgroundColor: groupColor || DEFAULT_POST_COLOR }}
                />
                {t('color_on_the_calendar', 'Color on the calendar')}
              </button>
            )}
            {!dummy && (
              <div className="lg:maxMedia:hidden lg:custom:hidden">
                <RepeatComponent repeat={repeater} onChange={setRepeater} />
              </div>
            )}
            {!dummy && (
              <KebabMenu
                ariaLabel={t('more', 'More')}
                align="left"
                openDirection="up"
                width={200}
                trigger={
                  <span className="flex items-center gap-[8px]">
                    {t('more', 'More')}
                    <DropdownArrowSmallIcon />
                  </span>
                }
                triggerClassName="border rounded-[8px] border-newTextColor/10 h-[36px] lg:h-[44px] px-[12px] lg:px-[16px] text-[13px] lg:text-[15px] font-[600] text-textColor select-none hover:bg-boxHover"
                className="hidden lg:maxMedia:block lg:custom:block"
                items={[
                  { label: t('tags', 'Tags'), onClick: openTags },
                  { label: t('post_color', 'Post color'), onClick: openColorPicker },
                  {
                    label: t('repeat', 'Repeat'),
                    onClick: openRepeat,
                  },
                ]}
              />
            )}
            {/* Nothing to shorten without a link — including the "connect a
                provider" call-to-action, which otherwise advertises a feature
                this post can't use. */}
            {!dummy && !addEditSets && contentHasLink && (
              <ShortlinkPicker
                enabled={shortLinkEnabled}
                onChange={(v) => {
                  shortlinkUserToggled.current = true;
                  setShortLinkEnabled(v);
                }}
              />
            )}
          </div>
          <div
            data-tour="create-post-schedule"
            className="pe-[20px] lg:custom:pe-[12px] lg:ps-[8px] lg:ms-auto flex items-center justify-start lg:justify-end gap-[8px] flex-wrap lg:flex-nowrap w-full lg:w-auto"
          >
            {(existingData?.group || existingData?.integration) && (
              <button
                onClick={deletePost}
                className="cursor-pointer flex text-[#FF3F3F] gap-[8px] items-center text-[13px] lg:text-[15px] font-[600]"
              >
                <div>
                  <TrashIcon />
                </div>
                <div>{t('delete_post', 'Delete post')}</div>
              </button>
            )}
            {!addEditSets && !dummy && (
              <OverflowTabs
                items={[
                  { key: 'now', label: t('post_now', 'Post now') },
                  { key: 'schedule', label: t('schedule', 'Schedule') },
                ]}
                activeKey={submitMode}
                onSelect={(key) => setSubmitMode(key as 'now' | 'schedule')}
                variant="pill"
                semantics="toolbar"
                ariaLabel={t('publish_mode', 'Publish mode')}
                listAriaLabel={t('publish_mode', 'Publish mode')}
              />
            )}
            {(dummy || addEditSets || submitMode === 'schedule') && (
              <DatePicker
                onChange={pickDate}
                date={date}
                timezone={props.timezone}
                showNoDate={
                  !!existingData.group &&
                  !existingData.posts?.[0]?.publishDate &&
                  !dateUserPicked
                }
              />
            )}
            {!addEditSets && !dummy && submitMode === 'schedule' && (
              <BestTimePicker
                integrationIds={selectedIntegrationIds}
                onSelect={pickDate}
                disabled={loading || locked}
                timezone={props.timezone}
              />
            )}
            {!addEditSets && !dummy && (
              <>
                <Button
                  secondary
                  data-composer-submit
                  disabled={loading || locked}
                  onClick={schedule('draft')}
                  className="h-[36px] lg:h-[44px] px-[12px] lg:px-[16px] text-[13px] lg:text-[15px]"
                >
                  {t('save_draft', 'Save draft')}
                </Button>
                {selectedIntegrations.length > 0 && !loading && !locked && (
                  <KebabMenu
                    ariaLabel={t('more_save_options', 'More save options')}
                    size={36}
                    items={[
                      {
                        label: t('save_as_template', 'Save as Template'),
                        onClick: () => void saveAsTemplate(),
                      },
                    ]}
                  />
                )}
              </>
            )}
            {addEditSets && (
              <button
                data-composer-submit
                className="text-white text-[15px] font-[600] min-w-[180px] btnSub disabled:cursor-not-allowed disabled:opacity-80 outline-hidden gap-[8px] flex justify-center items-center h-[44px] rounded-[8px] bg-[#2B5CD3] ps-[20px] pe-[16px]"
                disabled={
                  selectedIntegrations.length === 0 || loading || locked
                }
                onClick={schedule('draft')}
              >
                Save Set
              </button>
            )}
            {!addEditSets && (
              <Button
                data-testid="composer-primary-action"
                data-composer-submit
                loading={loading}
                disabled={
                  selectedIntegrations.length === 0 || loading || locked
                }
                onClick={schedule(dummy ? 'schedule' : submitMode)}
                className="w-full lg:w-auto lg:min-w-[160px] h-[38px] lg:h-[44px] px-[16px] text-[13px] lg:text-[15px] font-[600]"
              >
                {selectedIntegrations.length === 0
                  ? t('select_a_channel', 'Select a channel')
                  : dummy
                  ? t('create_output', 'Create output')
                  : submitMode === 'now'
                  ? t('post_now', 'Post now')
                  : editingScheduledPost
                  ? t('update', 'Update')
                  : t('schedule_post', 'Schedule post')}
              </Button>
            )}
          </div>
        </div>
      </div>
      {aiActive &&
        assistantOpen &&
        createPortal(
          <div className="fixed inset-0 z-300 flex items-center justify-center p-[16px]">
            <div
              className="absolute inset-0 bg-black/50 backdrop-blur-xs"
              onClick={() => setAssistantOpen(false)}
            />
            <div className="relative w-[600px] max-w-full h-[80vh] max-h-[720px] bg-newBgColorInner border border-newBorder rounded-[16px] shadow-xl flex flex-col overflow-hidden">
              <div className="h-[52px] shrink-0 border-b border-newBorder flex items-center justify-between px-[16px]">
                <div className="flex items-center gap-[8px] text-[16px] font-[600] text-textColor">
                  <svg
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="text-btnPrimaryAccent"
                  >
                    <path d="M12 3l1.9 4.6L18.5 9.5 13.9 11.4 12 16l-1.9-4.6L5.5 9.5l4.6-1.9L12 3Z" />
                    <path d="M19 15l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7.7-1.8Z" />
                  </svg>
                  {t('your_assistant', 'Your Assistant')}
                </div>
                <button
                  type="button"
                  onClick={() => setAssistantOpen(false)}
                  aria-label={t('close', 'Close')}
                  className="w-[32px] h-[32px] rounded-[8px] flex items-center justify-center hover:bg-boxHover text-textColor"
                >
                  <svg
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                  >
                    <path d="M6 6l12 12M18 6L6 18" />
                  </svg>
                </button>
              </div>
              <div
                className="flex-1 min-h-0"
                style={
                  {
                    '--copilot-kit-primary-color': 'var(--new-btn-text)',
                    '--copilot-kit-background-color': 'var(--new-bg-color)',
                  } as React.CSSProperties
                }
              >
                <CopilotChat
                  className="h-full"
                  Input={AssistantInput}
                  instructions={`
You are an assistant that helps the user refine and schedule social media posts.
Use the setPosts action with the complete ordered array of post content strings when applying requested text changes. Keep unrelated post content unchanged.

"Current content of posts" contains post text in order. "Attached media metadata for each post" contains the matching 1-based postNumber and its attached media. Use available file names, media types, dimensions, duration, alt text, descriptions, source design names, and post text to inform your suggestions. Never claim that you have watched a video, listened to audio, or seen on-screen text or pixels.

When responding to a request about a post with an attached video, start your first response with one sentence that names the video file and says that you cannot watch or listen to it and are working from its available file name, description or alt text, and post text. Only after that sentence should you propose captions or other changes. The video limitation sentence applies even when the post text is empty.

When a post has an attached image with alt text, ground the caption you propose in that alt text.
`}
                  labels={{
                    title: t('your_assistant', 'Your Assistant'),
                    initial: t(
                      'assistant_initial_message',
                      'Hi! I can help you to refine your social media posts.'
                    ),
                  }}
                />
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};

const Scrollable: FC<{
  className: string;
  scrollClasses: string;
  children: ReactNode;
}> = ({ className, scrollClasses, children }) => {
  const ref = useRef(undefined);
  const hasScroll = useHasScroll(ref);
  return (
    <div className={clsx(className, hasScroll && scrollClasses)} ref={ref}>
      {children}
    </div>
  );
};
