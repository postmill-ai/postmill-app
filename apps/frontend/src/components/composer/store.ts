'use client';

import { create } from 'zustand';
import dayjs from 'dayjs';
import { Integrations } from '@postmill-ai/frontend/components/launches/calendar.context';
import { createRef, RefObject } from 'react';
import { PostComment } from '@postmill-ai/frontend/components/composer/providers/post-comment.enum';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import type { DesignExportedFormatsResponse } from '@postmill-ai/nestjs-libraries/media/designer-doc/design-exported-formats';
import {
  applyDesignFormatMatches,
  designAttachmentKey,
  designSelectionKey,
  type DesignMedia,
} from '@postmill-ai/frontend/components/composer/design-format-matching';

interface Values {
  id: string;
  // Client-only identity that travels with the content (not the slot). Upload
  // completion resolves by this key so a reorder/delete can never redirect an
  // attachment to whichever thread item happens to inherit the numeric slot.
  key: string;
  content: string;
  delay: number;
  media: DesignMedia[];
}

export interface Internal {
  integration: Integrations;
  integrationValue: Values[];
}

export interface SelectedIntegrations {
  settings: any;
  integration: Integrations;
  ref?: RefObject<any>;
}

export interface ProviderValidation {
  valid: boolean;
  errors: string[];
}

interface StoreState {
  editor: undefined | 'none' | 'normal' | 'markdown' | 'html';
  loaded: boolean;
  date: dayjs.Dayjs;
  postComment: PostComment;
  dummy: boolean;
  repeater?: number;
  isCreateSet: boolean;
  totalChars: number;
  activateExitButton: boolean;
  tags: { label: string; value: string }[];
  tab: 0 | 1;
  current: string;
  comments: boolean | 'no-media';
  locked: boolean;
  /**
   * Owners currently holding the composer lock. A lock is held while at least
   * one upload/AI operation is in flight, and only the owner that acquired it
   * may release it. The composer remains locked while any owner is present.
   */
  lockedBy: string[];
  hide: boolean;
  submissionPending: boolean;
  acquireLock: (owner: string) => void;
  releaseLock: (owner: string) => void;
  hasPendingOperations: () => boolean;
  /**
   * Set while the composer is assembling/submitting its payload. A media
   * upload that finishes after that point can no longer be attached, so the
   * editor surfaces it as a saved-to-Files notice instead of appending it.
   */
  setSubmissionPending: (pending: boolean) => void;
  integrations: Integrations[];
  selectedIntegrations: SelectedIntegrations[];
  activeComposerInstanceId: string | null;
  composerInstanceQueue: string[];
  composerInstanceSessions: Record<string, ComposerSession>;
  claimComposerInstance: (instanceId: string) => void;
  releaseComposerInstance: (instanceId: string) => void;
  seededGroup: { group?: string; instanceId: string } | null;
  contentInitialized: string | null;
  global: Values[];
  internal: Internal[];
  designAttachments: Record<string, DesignExportedFormatsResponse>;
  designManualSelections: Record<string, string>;
  designFormatReadiness: Record<string, boolean>;
  channelPostTypes: Record<string, string>;
  setDesignAttachment: (key: string, catalog: DesignExportedFormatsResponse | null) => void;
  setDesignFormatReadiness: (valueId: string, ready: boolean) => void;
  setDesignManualSelection: (attachmentKey: string, integrationId: string, outputId?: string) => void;
  setChannelPostType: (integrationId: string, postType: string) => void;
  addGlobalValue: (index: number, value: Values[]) => void;
  setGlobalDelay: (index: number, minutes: number) => void;
  setInternalDelay: (
    integrationId: string,
    index: number,
    minutes: number
  ) => void;
  addInternalValue: (
    index: number,
    integrationId: string,
    value: Values[]
  ) => void;
  setGlobalValue: (value: Values[]) => void;
  setInternalValue: (integrationId: string, value: Values[]) => void;
  deleteGlobalValue: (index: number) => void;
  deleteInternalValue: (integrationId: string, index: number) => void;
  addRemoveInternal: (integrationId: string) => void;
  changeOrderGlobal: (index: number, direction: 'up' | 'down') => void;
  changeOrderInternal: (
    integrationId: string,
    index: number,
    direction: 'up' | 'down'
  ) => void;
  setGlobalValueText: (index: number, content: string) => void;
  setGlobalValueMedia: (
    index: number,
    media: DesignMedia[]
  ) => void;
  setInternalValueMedia: (
    integrationId: string,
    index: number,
    media: DesignMedia[]
  ) => void;
  addGlobalValueMedia: (
    index: number,
    media: DesignMedia[]
  ) => void;
  removeGlobalValueMedia: (index: number, mediaIndex: number) => void;
  setInternalValueText: (
    integrationId: string,
    index: number,
    content: string
  ) => void;
  addInternalValueMedia: (
    integrationId: string,
    index: number,
    media: DesignMedia[]
  ) => void;
  removeInternalValueMedia: (
    integrationId: string,
    index: number,
    mediaIndex: number
  ) => void;
  setAllIntegrations: (integrations: Integrations[]) => void;
  setSeededGroup: (group: string | undefined, instanceId: string) => void;
  setContentInitialized: (instanceId: string) => void;
  setCurrent: (current: string) => void;
  addOrRemoveSelectedIntegration: (
    integration: Integrations,
    settings: any
  ) => void;
  reset: (options?: {
    preserveInitialization?: boolean;
    preserveContext?: boolean;
    preserveContent?: boolean;
    instanceId?: string;
  }) => void;
  setSelectedIntegrations: (
    params: { selectedIntegrations: Integrations; settings: any }[]
  ) => void;
  setTab: (tab: 0 | 1) => void;
  setHide: (hide: boolean) => void;
  setDate: (date: dayjs.Dayjs) => void;
  dateUserPicked: boolean;
  setDateUserPicked: (picked: boolean) => void;
  setRepeater: (repeater: number | undefined) => void;
  setTags: (tags: { label: string; value: string }[]) => void;
  setIsCreateSet: (isCreateSet: boolean) => void;
  setTotalChars?: (totalChars: number) => void;
  appendInternalValueMedia: (
    integrationId: string,
    valueKey: string,
    media: DesignMedia[]
  ) => boolean;
  appendGlobalValueMedia: (
    valueKey: string,
    media: DesignMedia[]
  ) => boolean;
  setPostComment: (postComment: PostComment) => void;
  setActivateExitButton?: (activateExitButton: boolean) => void;
  setDummy: (dummy: boolean) => void;
  setEditor: (editor: 'none' | 'normal' | 'markdown' | 'html') => void;
  setLoaded?: (loaded: boolean) => void;
  setChars: (id: string, chars: number) => void;
  chars: Record<string, number>;
  providerValidation: Record<string, ProviderValidation>;
  setProviderValidation: (
    integrationId: string,
    validation: ProviderValidation
  ) => void;
  settingsRevision: number;
  bumpSettingsRevision: () => void;
  setComments: (comments: boolean | 'no-media') => void;
  firstComment: string;
  setFirstComment: (firstComment: string) => void;
  campaignId: string | null;
  setCampaignId: (campaignId: string | null) => void;
  brandId: string | null;
  setBrandId: (brandId: string | null) => void;
}

