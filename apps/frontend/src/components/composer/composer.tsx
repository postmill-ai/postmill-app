'use client';
import 'reflect-metadata';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { FC, useEffect, useLayoutEffect, useRef, useState } from 'react';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { LoadingComponent } from '@postmill-ai/frontend/components/layout/loading';
import { makeId } from '@postmill-ai/nestjs-libraries/services/make.is';
import { ManageModal } from '@postmill-ai/frontend/components/composer/manage.modal';
import { ComposerProps } from '@postmill-ai/frontend/components/composer/composer.types';
import {
  parsePostSettings,
  resolveTemplateContent,
  type TemplateValue,
} from '@postmill-ai/frontend/components/composer/template.content';
import { useShallow } from 'zustand/react/shallow';
import { useExistingData } from '@postmill-ai/frontend/components/launches/helpers/use.existing.data';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import { useRouter } from 'next/navigation';

export type { ComposerProps, AddEditModalProps } from '@postmill-ai/frontend/components/composer/composer.types';

// Auto-add signatures for a brand-new post. Kept as its own SWR hook (one hook per
// resource) so the component body stays declarative. Never throws — a failure still
// resolves (to `[]`) so the new-post composer seeds empty instead of hanging.
const useAutoSignatures = (isNewPost: boolean) => {
  const fetch = useFetch();
  return useSWR(
    isNewPost ? 'signatures-auto' : null,
    async () => {
      try {
        const res = await fetch('/signatures/auto');
        if (!res.ok) return [];
        return await res.json();
      } catch {
        return [];
      }
    },
    { revalidateOnFocus: false, revalidateOnReconnect: false }
  );
};

// A group edit returns every channel's thread as a flat list: roots first,
// then their children. Group by the thread root's integration so each channel
// is seeded with its own content. Keying on the root id instead would split a
// flat thread (the agent's manual composer supplies every post without a
// parent) into one "channel" per post, and the toggle-style channel selector
// would remove the same integration on the second add.
const groupPostsByChannel = (posts: any[]) => {
  const byId = new Map<string, any>((posts || []).map((post) => [post.id, post]));
  const rootOf = (post: any): any => {
    let current = post;
    const seen = new Set<string>();
    while (
      current?.parentPostId &&
      byId.has(current.parentPostId) &&
      !seen.has(current.id)
    ) {
      seen.add(current.id);
      current = byId.get(current.parentPostId);
    }
    return current;
  };
  const channels = new Map<string, { root: any; thread: any[] }>();
  for (const post of posts || []) {
    const root = rootOf(post);
    const integrationId = root?.integration?.id || post?.integration?.id;
    const key = integrationId || root?.id;
    if (!key) {
      continue;
    }
    let channel = channels.get(key);
    if (!channel) {
      channel = { root, thread: [] };
      channels.set(key, channel);
    }
    channel.thread.push(post);
  }
  return [...channels.values()];
};

const toInternalValue = (post: any) => ({
  delay: post.delay,
  content:
    post.content.indexOf('<p>') > -1
      ? post.content
      : post.content
          .split('\n')
          .map((line: string) => `<p>${line}</p>`)
          .join(''),
  id: post.id,
  key: makeId(10),
  // @ts-ignore
  media: post.image as any[],
});

// The single post-composer entry point. It unifies the two former thin wrappers
// (route `PostComposer` + modal `AddEditModal`) into one component: a 3-layer
// store initializer that renders `ManageModal`. Every surface that composes a
// post mounts <Composer/> — /posts/post, agent chat, Settings → Content → Sets,
// campaign planning, the calendar edit modal, standalone modal, and the media-tool
// "send to composer" handoffs.
type ComposerInstanceProps = ComposerProps & {
  composerInstanceId: string;
  instanceActive: boolean;
};