const COMPOSER_SESSION_KEYS = [
  'editor',
  'loaded',
  'date',
  'dateUserPicked',
  'postComment',
  'dummy',
  'repeater',
  'isCreateSet',
  'totalChars',
  'activateExitButton',
  'tags',
  'tab',
  'current',
  'comments',
  'locked',
  'lockedBy',
  'hide',
  'submissionPending',
  'integrations',
  'selectedIntegrations',
  'seededGroup',
  'contentInitialized',
  'global',
  'internal',
  'designAttachments',
  'designManualSelections',
  'designFormatReadiness',
  'channelPostTypes',
  'chars',
  'providerValidation',
  'settingsRevision',
  'firstComment',
  'campaignId',
  'brandId',
] as const;
type ComposerSession = Pick<
  StoreState,
  (typeof COMPOSER_SESSION_KEYS)[number]
>;
const captureComposerSession = (state: StoreState): ComposerSession => {
  return {
    ...(Object.fromEntries(
      COMPOSER_SESSION_KEYS.map((key) => [key, state[key]]),
    ) as ComposerSession),
    selectedIntegrations: state.selectedIntegrations.map((selected) => ({
      ...selected,
      settings:
        selected.ref?.current?.getValues?.().settings ?? selected.settings,
    })),
  };
};

const initialState = {
  editor: undefined as undefined,
  loaded: true,
  dummy: false,
  comments: true,
  activateExitButton: true,
  date: newDayjs(),
  dateUserPicked: false,
  // Per-post repeat interval. It must be part of the initial state so reset()
  // clears the previous post's setting — otherwise a new post silently inherits
  // the repeat interval of the post edited before it.
  repeater: undefined as number | undefined,
  postComment: PostComment.ALL,
  tags: [] as { label: string; value: string }[],
  totalChars: 0,
  tab: 0 as const,
  isCreateSet: false,
  current: 'global',
  locked: false,
  lockedBy: [] as string[],
  hide: false,
  submissionPending: false,
  integrations: [] as Integrations[],
  selectedIntegrations: [] as SelectedIntegrations[],
  activeComposerInstanceId: null as string | null,
  composerInstanceQueue: [] as string[],
  composerInstanceSessions: {} as Record<string, ComposerSession>,
  seededGroup: null as { group?: string; instanceId: string } | null,
  contentInitialized: null as string | null,
  global: [] as Values[],
  internal: [] as Internal[],
  designAttachments: {} as Record<string, DesignExportedFormatsResponse>,
  designManualSelections: {} as Record<string, string>,
  designFormatReadiness: {} as Record<string, boolean>,
  channelPostTypes: {} as Record<string, string>,
  chars: {},
  providerValidation: {} as Record<string, ProviderValidation>,
  settingsRevision: 0,
  firstComment: '',
  campaignId: null as string | null,
  brandId: null as string | null,
};

const pruneDesignState = (
  state: Pick<StoreState, 'designAttachments' | 'designManualSelections'>,
  global: Values[],
) => {
  const validKeys = new Set(
    global.flatMap((value) =>
      value.media.map((media) => designAttachmentKey(value.id, media.id))
    )
  );
  const designAttachments = Object.fromEntries(
    Object.entries(state.designAttachments).filter(([key]) => validKeys.has(key))
  );
  const designManualSelections = Object.fromEntries(
    Object.entries(state.designManualSelections).filter(([key]) =>
      [...validKeys].some((attachmentKey) => key.startsWith(`${attachmentKey}:`))
    )
  );
  return { designAttachments, designManualSelections };
};

// Thread reorder and deletion keep each value's id pinned to its slot while
// moving the slot's media to another id. Designer catalogs and manual format
// choices are keyed by value id, so they have to travel with their source
// attachment rather than staying on the old slot id.
const moveDesignState = (
  state: Pick<StoreState, 'designAttachments' | 'designManualSelections'>,
  previous: Values[],
  next: Values[],
) => {
  const nextIdsByMedia = new Map<string, string[]>();
  const nextValueByMedia = new Map<DesignMedia, string>();
  for (const value of next) {
    for (const media of value.media) {
      nextValueByMedia.set(media, value.id);
      const ids = nextIdsByMedia.get(media.id) || [];
      ids.push(value.id);
      nextIdsByMedia.set(media.id, ids);
    }
  }

  const mediaOffsets = new Map<string, number>();
  const valueMoves = new Map<string, string>();
  for (const value of previous) {
    let nextId: string | undefined;
    for (const media of value.media) {
      const offset = mediaOffsets.get(media.id) || 0;
      mediaOffsets.set(media.id, offset + 1);
      // Reorder/delete reuse the media object, so identity resolves duplicate
      // source ids unambiguously. Fall back to id order for cloned media.
      nextId ||= nextValueByMedia.get(media) || nextIdsByMedia.get(media.id)?.[offset];
    }
    if (nextId) valueMoves.set(value.id, nextId);
  }

  const previousIds = previous
    .map((value) => value.id)
    .sort((a, b) => b.length - a.length);
  const rekey = (key: string) => {
    const previousId = previousIds.find((id) => key.startsWith(`${id}:`));
    if (!previousId) return null;
    const nextId = valueMoves.get(previousId);
    if (!nextId) return null;
    return `${nextId}${key.slice(previousId.length)}`;
  };
  const rekeyEntries = <T>(entries: [string, T][]) =>
    entries.flatMap(([key, value]) => {
      const nextKey = rekey(key);
      return nextKey ? ([[nextKey, value]] as [string, T][]) : [];
    });

  return {
    designAttachments: Object.fromEntries(
      rekeyEntries(Object.entries(state.designAttachments))
    ),
    designManualSelections: Object.fromEntries(
      rekeyEntries(Object.entries(state.designManualSelections))
    ),
  };
};