export const Composer: FC<ComposerProps> = (props) => {
  const existingData = useExistingData();
  const [composerInstanceId] = useState(() => makeId(10));
  const activeComposerInstanceId = useLaunchStore(
    (state) => state.activeComposerInstanceId
  );
  const hasSuspendedSession = useLaunchStore(
    (state) => !!state.composerInstanceSessions[composerInstanceId]
  );
  useLayoutEffect(() => {
    const state = useLaunchStore.getState();
    state.claimComposerInstance(composerInstanceId);
    return () => state.releaseComposerInstance(composerInstanceId);
  }, [composerInstanceId]);
  useLayoutEffect(() => {
    if (activeComposerInstanceId !== composerInstanceId) return;
    const state = useLaunchStore.getState();
    if (state.seededGroup?.instanceId !== composerInstanceId) {
      state.reset({ instanceId: composerInstanceId, preserveContext: true });
    }
    state.setAllIntegrations(props.allIntegrations || []);
  }, [activeComposerInstanceId, composerInstanceId, props.allIntegrations]);
  const { setAllIntegrations, setDate, setIsCreateSet, setDummy } =
    useLaunchStore(
      useShallow((state) => ({
        setAllIntegrations: state.setAllIntegrations,
        setDate: state.setDate,
        setIsCreateSet: state.setIsCreateSet,
        setDummy: state.setDummy,
      }))
    );

  const dateContext = useRef<{
    group?: string;
    dateValue?: number;
  } | null>(null);
  const ownershipSuspended = useRef(false);
  const hasOwnedStore = useRef(false);

  useEffect(() => {
    if (activeComposerInstanceId !== composerInstanceId) {
      if (hasOwnedStore.current) ownershipSuspended.current = true;
      return;
    }
    const restoredSession = hasOwnedStore.current && ownershipSuspended.current;
    hasOwnedStore.current = true;
    ownershipSuspended.current = false;
    const dateValue = props.date?.valueOf();
    const previousDateContext = dateContext.current;
    const dateContextChanged =
      !previousDateContext ||
      previousDateContext.group !== existingData.group ||
      previousDateContext.dateValue !== dateValue;
    dateContext.current = { group: existingData.group, dateValue };
    setDummy(!!props.dummy);
    const state = useLaunchStore.getState();
    if (!state.dateUserPicked || dateContextChanged) {
      if (dateContextChanged) state.setDateUserPicked(false);
      setDate(props.date || newDayjs(undefined, props.timezone));
    }
    setAllIntegrations(props.allIntegrations || []);
    setIsCreateSet(!!props.addEditSets);
    if (!restoredSession) {
      useLaunchStore.getState().setBrandId(props.brandId ?? null);
      useLaunchStore.getState().setCampaignId(props.campaignId ?? null);
    }
  }, [
    props.dummy,
    props.date,
    props.timezone,
    existingData.group,
    props.brandId,
    props.campaignId,
    props.allIntegrations,
    props.addEditSets,
    setDummy,
    setDate,
    setAllIntegrations,
    setIsCreateSet,
    activeComposerInstanceId,
    composerInstanceId,
  ]);

  useEffect(
    () => () => {
      // Campaign/brand context is caller-owned and must survive group navigation.
      const state = useLaunchStore.getState();
      if (
        state.activeComposerInstanceId !== null &&
        state.activeComposerInstanceId !== composerInstanceId
      ) {
        return;
      }
      state.setCampaignId(null);
      state.setBrandId(null);
    },
    [composerInstanceId]
  );

  const instanceActive = activeComposerInstanceId === composerInstanceId;
  if (!instanceActive && !hasSuspendedSession) {
    return <LoadingComponent />;
  }
  return (
    <div style={{ display: instanceActive ? 'contents' : 'none' }}>
      <ComposerInner
        {...props}
        composerInstanceId={composerInstanceId}
        instanceActive={instanceActive}
      />
    </div>
  );
};