const preserveDesignState = (
  state: Pick<StoreState, 'designAttachments' | 'designManualSelections'>,
  previous: Values[],
  next: Values[],
) => pruneDesignState({ ...state, ...moveDesignState(state, previous, next) }, next);

export const useLaunchStore = create<StoreState>()((set, get) => ({
  ...initialState,
  bumpSettingsRevision: () =>
    set((state) => ({ settingsRevision: state.settingsRevision + 1 })),
  setCurrent: (current: string) =>
    set((state) => ({
      current: current,
    })),
  setDesignFormatReadiness: (valueId, ready) =>
    set((state) =>
      state.designFormatReadiness[valueId] === ready
        ? {}
        : {
            designFormatReadiness: {
              ...state.designFormatReadiness,
              [valueId]: ready,
            },
          }
    ),
  setDesignAttachment: (key, catalog) =>
    set((state) => {
      if (catalog?.design) {
        if (state.designAttachments[key] === catalog) return {};
        return { designAttachments: { ...state.designAttachments, [key]: catalog } };
      }
      if (!state.designAttachments[key]) return {};
      const designAttachments = { ...state.designAttachments };
      delete designAttachments[key];
      const designManualSelections = Object.fromEntries(
        Object.entries(state.designManualSelections).filter(
          ([selectionKey]) => !selectionKey.startsWith(`${key}:`)
        )
      );
      return { designAttachments, designManualSelections };
    }),
  setDesignManualSelection: (attachmentKey, integrationId, outputId) =>
    set((state) => {
      const key = designSelectionKey(attachmentKey, integrationId);
      const designManualSelections = { ...state.designManualSelections };
      if (outputId) designManualSelections[key] = outputId;
      else delete designManualSelections[key];
      return { designManualSelections };
    }),
  setChannelPostType: (integrationId, postType) =>
    set((state) => state.channelPostTypes[integrationId] === postType
      ? {}
      : { channelPostTypes: { ...state.channelPostTypes, [integrationId]: postType } }),
  addOrRemoveSelectedIntegration: (
    integration: Integrations,
    settings: any
  ) => {
    set((state) => {
      const existing = state.selectedIntegrations.find(
        (i) => i?.integration?.id === integration?.id
      );

      if (existing) {
        const selectedList = state.selectedIntegrations.filter(
          (s, index) => s.integration.id !== existing.integration.id
        );
        const designManualSelections = Object.fromEntries(
          Object.entries(state.designManualSelections).filter(
            ([key]) => !key.endsWith(`:${existing.integration.id}`)
          )
        );
        const channelPostTypes = { ...state.channelPostTypes };
        delete channelPostTypes[existing.integration.id];

        const providerValidation = { ...state.providerValidation };
        delete providerValidation[existing.integration.id];

        return {
          ...(existing.integration.id === state.current
            ? { current: 'global' }
            : {}),
          // NOTE: do NOT touch `loaded` here — it is only read by the composer
          // editor (returns null when false) and nothing ever re-sets it, so
          // clearing it made the editor vanish permanently after removing a
          // channel (observed live; only a full reload recovered).
          selectedIntegrations: selectedList,
          providerValidation,
          // Drop any per-channel customizations for the deselected channel so a
          // later re-select doesn't resurrect stale `internal` content.
          internal: state.internal.filter(
            (i) => i.integration.id !== existing.integration.id
          ),
          designManualSelections,
          channelPostTypes,
          ...(selectedList.length === 0
            ? {
                current: 'global',
                editor: 'normal',
              }
            : {}),
        };
      }

      return {
        selectedIntegrations: [
          ...state.selectedIntegrations,
          { integration, settings, ref: createRef() },
        ],
      };
    });
  },
  addGlobalValue: (index: number, value: Values[]) =>
    set((state) => {
      if (!state.global.length) {
        return { global: value };
      }

      return {
        global: state.global.reduce((acc, item, i) => {
          acc.push(item);
          if (i === index) {
            acc.push(...value);
          }
          return acc;
        }, []),
      };
    }),
  // Add value after index, similar to addGlobalValue, but for a speciic integration (index starts from 0)
  addInternalValue: (index: number, integrationId: string, value: Values[]) =>
    set((state) => {
      const integrationIndex = state.internal.findIndex(
        (i) => i.integration.id === integrationId
      );

      if (integrationIndex === -1) {
        const integration =
          state.selectedIntegrations.find(
            (i) => i.integration.id === integrationId
          )?.integration ||
          state.integrations.find((i) => i.id === integrationId);

        if (!integration) {
          console.warn(
            'Composer content initialization skipped: channel unavailable'
          );
          return {};
        }

        return {
          internal: [
            ...state.internal,
            {
              integration,
              integrationValue: value,
            },
          ],
        };
      }

      const updatedIntegration = state.internal[integrationIndex];
      const newValues = updatedIntegration.integrationValue.reduce(
        (acc, item, i) => {
          acc.push(item);
          if (i === index) {
            acc.push(...value);
          }
          return acc;
        },
        [] as Values[]
      );

      return {
        internal: state.internal.map((i, idx) =>
          idx === integrationIndex ? { ...i, integrationValue: newValues } : i
        ),
      };
    }),
  deleteGlobalValue: (index: number) =>
    set((state) => {
      // DELIBERATE id-reuse: ids are pinned to their *position*, not their content.
      // Deleting a middle thread item shifts the following items' content up while
      // the id sequence stays put, so on an edit an existing DB row keeps its id but
      // now carries the next item's content. This is intentional (the composer treats
      // the thread as an ordered slot list, and the server reconciles by id so no
      // orphan rows are left); do NOT "fix" it into delete-by-id without also
      // reworking how the thread reconciles against persisted post rows.
      // Preserve the IDs at their current positions
      const ids = state.global.map((item) => item.id);

      // Get remaining data (content, delay, media) after filtering out deleted index
      const remainingData = state.global
        .filter((_, i) => i !== index)
        .map(({ id, ...rest }) => rest);

      // Reconstruct with preserved IDs
      const global = remainingData.map((data, i) => ({
        id: ids[i],
        ...data,
      }));
      return { global, ...preserveDesignState(state, state.global, global) };
    }),
  deleteInternalValue: (integrationId: string, index: number) =>
    set((state) => {
      return {
        internal: state.internal.map((item) => {
          if (item.integration.id === integrationId) {
            // DELIBERATE id-reuse: see deleteGlobalValue — ids are pinned to the
            // slot position, so deleting a middle item shifts content up onto the
            // surviving ids. Intentional; do not convert to delete-by-id in isolation.
            // Preserve the IDs at their current positions
            const ids = item.integrationValue.map((v) => v.id);

            // Get remaining data after filtering out deleted index
            const remainingData = item.integrationValue
              .filter((_, idx) => idx !== index)
              .map(({ id, ...rest }) => rest);

            return {
              ...item,
              integrationValue: remainingData.map((data, i) => ({
                id: ids[i],
                ...data,
              })),
            };
          }
          return item;
        }),
      };
    }),
  addRemoveInternal: (integrationId: string) =>
    set((state) => {
      const integration = state.selectedIntegrations.find(
        (i) => i.integration.id === integrationId
      );
      const findIntegrationIndex = state.internal.findIndex(
        (i) => i.integration.id === integrationId
      );

      if (findIntegrationIndex > -1) {
        return {
          internal: state.internal.filter(
            (i) => i.integration.id !== integrationId
          ),
        };
      }

      // The integration must still be selected to switch it to internal mode; a
      // missing entry (e.g. deselected mid-flight) is a no-op rather than a crash.
      if (!integration?.integration) {
        return {};
      }

      return {
        internal: [
          ...state.internal,
          {
            integration: integration.integration,
            integrationValue: applyDesignFormatMatches(
              state.global,
              state.designAttachments,
              integrationId,
              integration.integration.identifier,
              state.channelPostTypes[integrationId] || integration.settings?.post_type,
              state.designManualSelections,
            ),
          },
        ],
      };
    }),
  changeOrderGlobal: (index: number, direction: 'up' | 'down') =>
    set((state) => {
      const targetIndex = direction === 'up' ? index - 1 : index + 1;

      if (targetIndex < 0 || targetIndex >= state.global.length) {
        return { global: state.global };
      }

      const currentItem = state.global[index];
      const targetItem = state.global[targetIndex];

      const global = state.global.map((item, i) => {
        if (i === index) {
          return {
            id: item.id,
            // The key is the upload's identity, so it must follow the content
            // into the target slot instead of staying with this position.
            key: targetItem.key,
            content: targetItem.content,
            delay: targetItem.delay,
            media: targetItem.media,
          };
        }
        if (i === targetIndex) {
          return {
            id: item.id,
            key: currentItem.key,
            content: currentItem.content,
            delay: currentItem.delay,
            media: currentItem.media,
          };
        }
        return item;
      });

      return { global, ...preserveDesignState(state, state.global, global) };
    }),
  changeOrderInternal: (
    integrationId: string,
    index: number,
    direction: 'up' | 'down'
  ) =>
    set((state) => {
      return {
        internal: state.internal.map((item) => {
          if (item.integration.id === integrationId) {
            const targetIndex = direction === 'up' ? index - 1 : index + 1;

            if (targetIndex < 0 || targetIndex >= item.integrationValue.length) {
              return item;
            }

            const currentValue = item.integrationValue[index];
            const targetValue = item.integrationValue[targetIndex];

            return {
              ...item,
              integrationValue: item.integrationValue.map((v, i) => {
                if (i === index) {
                  return {
                    id: v.id,
                    key: targetValue.key,
                    content: targetValue.content,
                    delay: targetValue.delay,
                    media: targetValue.media,
                  };
                }
                if (i === targetIndex) {
                  return {
                    id: v.id,
                    key: currentValue.key,
                    content: currentValue.content,
                    delay: currentValue.delay,
                    media: currentValue.media,
                  };
                }
                return v;
              }),
            };
          }

          return item;
        }),
      };
    }),
  setGlobalValueText: (index: number, content: string) =>
    set((state) => ({
      global: state.global.map((item, i) =>
        i === index ? { ...item, content } : item
      ),
    })),
  setInternalValueMedia: (
    integrationId: string,
    index: number,
    media: DesignMedia[]
  ) => {
    return set((state) => ({
      internal: state.internal.map((item) =>
        item.integration.id === integrationId
          ? {
              ...item,
              integrationValue: item.integrationValue.map((v, i) =>
                i === index ? { ...v, media } : v
              ),
            }
          : item
      ),
    }));
  },
  setGlobalValueMedia: (index: number, media: DesignMedia[]) =>
    set((state) => {
      const global = state.global.map((item, i) =>
        i === index ? { ...item, media } : item
      );
      return { global, ...pruneDesignState(state, global) };
    }),
  addGlobalValueMedia: (index: number, media: DesignMedia[]) =>
    set((state) => ({
      global: state.global.map((item, i) =>
        i === index ? { ...item, media: [...item.media, ...media] } : item
      ),
    })),
  removeGlobalValueMedia: (index: number, mediaIndex: number) =>
    set((state) => {
      const global = state.global.map((item, i) =>
        i === index
          ? {
              ...item,
              media: item.media.filter((_, idx) => idx !== mediaIndex),
            }
          : item
      );
      return { global, ...pruneDesignState(state, global) };
    }),
  setInternalValueText: (
    integrationId: string,
    index: number,
    content: string
  ) => {
    set((state) => ({
      internal: state.internal.map((item) =>
        item.integration.id === integrationId
          ? {
              ...item,
              integrationValue: item.integrationValue.map((v, i) =>
                i === index ? { ...v, content } : v
              ),
            }
          : item
      ),
    }));
  },
  addInternalValueMedia: (
    integrationId: string,
    index: number,
    media: DesignMedia[]
  ) =>
    set((state) => ({
      internal: state.internal.map((item) =>
        item.integration.id === integrationId
          ? {
              ...item,
              integrationValue: item.integrationValue.map((v, i) =>
                i === index ? { ...v, media: [...v.media, ...media] } : v
              ),
            }
          : item
      ),
    })),
  removeInternalValueMedia: (
    integrationId: string,
    index: number,
    mediaIndex: number
  ) =>
    set((state) => ({
      internal: state.internal.map((item) =>
        item.integration.id === integrationId
          ? {
              ...item,
              integrationValue: item.integrationValue.map((v, i) =>
                i === index
                  ? {
                      ...v,
                      media: v.media.filter((_, idx) => idx !== mediaIndex),
                    }
                  : v
              ),
            }
          : item
      ),
    })),
  reset: (
    {
      preserveInitialization = false,
      preserveContext = false,
      preserveContent = false,
      instanceId,
    } = {}
  ) =>
    set((state) => {
      if (
        instanceId &&
        state.activeComposerInstanceId &&
        state.activeComposerInstanceId !== instanceId
      ) {
        return {};
      }
      return {
        ...state,
        ...initialState,
        activeComposerInstanceId: state.activeComposerInstanceId,
        composerInstanceQueue: state.composerInstanceQueue,
        composerInstanceSessions: state.composerInstanceQueue.length
          ? state.composerInstanceSessions
          : {},
        date: newDayjs(),
        ...(preserveInitialization
          ? {
              seededGroup: state.seededGroup,
              contentInitialized: state.contentInitialized,
            }
          : {}),
        ...(preserveContext
          ? {
              integrations: state.integrations,
              date: state.date,
              dateUserPicked: state.dateUserPicked,
              brandId: state.brandId,
              campaignId: state.campaignId,
              dummy: state.dummy,
              isCreateSet: state.isCreateSet,
            }
          : {}),
        ...(preserveContent
          ? {
              global: state.global,
              internal: state.internal,
              selectedIntegrations: state.selectedIntegrations,
              designAttachments: state.designAttachments,
              designManualSelections: state.designManualSelections,
              designFormatReadiness: state.designFormatReadiness,
              repeater: state.repeater,
              tags: state.tags,
              firstComment: state.firstComment,
              dateUserPicked: state.dateUserPicked,
            }
          : {}),
      };
    }),
  setAllIntegrations: (integrations: Integrations[]) =>
    set((state) => ({
      integrations: integrations,
    })),
  claimComposerInstance: (instanceId) =>
    set((state) => {
      const composerInstanceQueue = state.composerInstanceQueue.includes(instanceId)
        ? state.composerInstanceQueue
        : [...state.composerInstanceQueue, instanceId];
      const previousInstanceId = state.activeComposerInstanceId;
      const stacked =
        !!previousInstanceId &&
        previousInstanceId !== instanceId &&
        state.composerInstanceQueue.includes(previousInstanceId);
      return {
        composerInstanceQueue,
        activeComposerInstanceId: instanceId,
        ...(stacked
          ? {
              composerInstanceSessions: {
                ...state.composerInstanceSessions,
                [previousInstanceId]: captureComposerSession(state),
              },
              campaignId: null,
              brandId: null,
              dateUserPicked: false,
            }
          : {}),
      };
    }),
  releaseComposerInstance: (instanceId) =>
    set((state) => {
      const composerInstanceQueue = state.composerInstanceQueue.filter(
        (id) => id !== instanceId
      );
      const restoredInstanceId =
        state.activeComposerInstanceId === instanceId
          ? composerInstanceQueue.at(-1)
          : undefined;
      const restoredSession = restoredInstanceId
        ? state.composerInstanceSessions[restoredInstanceId]
        : undefined;
      const composerInstanceSessions = {
        ...state.composerInstanceSessions,
      };
      delete composerInstanceSessions[instanceId];
      if (restoredInstanceId) delete composerInstanceSessions[restoredInstanceId];
      return {
        ...restoredSession,
        composerInstanceQueue,
        activeComposerInstanceId:
          state.activeComposerInstanceId === instanceId
            ? restoredInstanceId ?? null
            : state.activeComposerInstanceId,
        composerInstanceSessions,
      };
    }),
  setSeededGroup: (group, instanceId) =>
    set((state) => ({ seededGroup: { group, instanceId } })),
  setContentInitialized: (instanceId) =>
    set((state) => ({ contentInitialized: instanceId })),
  setTab: (tab: 0 | 1) =>
    set((state) => ({
      tab: tab,
    })),
  acquireLock: (owner: string) =>
    set((state) =>
      state.lockedBy.includes(owner)
        ? state
        : {
            lockedBy: [...state.lockedBy, owner],
            locked: true,
          }
    ),
  releaseLock: (owner: string) =>
    set((state) => {
      if (!state.lockedBy.includes(owner)) {
        return state;
      }

      const lockedBy = state.lockedBy.filter((id) => id !== owner);
      return {
        lockedBy,
        locked: lockedBy.length > 0,
      };
    }),
  hasPendingOperations: () => get().lockedBy.length > 0,
  setSubmissionPending: (pending: boolean) =>
    set((state) => ({
      submissionPending: pending,
    })),
  setHide: (hide: boolean) =>
    set((state) => ({
      hide: hide,
    })),
  setDate: (date: dayjs.Dayjs) =>
    set((state) => ({
      date,
    })),
  setDateUserPicked: (picked: boolean) =>
    set((state) => ({
      dateUserPicked: picked,
    })),
  setRepeater: (repeater: number | undefined) =>
    set((state) => ({
      repeater,
    })),
  setTags: (tags: { label: string; value: string }[]) =>
    set((state) => ({
      tags,
    })),
  setIsCreateSet: (isCreateSet: boolean) =>
    set((state) => ({
      isCreateSet,
    })),
  setSelectedIntegrations: (
    params: { selectedIntegrations: Integrations; settings: any }[]
  ) =>
    set((state) => {
      const selectedIds = new Set(
        params.map((p) => p.selectedIntegrations.id)
      );
      return {
        selectedIntegrations: params.map((p) => ({
          integration: p.selectedIntegrations,
          settings: p.settings,
          ref: createRef(),
        })),
        providerValidation: Object.fromEntries(
          Object.entries(state.providerValidation).filter(([id]) =>
            selectedIds.has(id)
          )
        ),
      };
    }),
  setGlobalValue: (value: Values[]) =>
    set((state) => ({
      global: value,
      ...pruneDesignState(state, value),
    })),
  setInternalValue: (integrationId: string, value: Values[]) =>
    set((state) => ({
      internal: state.internal.map((item) =>
        item.integration.id === integrationId
          ? { ...item, integrationValue: value }
          : item
      ),
    })),
  setTotalChars: (totalChars: number) =>
    set((state) => ({
      totalChars,
    })),
  appendInternalValueMedia: (
    integrationId: string,
    valueKey: string,
    media: DesignMedia[]
  ) => {
    const target = get().internal.find(
      (item) => item.integration.id === integrationId
    );
    if (!target?.integrationValue.some((value) => value.key === valueKey)) {
      // The item was deleted (or the channel was switched) while the upload was
      // in flight. Report it as unattached instead of appending to whichever
      // item inherited the numeric slot.
      return false;
    }

    set((state) => ({
      internal: state.internal.map((item) =>
        item.integration.id === integrationId
          ? {
              ...item,
              integrationValue: item.integrationValue.map((value) =>
                value.key === valueKey
                  ? { ...value, media: [...(value?.media || []), ...media] }
                  : value
              ),
            }
          : item
      ),
    }));
    return true;
  },
  appendGlobalValueMedia: (
    valueKey: string,
    media: DesignMedia[]
  ) => {
    if (!get().global.some((value) => value.key === valueKey)) {
      return false;
    }

    set((state) => ({
      global: state.global.map((value) =>
        value.key === valueKey
          ? { ...value, media: [...(value?.media || []), ...media] }
          : value
      ),
    }));
    return true;
  },
  setPostComment: (postComment: PostComment) =>
    set((state) => ({
      postComment,
    })),
  setActivateExitButton: (activateExitButton: boolean) =>
    set((state) => ({
      activateExitButton,
    })),
  setDummy: (dummy: boolean) =>
    set((state) => ({
      dummy,
    })),
  setEditor: (editor: 'none' | 'normal' | 'markdown' | 'html') =>
    set((state) => ({
      editor,
    })),
  setLoaded: (loaded: boolean) =>
    set((state) => ({
      loaded,
    })),
  setChars: (id: string, chars: number) =>
    set((state) => ({
      chars: {
        ...state.chars,
        [id]: chars,
      },
    })),
  setProviderValidation: (integrationId, validation) =>
    set((state) => {
      const previous = state.providerValidation[integrationId];
      if (
        previous?.valid === validation.valid &&
        previous.errors.length === validation.errors.length &&
        previous.errors.every((error, index) => error === validation.errors[index])
      ) {
        return {};
      }
      return {
        providerValidation: {
          ...state.providerValidation,
          [integrationId]: validation,
        },
      };
    }),
  setComments: (comments: boolean | 'no-media') =>
    set((state) => ({
      comments,
    })),
  setFirstComment: (firstComment: string) =>
    set((state) => ({
      firstComment,
    })),
  setCampaignId: (campaignId: string | null) =>
    set((state) => ({
      campaignId,
    })),
  setBrandId: (brandId: string | null) =>
    set((state) => ({
      brandId,
    })),
  setGlobalDelay: (index: number, minutes: number) =>
    set((state) => ({
      global: state.global.map((item, i) =>
        i === index ? { ...item, delay: minutes } : item
      ),
    })),
  setInternalDelay: (integrationId: string, index: number, minutes: number) =>
    set((state) => ({
      internal: state.internal.map((item) =>
        item.integration.id === integrationId
          ? {
              ...item,
              integrationValue: item.integrationValue.map((v, i) =>
                i === index ? { ...v, delay: minutes } : v
              ),
            }
          : item
      ),
    })),
}));