const ComposerInner: FC<ComposerInstanceProps> = (props) => {
  const existingData = useExistingData();
  const {
    addOrRemoveSelectedIntegration,
    addInternalValue,
    addRemoveInternal,
    setInternalValue,
    selectedIntegrations,
    integrations,
    seededGroup,
    setSeededGroup,
    reset,
    setCurrent,
  } = useLaunchStore(
    useShallow((state) => ({
      integrations: state.integrations,
      selectedIntegrations: state.selectedIntegrations,
      seededGroup: state.seededGroup,
      setSeededGroup: state.setSeededGroup,
      reset: state.reset,
      addOrRemoveSelectedIntegration: state.addOrRemoveSelectedIntegration,
      addInternalValue: state.addInternalValue,
      addRemoveInternal: state.addRemoveInternal,
      setInternalValue: state.setInternalValue,
      setCurrent: state.setCurrent,
    }))
  );
  const previousIntegration = useRef(existingData.integration);

  useEffect(
    () => () => reset({ instanceId: props.composerInstanceId }),
    [reset, props.composerInstanceId]
  );

  // A child effect runs before its parent (React 19), so wait for the parent's
  // integration seed and finish selecting channels before mounting ManageModal.
  // Keying the seed to the group remounts the modal with the new post's state.
  useEffect(() => {
    if (!props.instanceActive) return;
    const sameGroup =
      !!seededGroup &&
      seededGroup.group === existingData.group &&
      seededGroup.instanceId === props.composerInstanceId;
    const integrationChanged =
      previousIntegration.current !== existingData.integration;
    if (sameGroup && !integrationChanged) return;
    const currentIntegrations = useLaunchStore.getState().integrations;
    if (
      props.integrations.some(
        ({ id }) =>
          !currentIntegrations.some((integration) => integration.id === id)
      )
    ) {
      return;
    }
    const selectedChannels = (props.selectedChannels || []).filter((id) =>
      currentIntegrations.some((integration) => integration.id === id)
    );
    previousIntegration.current = existingData.integration;
    const preservedSettings = new Map<string, any>();
    if (sameGroup && integrationChanged) {
      for (const selected of selectedIntegrations) {
        preservedSettings.set(
          selected.integration.id,
          selected.ref?.current?.getValues?.().settings ?? selected.settings
        );
      }
      useLaunchStore.getState().setSelectedIntegrations([]);
    }

    if (props?.set?.posts?.length) {
      for (const post of props?.set?.posts) {
        if (post.integration) {
          const integration = currentIntegrations.find(
            (i) => i.id === post.integration.id
          );
          if (integration) {
            addOrRemoveSelectedIntegration(
              integration,
              preservedSettings.get(integration.id) ?? post.settings
            );
          }
        }
      }

      // Templates store the shared draft and per-channel overrides separately.
      // Restore each saved override so a customized channel's caption, thread,
      // delays and media never fall back to (or become) the shared draft.
      const plan = resolveTemplateContent(JSON.stringify(props.set));
      const selectedIds = new Set(
        useLaunchStore
          .getState()
          .selectedIntegrations.map((item) => item.integration.id)
      );
      for (const entry of plan.internal) {
        if (!selectedIds.has(entry.integrationId)) continue;
        addRemoveInternal(entry.integrationId);
        setInternalValue(entry.integrationId, entry.values);
      }
    }

    // A disconnected stored channel is recovered as channel-less global
    // content. Do not seed the other connected channels of its group, or the
    // non-empty selection would skip the recovery save path.
    const isDisconnectedRecovery =
      !!existingData.integration &&
      !(props.integrations || []).some(
        (integration) => integration.id === existingData.integration
      );
    const loadedChannels = isDisconnectedRecovery
      ? []
      : groupPostsByChannel(existingData.posts || []).filter(
          ({ root }) =>
            root?.integration?.id &&
            props.integrations?.some((i) => i.id === root.integration.id)
        );

    if (loadedChannels.length) {
      for (const { root, thread } of loadedChannels) {
        const integrationId = root.integration.id;
        const integration = currentIntegrations.find((i) => i.id === integrationId);
        if (!integration) {
          continue;
        }
        addOrRemoveSelectedIntegration(
          integration,
          preservedSettings.get(integrationId) ??
            parsePostSettings(root.settings, existingData.settings)
        );
        if (
          !useLaunchStore
            .getState()
            .internal.some((item) => item.integration.id === integrationId)
        ) {
          addInternalValue(0, integrationId, thread.map(toInternalValue));
        }
      }
      const focused = loadedChannels.some(
        ({ root }) => root.integration.id === props.focusedChannel
      )
        ? props.focusedChannel
        : existingData.integration;
      if (focused) {
        setCurrent(focused);
      }
    } else if (existingData.integration && !isDisconnectedRecovery) {
      // Older payloads may not carry per-root integrations; keep the
      // single-channel fallback for them.
      const integration = currentIntegrations.find(
        (i) => i.id === existingData.integration
      );
      if (integration) {
        addOrRemoveSelectedIntegration(
          integration,
          preservedSettings.get(existingData.integration) ?? existingData.settings
        );
        if (
          !useLaunchStore
            .getState()
            .internal.some(
              (item) => item.integration.id === existingData.integration
            )
        ) {
          addInternalValue(
            0,
            existingData.integration,
            existingData.posts.map(toInternalValue)
          );
        }
        setCurrent(existingData.integration);
      }
    }

    if (selectedChannels.length) {
      for (const channel of selectedChannels) {
        const integration = currentIntegrations.find((i) => i.id === channel);
        if (integration) {
          addOrRemoveSelectedIntegration(
            integration,
            preservedSettings.get(integration.id) ?? {}
          );
        }
      }
    }

    setSeededGroup(existingData.group, props.composerInstanceId);
  }, [
    integrations,
    selectedIntegrations,
    seededGroup,
    setSeededGroup,
    props.instanceActive,
    props.composerInstanceId,
    props.allIntegrations,
    props.integrations,
    props.set,
    props.selectedChannels,
    props.focusedChannel,
    existingData.group,
    existingData.integration,
    existingData.posts,
    existingData.settings,
    addOrRemoveSelectedIntegration,
    addRemoveInternal,
    setInternalValue,
    addInternalValue,
    setCurrent,
  ]);

  if (
    props.instanceActive &&
    (!seededGroup ||
      seededGroup.group !== existingData.group ||
      seededGroup.instanceId !== props.composerInstanceId)
  ) {
    return null;
  }

  if (
    props.instanceActive &&
    existingData.integration &&
    selectedIntegrations.length === 0 &&
    props.integrations.some((item) => item.id === existingData.integration)
  ) {
    return null;
  }

  return <ComposerInnerInner {...props} />;
};

const ComposerInnerInner: FC<ComposerInstanceProps> = (props) => {
  const router = useRouter();
  const existingData = useExistingData();
  const fetch = useFetch();
  const {
    reset,
    addGlobalValue,
    global,
    setCurrent,
    internal,
    contentInitialized,
    setContentInitialized,
    setTags,
    setEditor,
    setRepeater,
  } = useLaunchStore(
    useShallow((state) => ({
      reset: state.reset,
      addGlobalValue: state.addGlobalValue,
      setCurrent: state.setCurrent,
      global: state.global,
      internal: state.internal,
      contentInitialized: state.contentInitialized,
      setContentInitialized: state.setContentInitialized,
      setTags: state.setTags,
      setEditor: state.setEditor,
      setRepeater: state.setRepeater,
    }))
  );

  // Auto-add signatures: a brand-new post is seeded with each auto-add
  // signature's content (and its logo/sticker), gated by channel scope. The
  // TipTap editor only reads its initial value, so signatures must be baked
  // into the *initial* global value — hence we defer the new-post seed until
  // the auto-add list has loaded. Skipped for edits, set-building, onlyValues
  // handoffs and dummy modals.
  const isNewPost =
    !existingData.integration &&
    !existingData.group &&
    !props.onlyValues?.length &&
    !props.set?.posts?.length &&
    !props.addEditSets &&
    !props.dummy;

  const { data: autoSignatures } = useAutoSignatures(isNewPost);
  const isDisconnectedPost =
    !!existingData.integration &&
    !props.integrations.some((item) => item.id === existingData.integration);
  const previousGroup = useRef(existingData.group);
  const previousIntegration = useRef(existingData.integration);
  const previousOnlyValues = useRef(props.onlyValues);
  const previousSet = useRef(props.set);
  const previousFocusedChannel = useRef(props.focusedChannel);
  const initialized = useRef(false);
  const ownershipSuspended = useRef(false);

  useEffect(
    () => () =>
      reset({
        preserveContext: true,
        instanceId: props.composerInstanceId,
      }),
    [reset, props.composerInstanceId]
  );

  useEffect(() => {
    if (!props.instanceActive || !isNewPost) return;
    // Wait for the fetch to settle (success → [...] or error → []).
    if (autoSignatures === undefined) return;
    // Seed only when the global value is empty — re-seeds correctly after the
    // init effect's reset() (e.g. React StrictMode's mount/cleanup/remount).
    if (useLaunchStore.getState().global.length) return;

    // Scope against the channels known at open time (empty scope = all).
    const selectedIds = props.selectedChannels || [];
    const matching = (autoSignatures as any[]).filter(
      (s) =>
        !s.channels?.length ||
        s.channels.some((c: string) => selectedIds.includes(c))
    );
    const content = matching
      .map((s) =>
        s.content
          .split('\n')
          .map((line: string) => `<p>${line}</p>`)
          .join('')
      )
      .join('');
    const media = matching
      .filter((s) => s.picture?.id)
      .map((s) => ({ id: s.picture.id, path: s.picture.path }));

    addGlobalValue(0, [
      { content, id: makeId(10), key: makeId(10), media, delay: 0 },
    ]);

    matching.forEach((s) =>
      fetch(`/signatures/${s.id}/track-usage`, { method: 'POST' }).catch(
        () => undefined
      )
    );
  }, [isNewPost, autoSignatures, props.selectedChannels, props.instanceActive, addGlobalValue, fetch]);

  useEffect(() => {
    if (!props.instanceActive) {
      ownershipSuspended.current = true;
      return;
    }
    const regainedOwnership = ownershipSuspended.current;
    ownershipSuspended.current = false;
    const sameSession =
      previousGroup.current === existingData.group &&
      previousIntegration.current === existingData.integration &&
      previousOnlyValues.current === props.onlyValues &&
      previousSet.current === props.set;
    const sameRestoredSession =
      previousGroup.current === existingData.group &&
      previousIntegration.current === existingData.integration &&
      (previousOnlyValues.current === props.onlyValues ||
        JSON.stringify(previousOnlyValues.current) ===
          JSON.stringify(props.onlyValues)) &&
      (previousSet.current === props.set ||
        JSON.stringify(previousSet.current) === JSON.stringify(props.set));
    if (regainedOwnership && initialized.current && sameRestoredSession) return;
    const preserveContent =
      initialized.current && !!existingData.group && sameSession;
    if (initialized.current && !preserveContent) {
      reset({ preserveContext: true });
    }
    previousGroup.current = existingData.group;
    previousIntegration.current = existingData.integration;
    previousOnlyValues.current = props.onlyValues;
    previousSet.current = props.set;
    if (!preserveContent) {
      if (existingData.integration || existingData.group) {
        const intervalInDays = existingData?.posts?.[0]?.intervalInDays;
        setRepeater((intervalInDays ?? 0) > 0 ? intervalInDays : undefined);
        setTags(
          // @ts-ignore
          existingData?.posts?.[0]?.tags?.map((p: any) => ({
            label: p.tag.name,
            value: p.tag.name,
          })) || []
        );
      } else {
        setEditor('normal');
        // Sets store their repeat interval at the top level (Settings → Content →
        // Sets saves the composer payload). Restore a positive one; older sets
        // have no `inter` and keep whatever the composer currently has.
        const savedInterval = Number(props.set?.inter);
        if (Number.isInteger(savedInterval) && savedInterval > 0) {
          setRepeater(savedInterval);
        }
      }
    }

    if (
      props.focusedChannel &&
      (!preserveContent ||
        previousFocusedChannel.current !== props.focusedChannel)
    ) {
      setCurrent(props.focusedChannel);
    }
    previousFocusedChannel.current = props.focusedChannel;

    // A plain new post's global value is seeded by the auto-add effect above
    // (it must wait for the signature list); seed the other modes here.
    if (!isNewPost && !preserveContent) {
      // The group endpoint returns every channel's thread. Recovering a
      // disconnected channel must only take that channel's own posts — copying
      // the healthy channels too would detach and redraft them on save.
      const recoveryPosts = isDisconnectedPost
        ? existingData.posts.filter(
            (post) => post.integrationId === existingData.integration
          )
        : existingData.posts;
      addGlobalValue(
        0,
        props.onlyValues?.length
          ? props.onlyValues.map((p) => ({
              content:
                p.content.indexOf('<p>') > -1
                  ? p.content
                  : p.content
                      .split('\n')
                      .map((line: string) => `<p>${line}</p>`)
                      .join(''),
              id: makeId(10),
              key: makeId(10),
              delay: 0,
              media: p.image || [],
            }))
          : props.set?.posts?.length
          ? ((): TemplateValue[] => {
              // Restore only the shared draft. Per-channel overrides are
              // seeded by ComposerInner; using posts[0].value here would
              // publish the first channel's customization to every channel.
              const { global } = resolveTemplateContent(
                JSON.stringify(props.set)
              );
              return global.length
                ? global
                : [{ content: '', id: makeId(10), key: makeId(10), delay: 0, media: [] }];
            })()
          : existingData.group &&
            (!existingData.integration || isDisconnectedPost)
          ? recoveryPosts.map((post) => ({
              content:
                post.content.indexOf('<p>') > -1
                  ? post.content
                  : post.content
                      .split('\n')
                      .map((line: string) => `<p>${line}</p>`)
                      .join(''),
              id: post.id,
              key: makeId(10),
              media: post.image as unknown as any[],
              delay: post.delay,
            }))
          : [
              {
                content: '',
                id: makeId(10),
                key: makeId(10),
                delay: 0,
                media: [],
              },
            ]
      );
    }

    setContentInitialized(props.composerInstanceId);
    initialized.current = true;
  }, [
    existingData,
    props.focusedChannel,
    props.onlyValues,
    props.set,
    isNewPost,
    isDisconnectedPost,
    setRepeater,
    setTags,
    setCurrent,
    setEditor,
    addGlobalValue,
    reset,
    setContentInitialized,
    props.instanceActive,
    props.composerInstanceId,
  ]);

  if (
    props.instanceActive &&
    (contentInitialized !== props.composerInstanceId ||
      (!global.length && !internal.length))
  ) {
    // Seeding is still in flight (waiting on the auto-signature fetch and the init
    // effect) — show a loader rather than a blank frame.
    return <LoadingComponent />;
  }

  return (
    <>
      <style>{`#support-discord {display: none !important;}`}</style>
      <ManageModal
        {...props}
        autoDate={
          !props.date &&
          !existingData.integration &&
          !props.addEditSets &&
          !props.dummy
        }
        date={props.date || newDayjs(undefined, props.timezone)}
        dateExplicit={!!props.date}
        customClose={props.customClose ?? (() => router.push('/posts'))}
        mutate={props.mutate ?? (() => router.refresh())}
        reopenModal={props.reopenModal ?? (() => {})}
      />
    </>
  );
};
