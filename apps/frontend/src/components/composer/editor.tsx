'use client';
import { storageGet } from '@postmill-ai/frontend/lib/safe-storage';

import React, {
  FC,
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  ClipboardEvent,
  forwardRef,
  useImperativeHandle,
} from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { makeId } from '@postmill-ai/nestjs-libraries/services/make.is';
import { PROVIDER_CAPABILITIES } from '@postmill-ai/provider-kernel/domains/social-capabilities';
import EmojiPicker from 'emoji-picker-react';
import { Theme } from 'emoji-picker-react';
import { TextStylePicker } from '@postmill-ai/frontend/components/composer/text-style-picker';
import {
  ItalicMark,
  MonospaceMark,
  SocialTextStyleMark,
  StrikeMark,
} from '@postmill-ai/frontend/components/composer/text-style.marks';
import { SignatureBox } from '@postmill-ai/frontend/components/signature';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import {
  SelectedIntegrations,
  useLaunchStore,
} from '@postmill-ai/frontend/components/composer/store';
import { useShallow } from 'zustand/react/shallow';
import {
  ContentToolsInsertMode,
  insertContentToolsResult,
} from '@postmill-ai/frontend/components/composer/content-tools-insert';
import { AddPostButton } from '@postmill-ai/frontend/components/composer/add.post.button';
import { MenuItem } from '@postmill-ai/frontend/components/composer/toolbar-dropdown';
import { MultiFileComponent } from '@postmill-ai/frontend/components/files/file.component';
import { UpDownArrow } from '@postmill-ai/frontend/components/launches/up.down.arrow';
import { deleteDialog } from '@postmill-ai/react/helpers/delete.dialog';
import { useExistingData } from '@postmill-ai/frontend/components/launches/helpers/use.existing.data';
import { useAiActive } from '@postmill-ai/frontend/components/layout/use-ai-active';
import { EditorCopilotBridge } from '@postmill-ai/frontend/components/launches/copilot-bridges';
import { GhostCompletion } from '@postmill-ai/frontend/components/composer/ghost-completion/ghost-completion.extension';
import { useGhostCompletion } from '@postmill-ai/frontend/components/composer/ghost-completion/use-ghost-completion';
import { useDropzone } from 'react-dropzone';
import { useUppyUploader } from '@postmill-ai/frontend/components/files/new.uploader';
import { Dashboard } from '@uppy/react';
import Link from '@tiptap/extension-link';
import {
  useEditor,
  EditorContent,
  mergeAttributes,
} from '@tiptap/react';
import Document from '@tiptap/extension-document';
import Bold from '@tiptap/extension-bold';
import Text from '@tiptap/extension-text';
import Paragraph from '@tiptap/extension-paragraph';
import Underline from '@tiptap/extension-underline';
import { stripHtmlValidation } from '@postmill-ai/helpers/utils/strip.html.validation';
import { History } from '@tiptap/extension-history';
import { BulletList, ListItem } from '@tiptap/extension-list';
import { Bullets } from '@postmill-ai/frontend/components/composer/bullets.component';
import Heading from '@tiptap/extension-heading';
import { HeadingComponent } from '@postmill-ai/frontend/components/composer/heading.component';
import Mention from '@tiptap/extension-mention';
import { suggestion } from '@postmill-ai/frontend/components/composer/mention.component';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { AComponent } from '@postmill-ai/frontend/components/composer/a.component';
import { Placeholder } from '@tiptap/extensions';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { InformationComponent } from '@postmill-ai/frontend/components/launches/information.component';
import {
  LockIcon,
  ConnectionLineIcon,
  ResetIcon,
  TrashIcon,
  EmojiIcon,
  DelayIcon,
} from '@postmill-ai/frontend/components/ui/icons';
import { PostComment } from '@postmill-ai/frontend/components/composer/providers/post-comment.enum';
import { DelayComponent } from '@postmill-ai/frontend/components/composer/delay.component';
import { SocialTextDecoration } from '@postmill-ai/frontend/components/composer/social-text/social-text-decoration.extension';
import { AiHashtags } from '@postmill-ai/frontend/components/launches/ai.hashtags';
import {
  appendHashtagsToComment,
  getEditorPlatform,
  getFirstCommentTargets,
  insertHashtagsAtEnd,
  moveTrailingHashtagsToComment,
} from '@postmill-ai/frontend/components/composer/social-text/hashtag-actions';
import { Button } from '@postmill-ai/react/form/button';
import { getChannelPlatformName } from '@postmill-ai/frontend/components/shared/channel-platform-label';
import { DesignFormatAttachments } from '@postmill-ai/frontend/components/composer/design-format-attachment';
import { getUnsupportedScheduledCommentPlatforms } from '@postmill-ai/frontend/components/composer/scheduled-comments';

const MAX_UPLOAD_SIZE = 1024 * 1024 * 1024; // 1 GB
const MAX_FOLLOW_UP_QUOTE_LENGTH = 160;
const COMPOSER_LATE_SAVE_NOTICE = {
  key: 'upload_finished_after_composer_closed',
  fallback:
    'The upload finished after the composer closed. Saved to Files: {{files}}',
};

// Rich-text formatting (links / bullets / headings) in the markdown/html editor
// is gated on the shared provider-capabilities matrix (`richText`) rather than an
// ad-hoc per-provider comparison. `richText` is optional in the matrix and absent
// means supported, so an unknown/unlisted provider defaults to supported.
export const supportsRichTextFormatting = (identifier?: string) =>
  PROVIDER_CAPABILITIES[identifier || '']?.richText ?? true;

export const replacePostContents = <
  T extends { id: string; key?: string; delay: number; media: any[] }
>(
  items: T[],
  contents: string[]
) =>
  contents.map((content, index) => ({
    id: items[index]?.id ?? makeId(10),
    key: items[index]?.key ?? makeId(10),
    delay: items[index]?.delay ?? 0,
    media: items[index]?.media || [],
    content,
  }));

export const EditorWrapper: FC<{
  totalPosts: number;
  value: string;
}> = () => {
  const t = useT();
  const {
    setGlobalValueText,
    setInternalValueText,
    addRemoveInternal,
    internal,
    global,
    current,
    addInternalValue,
    addGlobalValue,
    setInternalValueMedia,
    appendInternalValueMedia,
    appendGlobalValueMedia,
    setGlobalValueMedia,
    changeOrderGlobal,
    changeOrderInternal,
    isCreateSet,
    deleteGlobalValue,
    deleteInternalValue,
    setGlobalValue,
    setInternalValue,
    setInternalDelay,
    setGlobalDelay,
    internalOverrides,
    internalFromAll,
    totalChars,
    postComment,
    dummy,
    editor,
    loadedState,
    setLoadedState,
    selectedIntegration,
    chars,
    comments,
  } = useLaunchStore(
    useShallow((state) => ({
      internal: state.internal.find((p) => p.integration.id === state.current),
      internalOverrides: state.internal,
      internalFromAll: state.integrations.find((p) => p.id === state.current),
      global: state.global,
      comments: state.comments,
      current: state.current,
      addRemoveInternal: state.addRemoveInternal,
      dummy: state.dummy,
      setInternalValueText: state.setInternalValueText,
      setGlobalValueText: state.setGlobalValueText,
      addInternalValue: state.addInternalValue,
      addGlobalValue: state.addGlobalValue,
      setGlobalValueMedia: state.setGlobalValueMedia,
      setInternalValueMedia: state.setInternalValueMedia,
      changeOrderGlobal: state.changeOrderGlobal,
      changeOrderInternal: state.changeOrderInternal,
      isCreateSet: state.isCreateSet,
      deleteGlobalValue: state.deleteGlobalValue,
      deleteInternalValue: state.deleteInternalValue,
      setGlobalValue: state.setGlobalValue,
      setInternalValue: state.setInternalValue,
      setGlobalDelay: state.setGlobalDelay,
      setInternalDelay: state.setInternalDelay,
      totalChars: state.totalChars,
      appendInternalValueMedia: state.appendInternalValueMedia,
      appendGlobalValueMedia: state.appendGlobalValueMedia,
      postComment: state.postComment,
      editor: state.editor,
      loadedState: state.loaded,
      setLoadedState: state.setLoaded,
      selectedIntegration: state.selectedIntegrations,
      chars: state.chars,
    }))
  );

  const existingData = useExistingData();
  const [mountKey, setMountKey] = useState(0);
  const firstCommentTargets = useMemo(
    () => getFirstCommentTargets(current, selectedIntegration, internalOverrides),
    [current, selectedIntegration, internalOverrides]
  );
  const moveDisabledReason = useMemo(() => {
    if (!firstCommentTargets.length) {
      if (current === 'global' && selectedIntegration.length) {
        return t(
          'first_comment_overridden_channels',
          'Move hashtags for channels with separately edited captions from their own editors.'
        );
      }
      return t(
        'select_channel_for_first_comment',
        'Select a channel that supports first comments to use this action.'
      );
    }
    const unsupported = firstCommentTargets.filter(
      (item) =>
        !PROVIDER_CAPABILITIES[item.integration.identifier]?.firstComment
    );
    if (unsupported.length) {
      return t(
        'first_comment_unsupported_channels',
        'First comments are not supported for: {{channels}}',
        {
          channels: unsupported.map((item) => item.integration.name).join(', '),
          interpolation: { escapeValue: false },
        }
      );
    }
    return undefined;
  }, [current, firstCommentTargets, selectedIntegration.length, t]);

  const canEdit = useMemo(() => {
    return current === 'global' || !!internal;
  }, [current, internal]);

  const followUpDeleteCopy = useMemo(() => {
    if (postComment === PostComment.ALL) {
      return {
        title: t(
          'delete_this_comment_or_post_title',
          'Delete this comment or post?'
        ),
        action: t('delete_comment_or_post_action', 'Delete comment or post'),
      };
    }

    if (postComment === PostComment.POST) {
      return {
        title: t(
          'delete_this_post_title',
          'Delete this post from the thread?'
        ),
        action: t('delete_post_action', 'Delete post from thread'),
      };
    }

    return {
      title: t('delete_this_comment_title', 'Delete this comment?'),
      action: t('delete_comment_action', 'Delete comment'),
    };
  }, [postComment, t]);

  const items = useMemo(() => {
    if (internal) {
      return internal.integrationValue;
    }

    return global;
  }, [internal, global]);

  const unsupportedCommentPlatforms = useMemo(
    () =>
      getUnsupportedScheduledCommentPlatforms(
        selectedIntegration.map((selected) => selected.integration)
      ),
    [selectedIntegration]
  );

  const setValue = useCallback(
    (value: string[]) => {
      const newValue = replacePostContents(items, value);
      if (internal) {
        return setInternalValue(current, newValue);
      }

      return setGlobalValue(newValue);
    },
    [internal, items, current, setInternalValue, setGlobalValue]
  );

  // CopilotKit context is only mounted when an AI provider is configured; the
  // readable/action registration lives in a bridge rendered only when active.
  const aiActive = useAiActive();

  const changeValue = useCallback(
    (index: number) => (value: string) => {
      if (internal) {
        return setInternalValueText(current, index, value);
      }

      return setGlobalValueText(index, value);
    },
    [current, internal, setInternalValueText, setGlobalValueText]
  );

  const changeImages = useCallback(
    (index: number) => (value: any[]) => {
      if (internal) {
        return setInternalValueMedia(current, index, value);
      }

      return setGlobalValueMedia(index, value);
    },
    [current, internal, setInternalValueMedia, setGlobalValueMedia]
  );

  const appendImages = useCallback(
    (valueKey: string) => (value: any[]) => {
      if (internal) {
        return appendInternalValueMedia(current, valueKey, value);
      }

      return appendGlobalValueMedia(valueKey, value);
    },
    [current, internal, appendInternalValueMedia, appendGlobalValueMedia]
  );

  const changeOrder = useCallback(
    (index: number) => (direction: 'up' | 'down') => {
      // Reordering swaps the content between slots but each item's key travels
      // with it, so the editors keep their in-flight uploads; no remount needed.
      if (internal) {
        changeOrderInternal(current, index, direction);
      } else {
        changeOrderGlobal(index, direction);
      }
    },
    [changeOrderInternal, changeOrderGlobal, current, internal]
  );

  const goBackToGlobal = useCallback(async () => {
    if (
      await deleteDialog(
        t(
          'are_you_sure_go_back_to_global_mode',
          'This action is irreversible. Are you sure you want to go back to global mode?'
        ),
        t('yes_go_back_to_global_mode', 'Yes, go back to global mode')
      )
    ) {
      setMountKey((k) => k + 1);
      addRemoveInternal(current);
    }
  }, [addRemoveInternal, current, t]);

  const addValue = useCallback(
    (index: number) => () => {
      setTimeout(() => {
        // scroll the the bottom
        const el = document.querySelector('#social-content');
        el?.scrollTo({ top: el.scrollHeight });
      }, 20);
      if (internal) {
        return addInternalValue(index, current, [
          {
            delay: 0,
            content: '',
            id: makeId(10),
            key: makeId(10),
            media: [],
          },
        ]);
      }

      return addGlobalValue(index, [
        {
          delay: 0,
          content: '',
          id: makeId(10),
          key: makeId(10),
          media: [],
        },
      ]);
    },
    [current, internal, addInternalValue, addGlobalValue]
  );

  const deletePost = useCallback(
    (index: number) => async () => {
      const isFollowUp = index > 0;
      const followUpText = isFollowUp
        ? stripHtmlValidation('none', items[index]?.content || '').trim()
        : '';
      const followUpCharacters = Array.from(followUpText);
      const quotedFollowUpText =
        followUpCharacters.length > MAX_FOLLOW_UP_QUOTE_LENGTH
          ? `${followUpCharacters
              .slice(0, MAX_FOLLOW_UP_QUOTE_LENGTH)
              .join('')}…`
          : followUpText;
      const message = isFollowUp
        ? quotedFollowUpText
          ? t(
              'delete_follow_up_description',
              '"{{text}}"\n\nThe main post stays.',
              {
                text: quotedFollowUpText,
                interpolation: { escapeValue: false },
              }
            )
          : t('delete_follow_up_empty_description', 'The main post stays.')
        : t(
            'are_you_sure_delete_this_post',
            'Are you sure you want to delete this post?'
          );

      if (
        !(await deleteDialog(
          message,
          isFollowUp
            ? followUpDeleteCopy.action
            : t('yes_delete_it', 'Yes, delete it!'),
          isFollowUp ? followUpDeleteCopy.title : undefined,
          isFollowUp ? t('cancel', 'Cancel') : undefined
        ))
      ) {
        return;
      }

      // Deleting removes the item's key, so its editor unmounts and cancels any
      // in-flight upload; surviving editors keep their own identity and content.
      if (internal) {
        deleteInternalValue(current, index);
      } else {
        deleteGlobalValue(index);
      }
    },
    [
      current,
      internal,
      items,
      t,
      followUpDeleteCopy,
      deleteInternalValue,
      deleteGlobalValue,
    ]
  );

  if (!loadedState) {
    return null;
  }

  return (
    <Fragment>
      <div
        className={clsx(
          // min-w-0 all the way down this chain: flex items default to
          // min-width:auto, so the editor card refused to shrink below its
          // intrinsic width and #social-content (overflow-x-hidden) silently
          // clipped 41px on mobile — the reorder/delete column and the
          // character counter were cut off the right edge.
          'relative flex-col gap-[20px] flex-1 min-w-0 min-h-0',
          (items.length === 1 || !canEdit || !comments) && 'flex',
          ((!canEdit && !isCreateSet) || !comments) &&
            'bg-newSettings rounded-[12px]'
        )}
      >
      {aiActive && <EditorCopilotBridge items={items} setValue={setValue} />}
      {isCreateSet && current !== 'global' && (
        <>
          <div className="text-center absolute w-full h-full left-0 top-0 items-center justify-center flex z-101 flex-col gap-[16px]">
            <div>
              <div className="w-[54px] h-[54px] rounded-full absolute z-101 flex justify-center items-center">
                <LockIcon />
              </div>
              <div className="w-[54px] h-[54px] rounded-full bg-newSettings opacity-80" />
            </div>
            <div className="text-[14px] font-[600] text-textColor">
              {t(
                'cant_edit_networks_when_creating_set',
                "You can't edit networks when creating a set"
              )}
            </div>
          </div>
          <div className="absolute w-full h-full left-0 top-0 bg-newBackdrop opacity-60 z-100 rounded-[12px]" />
        </>
      )}
      {items.map((g, index) => (
        <div
          key={g.key}
          className={clsx(
            'relative flex flex-col gap-[20px] flex-1 min-w-0 min-h-0 bg-newSettings',
            index === 0 && 'rounded-t-[12px]',
            (index === items.length - 1 || !comments) && 'rounded-b-[12px]',
            !comments && index > 0 && 'hidden'
          )}
          inert={!canEdit || undefined}
        >
          {/* w-full on a flex child that already sits beside the 32px
              reorder/delete column is what pushed this row past its container. */}
          <div className="flex gap-[5px] flex-1 min-w-0 min-h-0">
            <div className="flex-1 flex min-w-0 min-h-0 flex-col">
              {index > 0 && (
                <div className="flex justify-center pl-[12px] text-newSep">
                  <ConnectionLineIcon />
                </div>
              )}
              <Editor
                comments={comments}
                editorType={editor}
                allValues={items}
                onChange={changeValue(index)}
                refreshKey={mountKey}
                key={g.key}
                num={index}
                totalPosts={global.length}
                value={g.content}
                pictures={g.media}
                setImages={changeImages(index)}
                editable={canEdit}
                validateChars={true}
                identifier={getEditorPlatform(
                  internalFromAll?.identifier,
                  selectedIntegration
                )}
                totalChars={totalChars}
                appendImages={appendImages(g.key)}
                dummy={dummy}
                selectedIntegration={selectedIntegration}
                chars={chars}
                firstCommentTargets={firstCommentTargets}
                moveDisabledReason={moveDisabledReason}
                postId={g.key}
                draftIntegrationId={internal ? current : undefined}
                childButton={
                  <>
                    {(canEdit && items.length - 1 === index) || !comments ? (
                      <div className="flex items-center">
                        <div className="flex-1">
                          {comments && (
                            <AddPostButton
                              num={index}
                              onClick={addValue(index)}
                              postComment={postComment}
                            />
                          )}
                        </div>
                        {!!internal && !existingData?.integration && (
                          <button
                            type="button"
                            className="mt-[12px] flex gap-[20px] items-center select-none"
                            onClick={goBackToGlobal}
                          >
                            <div className="flex gap-[6px] items-center">
                              <div className="w-[8px] h-[8px] rounded-full bg-btnPrimary" />
                              <div className="text-[14px] font-[600]">
                                {t(
                                  'editing_a_specific_network',
                                  'Editing a Specific Network'
                                )}
                              </div>
                            </div>
                            <div className="flex gap-[6px] items-center">
                              <div>
                                <ResetIcon />
                              </div>
                              <div className="text-[13px] font-[600]">
                                {t('back_to_global', 'Back to global')}
                              </div>
                            </div>
                          </button>
                        )}
                      </div>
                    ) : null}
                  </>
                }
              />
              {!internal && (
                <DesignFormatAttachments
                  valueId={g.id}
                  media={g.media}
                  onRemove={(mediaId) => changeImages(index)(
                    g.media.filter((candidate) => candidate.id !== mediaId)
                  )}
                />
              )}
            </div>
            {comments && (
              <div className="flex flex-col items-center gap-[10px] pe-[12px]">
                <UpDownArrow
                  isUp={index !== 0}
                  isDown={index !== items.length - 1}
                  onChange={changeOrder(index)}
                />
                {items.length > 1 && (
                  <button
                    type="button"
                    onClick={deletePost(index)}
                    aria-label={
                      index > 0
                        ? followUpDeleteCopy.action
                        : t('delete_post_tooltip', 'Delete Post')
                    }
                    data-tooltip-id="tooltip"
                    data-tooltip-content={
                      index > 0
                        ? followUpDeleteCopy.action
                        : t('delete_post_tooltip', 'Delete Post')
                    }
                    className="cursor-pointer bg-transparent border-0 p-0 flex items-center rounded-[4px] text-[#FF3F3F] focus-visible:ring-2 focus-visible:ring-btnPrimary/60"
                  >
                    <TrashIcon aria-hidden="true" />
                  </button>
                )}
                {index > 0 && (
                  <DelayComponent currentIndex={index} currentDelay={g.delay} />
                )}
              </div>
            )}
          </div>
          {index > 0 &&
            current === 'global' &&
            unsupportedCommentPlatforms.length > 0 && (
              <p className="-mt-[12px] px-[12px] text-[12px] leading-[18px] text-newTableText">
                {t(
                  'comments_not_posted_to_platforms',
                  'Not posted to {{platforms}}: these platforms do not accept comments from Postmill',
                  { platforms: unsupportedCommentPlatforms.join(', ') }
                )}
              </p>
            )}
        </div>
      ))}
      {!canEdit && !isCreateSet && (
        <div className="flex flex-wrap items-center justify-between gap-[8px] text-[13px] text-newTableText">
          <span>
            {t(
              'using_same_text_as_all_channels',
              'Using the same text as All channels'
            )}
          </span>
          <Button
            secondary
            className="h-[32px] px-[12px] text-[13px]"
            onClick={() => addRemoveInternal(current)}
          >
            {t('customize_for_platform', 'Customize for {{platform}}', {
              platform: internalFromAll
                ? getChannelPlatformName(internalFromAll)
                : '',
            })}
          </Button>
        </div>
      )}
      </div>
    </Fragment>
  );
};

export const Editor: FC<{
  editorType?: 'none' | 'normal' | 'markdown' | 'html';
  totalPosts: number;
  value: string;
  num?: number;
  pictures?: any[];
  allValues?: any[];
  onChange: (value: string) => void;
  setImages?: (value: any[]) => void;
  appendImages?: (value: any[]) => boolean | void;
  /** Disable drop/paste uploads for fields that cannot store media (thread finisher). */
  disableMedia?: boolean;
  editable?: boolean;
  validateChars?: boolean;
  comments: boolean | 'no-media';
  identifier?: string;
  totalChars?: number;
  selectedIntegration: SelectedIntegrations[];
  dummy: boolean;
  chars: Record<string, number>;
  firstCommentTargets?: SelectedIntegrations[];
  moveDisabledReason?: string;
  childButton?: React.ReactNode;
  ariaLabel?: string;
  /** Owning post slot id in the composer store, when this editor is store-backed. */
  postId?: string;
  /** `current` integration id when the post belongs to a per-network draft. */
  draftIntegrationId?: string;
  /**
   * Bumped when the composer needs to refresh the rich-text document (for
   * example returning from a per-channel draft to global mode). Only the
   * TipTap surface remounts: this component and its in-flight uploader stay
   * alive, and uploads stay bound to the thread item's client key.
   */
  refreshKey?: number;
}> = (props) => {
  const {
    editorType = 'normal',
    allValues,
    pictures,
    setImages,
    num,
    identifier,
    appendImages,
    disableMedia,
    dummy,
    chars,
    childButton,
    comments,
    postId,
    draftIntegrationId,
    refreshKey,
  } = props;
  const [id] = useState(makeId(10));
  const [emojiPickerOpen, setEmojiPickerOpen] = useState(false);
  // The emoji picker is portaled to <body> (fixed) so the horizontally-scrolling
  // toolbar's overflow can't clip it.
  const emojiBtnRef = useRef<HTMLButtonElement>(null);
  const emojiPopRef = useRef<HTMLDivElement>(null);
  const [emojiPos, setEmojiPos] = useState<{ left: number; bottom: number } | null>(
    null
  );
  const toggleEmoji = useCallback(() => {
    if (!emojiPickerOpen && emojiBtnRef.current) {
      const r = emojiBtnRef.current.getBoundingClientRect();
      setEmojiPos({
        left: Math.max(8, Math.min(r.left - 50, window.innerWidth - 360)),
        bottom: window.innerHeight - r.top + 8,
      });
    }
    setEmojiPickerOpen((o) => !o);
  }, [emojiPickerOpen]);
  useEffect(() => {
    if (!emojiPickerOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        emojiBtnRef.current?.contains(target) ||
        emojiPopRef.current?.contains(target)
      ) {
        return;
      }
      setEmojiPickerOpen(false);
    };
    const onResize = () => setEmojiPickerOpen(false);
    document.addEventListener('mousedown', onDown);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('resize', onResize);
    };
  }, [emojiPickerOpen]);
  const t = useT();
  const toaster = useToaster();
  const fetch = useFetch();
  const [savedNotice, setSavedNotice] = useState<{ count: number } | null>(null);
  const [editorInstance, setEditorInstance] = useState<any>(null);
  const editorRef = useCallback(
    (instance: { editor: any } | null) => {
      setEditorInstance(instance?.editor ?? null);
    },
    []
  );
  const [loading, setLoading] = useState(false);

  // Fields that cannot store media (the thread finisher) must never start an
  // upload: the file would be saved to Files but could not be attached anywhere.
  const mediaDisabled = !!disableMedia || !appendImages;
  const notifyMediaUnavailable = useCallback(() => {
    toaster.show(
      t(
        'media_upload_not_available',
        "Media can't be added to this field. Add it to your post instead."
      ),
      'warning'
    );
  }, [toaster, t]);
  // Record the durable in-app notification for rows that persisted after the
  // editor unmounted or completed too late. The uploader already showed the
  // sticky Files toast with the destination folder, so this only owns the
  // persistent notification row.
  const recordLateSavedMediaNotice = useCallback(
    async (saved: any[]) => {
      const files = saved.filter((file) => file?.id);
      if (!files.length) return;
      try {
        await fetch('/files/saved-notice', {
          method: 'POST',
          body: JSON.stringify({ fileIds: files.map((file) => file.id) }),
        });
      } catch {
        // Best-effort: the uploader's toast still points at Files, so a failed
        // notice must not surface an upload error.
      }
    },
    [fetch]
  );
  // Some hosts (the thread finisher) intentionally have no media destination
  // and a host's append handler can fail after the upload has already persisted
  // the File row. Surface the media instead of losing it silently: toast +
  // inline notice + a persistent in-app notification that links to Files.
  const notifySavedToFiles = useCallback(
    async (result: any[]) => {
      const saved = (Array.isArray(result) ? result : []).filter(
        (item) => item && typeof item.id === 'string'
      );
      setSavedNotice({ count: Math.max(saved.length, 1) });
      toaster.show(
        t(
          'media_saved_to_files_notice',
          'Media was saved to Files because this field cannot attach it.'
        ),
        'warning',
        '/files',
        t('open_files', 'Open Files')
      );

      if (!saved.length) {
        return;
      }

      try {
        await fetch('/files/saved-notice', {
          method: 'POST',
          body: JSON.stringify({ fileIds: saved.map((item) => item.id) }),
        });
      } catch {
        // The toast and inline notice still tell the user where the file went.
      }
    },
    [fetch, toaster, t]
  );

  // The Uppy instance outlives this editor: a batch can finish after a rekey
  // (reorder/delete remount) or after the composer was closed. Resolve the
  // owning draft from the live store rather than from this component's mount
  // state, so a surviving draft still receives the media and only a genuinely
  // gone draft produces the late-upload notice.
  const attachToLiveDraft = useCallback(
    (files: any[]) => {
      if (!postId) {
        if (!appendImages) return false;
        return appendImages(files) !== false;
      }

      const state = useLaunchStore.getState();
      if (draftIntegrationId) {
        const integration = state.internal.find(
          (item) => item.integration.id === draftIntegrationId
        );
        if (
          !integration?.integrationValue.some((value) => value.key === postId)
        ) {
          return false;
        }
        return state.appendInternalValueMedia(draftIntegrationId, postId, files);
      }

      if (!state.global.some((value) => value.key === postId)) return false;
      return state.appendGlobalValueMedia(postId, files);
    },
    [appendImages, draftIntegrationId, postId]
  );

  const notifyLateUpload = useCallback(
    async (saved: any[]) => {
      const files = saved.filter((file) => file?.id);
      if (!files.length) return;

      toaster.show(
        t(
          'media_saved_after_leaving_composer',
          '{{count}} file(s) finished uploading to Files but could not be attached to your post. Open Files to find them.',
          { count: files.length }
        ),
        'warning',
        '/files',
        t('open_files', 'Open Files')
      );

      // The toast is immediate; the notification row keeps the completed upload
      // discoverable after it fades (or after a reload) in the header bell.
      await recordLateSavedMediaNotice(files);
    },
    [t, toaster, recordLateSavedMediaNotice]
  );

  // The Uppy instance outlives this editor, so a batch can complete after the
  // composer was closed or the user navigated away. Remember whether this
  // editor can still take the media before the uploader's callback fires.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const notifyUnattachedUpload = useCallback(
    (files: any[]) => {
      const saved = files.filter(
        (file) => file && typeof file === 'object' && file.id
      );
      if (!saved.length) {
        return;
      }

      // The rows are already durable in Files (the uploader saved them), but
      // they could not be attached to the post. A transient toast would be
      // gone before the user returns, so keep it up until dismissed and point
      // straight at Files.
      toaster.show(
        `${t('uploaded_n_files', 'Uploaded {{count}} file', {
          count: saved.length,
        })} — ${t('saved_to_files', 'Saved to Files')}`,
        'warning',
        '/files',
        t('open_in_files', 'Open in Files'),
        true
      );
    },
    [t, toaster]
  );

  const notifyTargetRemoved = useCallback(() => {
    toaster.show(
      t(
        'upload_target_removed',
        'The post this upload belonged to was removed, so the attachment was not added to another post.'
      ),
      'warning'
    );
  }, [toaster, t]);

  const uppy = useUppyUploader({
    onUploadSuccess: (result: any) => {
      if (mediaDisabled) {
        // The uploader has already persisted the file to Files, so surface it
        // with the same durable notice as an unattachable append: toast,
        // inline status, and persistent in-app notification. The uploader
        // removes only the completed batch's successful files; clearing the
        // whole queue here would drop a second batch that is still queued or
        // uploading.
        void notifySavedToFiles(result);
        return;
      }
      const files = Array.isArray(result) ? result : [];
      const saved = files.filter((file: any) => file?.id);
      // The payload snapshot has already been taken (submit). Appending now
      // would mutate a post that is already being saved, so surface the file
      // as saved to Files instead.
      if (useLaunchStore.getState().submissionPending) {
        if (saved.length) void notifyLateUpload(saved);
        return;
      }
      // Resolve by the thread item's client key, never by the slot index: a
      // reorder or delete can put a different item in the original slot before
      // a slow upload finishes. For store-backed editors resolve against the
      // live draft so a remounted editor still receives the media and only a
      // genuinely gone draft produces the late-upload notice. A reset composer
      // maps over an empty list, which used to look like a successful hand-off;
      // treat "not mounted" and "nothing was attached" as a failed delivery so
      // the completed media cannot disappear silently.
      const hasSavedFiles = saved.length > 0;
      try {
        const attached = postId
          ? attachToLiveDraft(files)
          : mountedRef.current &&
            !!appendImages &&
            appendImages(files) !== false;
        if (!attached) {
          if (postId) {
            // Store-backed target: the draft itself is gone, so tell the user
            // the media is safe in Files (or, if nothing was saved, that the
            // post was removed).
            if (hasSavedFiles) {
              void notifyLateUpload(files);
            } else {
              notifyTargetRemoved();
            }
          } else if (!mountedRef.current) {
            // Truly detached upload: the editor is gone, so keep the
            // persistent Files notice for the rows the uploader saved.
            if (hasSavedFiles) {
              notifyUnattachedUpload(files);
            }
          } else if (!hasSavedFiles || dummy) {
            // A mounted host whose appendImages reported the target deleted
            // must keep its removed-target warning. (The dummy modal owns its
            // append handler rather than a composer-store draft.)
            notifyTargetRemoved();
          } else {
            notifyUnattachedUpload(files);
          }
        }
      } catch (error) {
        // A host append handler can fail after the row was saved (see
        // KAN-1814). Never lose the media silently when that happens.
        console.error('Failed to attach uploaded media', error);
        void notifySavedToFiles(result);
      }
      // The uploader removes only the completed batch's successful files.
      // Clearing the whole queue here would delete a second batch that is
      // still queued or uploading.
    },
    onLateSavedMedia: (saved: any[]) => {
      void recordLateSavedMediaNotice(saved);
    },
    allowedFileTypes: 'image/*,video/mp4',
    // A failed file must not clear the siblings the upload endpoint already
    // saved; keep the batch so completion can deliver them.
    preserveFilesOnError: true,
    // The composer cannot show the failed file once its upload overlay hides,
    // so keep a persistent notice that names Files.
    notifySavedFilesOnPartialFailure: true,
    // The composer hides upload retry/cancel controls, so do not leave a
    // failed file in the queue for Uppy to retry silently on the next add.
    removeFailedFilesOnComplete: true,
    lateSaveNotice: COMPOSER_LATE_SAVE_NOTICE,
    onStart: () => {},
    onEnd: () => setLoading(false),
  });

  const onDrop = useCallback(
    (acceptedFiles: File[]) => {
      if (mediaDisabled) {
        notifyMediaUnavailable();
        return;
      }

      const totalSize = acceptedFiles.reduce((acc, file) => acc + file.size, 0);

      if (totalSize > MAX_UPLOAD_SIZE) {
        toaster.show(
          t(
            'upload_size_limit_exceeded',
            'Upload size limit exceeded. Maximum 1 GB per upload session.'
          ),
          'warning'
        );
        return;
      }

      setLoading(true);

      let addedFile = false;
      for (const file of acceptedFiles) {
        try {
          uppy.addFile(file);
          addedFile = true;
        } catch {
          // Uppy throws when onBeforeFileAdded rejects a file (for example a
          // duplicate still in the queue). That file starts no upload run, so
          // when nothing from this drop was added no onEnd will clear the
          // loading guard and every later drop would be refused.
        }
      }
      if (!addedFile) {
        setLoading(false);
      }
    },
    [uppy, toaster, t, mediaDisabled, notifyMediaUnavailable]
  );

  const paste = useCallback(
    async (event: ClipboardEvent | File[]) => {
      if (num > 0 && comments === 'no-media') {
        return;
      }
      // @ts-ignore
      const clipboardItems = event.clipboardData?.items;
      if (!clipboardItems) {
        return;
      }

      const files: File[] = [];
      // @ts-ignore
      for (const item of clipboardItems) {
        if (item.kind === 'file') {
          const file = item.getAsFile();
          if (file) {
            files.push(file);
          }
        }
      }

      if (files.length > 0 && mediaDisabled) {
        notifyMediaUnavailable();
        return;
      }

      const totalSize = files.reduce((acc, file) => acc + file.size, 0);

      if (totalSize > MAX_UPLOAD_SIZE) {
        toaster.show(
          t(
            'upload_size_limit_exceeded',
            'Upload size limit exceeded. Maximum 1 GB per upload session.'
          ),
          'warning'
        );
        return;
      }

      if (files.length > 0) {
        setLoading(true);
      }

      let addedFile = false;
      for (const file of files) {
        try {
          uppy.addFile(file);
          addedFile = true;
        } catch {
          // Same guard as a drop: a rejected paste starts no upload run, so
          // clear loading when nothing from this paste was added.
        }
      }
      if (files.length > 0 && !addedFile) {
        setLoading(false);
      }
    },
    [uppy, num, comments, toaster, t, mediaDisabled, notifyMediaUnavailable]
  );

  const { getRootProps, isDragActive } = useDropzone({
    onDrop: (files) => {
      if (loading) {
        toaster.show(
          t('upload_in_progress', 'Upload current in progress, please wait and then try again.'),
          'warning'
        );
        return;
      }
      onDrop(files);
    },
    noDrag: num > 0 && comments === 'no-media',
  });

  const valueWithoutHtml = useMemo(() => {
    return stripHtmlValidation('normal', props.value || '', true);
  }, [props.value]);

  const supportsCarousel = useMemo(
    () =>
      identifier && identifier !== 'global'
        ? PROVIDER_CAPABILITIES[identifier]?.carousel || false
        : props.selectedIntegration.some(
            ({ integration }) =>
              PROVIDER_CAPABILITIES[integration.identifier]?.carousel || false
          ),
    [identifier, props.selectedIntegration]
  );

  const addText = useCallback(
    (emoji: string) => {
      editorInstance?.commands?.insertContent(emoji);
      editorInstance?.commands?.focus();
    },
    [editorInstance]
  );

  const moveHashtags = useCallback(() => {
    const firstCommentTargets = props.firstCommentTargets || [];
    const targets = firstCommentTargets
      .map((target) => target.ref?.current)
      .filter(Boolean);
    if (
      !editorInstance ||
      targets.length !== firstCommentTargets.length ||
      !targets.length
    ) {
      return false;
    }

    const existingComments = targets.map((target) =>
      String(target.getFirstComment?.() || '')
    );
    const result = moveTrailingHashtagsToComment(editorInstance);
    if (!result) {
      toaster.show(
        t('no_trailing_hashtags', 'There are no trailing hashtags to move.'),
        'warning'
      );
      return false;
    }

    targets.forEach((target, index) => {
      target.setFirstComment(
        appendHashtagsToComment(existingComments[index], result.hashtags)
      );
    });
    toaster.show(t('hashtags_moved', 'Hashtags moved to first comment'), 'success');
    return {
      channels: firstCommentTargets.map((target) => target.integration.name),
    };
  }, [editorInstance, props.firstCommentTargets, t, toaster]);
  const insertFromContentTools = useCallback(
    (content: string, mode: ContentToolsInsertMode) =>
      insertContentToolsResult(editorInstance, content, mode),
    [editorInstance]
  );

  return (
    <Fragment key={editorType}>
      <div className="flex flex-col gap-[20px] flex-1 min-w-0 min-h-0">
        <div
          className={clsx(
            'relative flex-1 min-w-0 min-h-0 px-[12px] pt-[12px] pb-[12px] lg:custom:pt-[4px] lg:custom:pb-[4px] flex flex-col',
            num > 0 && 'rounded-bs-[0]!'
          )}
          id={id}
        >
        <div className="relative cursor-text flex flex-1 flex-col min-h-0">
          <div {...getRootProps()} className="flex flex-1 flex-col">
            <div
              className={clsx(
                'absolute left-0 top-0 w-full h-full bg-black/70 z-300 transition-all items-center justify-center flex text-white text-sm',
                !isDragActive ? 'pointer-events-none opacity-0' : 'opacity-100'
              )}
            >
              {mediaDisabled
                ? t(
                    'media_upload_not_available',
                    "Media can't be added to this field. Add it to your post instead."
                  )
                : t('drop_files_here_to_upload', 'Drop your files here to upload')}
            </div>
            <div className="px-[10px] pt-[10px] lg:custom:pt-[4px] bg-newBgColorInner rounded-t-[6px] relative z-99">
              <OnlyEditor
                key={refreshKey}
                value={props.value}
                editorType={editorType}
                editable={props.editable ?? true}
                onChange={props.onChange}
                paste={paste}
                ariaLabel={props.ariaLabel}
                ref={editorRef}
              />
            </div>
            <button
              type="button"
              aria-label={t('focus_editor', 'Focus editor')}
              className="bg-newBgColorInner flex-1 text-left"
              onClick={() => {
                if (editorInstance?.isFocused) {
                  return;
                }
                editorInstance?.commands?.focus('end');
              }}
            />
            {!mediaDisabled && (
              <div className="w-full pointer-events-none">
                <div className="w-full h-[46px] overflow-hidden absolute left-0 bg-newBgColorInner uppyChange">
                  <Dashboard
                    height={46}
                    uppy={uppy}
                    id={`prog-${num}`}
                    showProgressDetails={true}
                    hideUploadButton={true}
                    hideRetryButton={true}
                    hidePauseResumeButton={true}
                    hideCancelButton={true}
                    hideProgressAfterFinish={true}
                  />
                </div>
              </div>
            )}
            <button
              type="button"
              aria-label={t('focus_editor', 'Focus editor')}
              className="w-full h-[46px] bg-newBgColorInner"
              onClick={() => {
                if (editorInstance?.isFocused) {
                  return;
                }
                editorInstance?.commands?.focus('end');
              }}
            />
            <div className="flex bg-newBgColorInner rounded-b-[6px] cursor-default">
              {setImages && (
                <MultiFileComponent
                  carousel={supportsCarousel}
                  mediaNotAvailable={num > 0 && comments === 'no-media'}
                  allData={allValues}
                  text={valueWithoutHtml}
                  onContentToolsInsert={insertFromContentTools}
                  label={t('attachments', 'Attachments')}
                  description=""
                  value={props.pictures}
                  dummy={dummy}
                  name="image"
                  information={
                    <InformationComponent
                      isPicture={pictures?.length > 0}
                      chars={chars}
                      totalChars={valueWithoutHtml.length}
                      totalAllowedChars={props.totalChars}
                      text={valueWithoutHtml}
                    />
                  }
                  toolBar={
                    <div className="flex gap-[5px] items-center">
                      <SignatureBox
                        editor={editorInstance}
                        appendImages={appendImages}
                      />
                      <AiHashtags
                        content={valueWithoutHtml}
                        platform={identifier}
                        onSelect={(tags) => insertHashtagsAtEnd(editorInstance, tags)}
                        onMoveToFirstComment={props.firstCommentTargets ? moveHashtags : undefined}
                        moveDisabledReason={props.moveDisabledReason}
                      />
                      {editorType !== 'none' && (
                        <TextStylePicker editor={editorInstance}>
                          {(editorType === 'markdown' ||
                            editorType === 'html') &&
                            supportsRichTextFormatting(identifier) && (
                              <>
                                <MenuItem label={t('link', 'Link')}>
                                  <AComponent
                                    editor={editorInstance}
                                    currentValue={props.value!}
                                  />
                                </MenuItem>
                                <MenuItem label={t('bullets', 'Bullets')}>
                                  <Bullets
                                    editor={editorInstance}
                                    currentValue={props.value!}
                                  />
                                </MenuItem>
                                <MenuItem label={t('heading', 'Heading')}>
                                  <HeadingComponent
                                    editor={editorInstance}
                                    currentValue={props.value!}
                                  />
                                </MenuItem>
                              </>
                            )}
                        </TextStylePicker>
                      )}
                      <button
                        type="button"
                        ref={emojiBtnRef}
                        data-tooltip-id="tooltip"
                        data-tooltip-content={t('insert_emoji', 'Insert Emoji')}
                        aria-label={t('insert_emoji', 'Insert Emoji')}
                        className="select-none rounded-[6px] w-[30px] h-[30px] bg-newColColor flex justify-center items-center shrink-0"
                        onClick={toggleEmoji}
                      >
                        <EmojiIcon />
                      </button>
                      {emojiPickerOpen &&
                        emojiPos &&
                        typeof document !== 'undefined' &&
                        createPortal(
                          <div
                            ref={emojiPopRef}
                            style={{
                              position: 'fixed',
                              left: emojiPos.left,
                              bottom: emojiPos.bottom,
                              zIndex: 500,
                            }}
                          >
                            <EmojiPicker
                              height={400}
                              theme={
                                (storageGet('local', 'mode') as Theme) ||
                                Theme.DARK
                              }
                              onEmojiClick={(e) => {
                                addText(e.emoji);
                                setEmojiPickerOpen(false);
                              }}
                              open={true}
                            />
                          </div>,
                          document.body
                        )}
                    </div>
                  }
                  onChange={(value) => {
                    setImages(value.target.value);
                  }}
                  onOpen={() => {}}
                  onClose={() => {}}
                />
              )}
            </div>
            <div>{childButton}</div>
          </div>
        </div>
        {savedNotice && (
          <div
            role="status"
            className="flex flex-wrap items-center gap-[6px] rounded-[6px] border border-newTableBorder bg-newBgColorInner px-[10px] py-[8px] text-[12px] text-textColor"
          >
            <span>
              {t(
                'media_saved_to_files_inline',
                '{{count}} upload(s) were saved to Files because this field cannot attach media.',
                { count: savedNotice.count }
              )}
            </span>
            <a
              href="/files"
              className="font-medium text-btnPrimaryAccent underline"
            >
              {t('open_files', 'Open Files')}
            </a>
          </div>
        )}
      </div>
    </div>
    </Fragment>
  );
};

export const OnlyEditor = forwardRef<
  any,
  {
    editorType: 'none' | 'normal' | 'markdown' | 'html';
    value: string;
    editable: boolean;
    onChange: (value: string) => void;
    paste?: (event: ClipboardEvent | File[]) => void;
    ariaLabel?: string;
  }
>(({ editorType, value, editable, onChange, paste, ariaLabel }, ref) => {
  const t = useT();
  const fetch = useFetch();

  const { internal } = useLaunchStore(
    useShallow((state) => ({
      internal: state.internal.find((p) => p.integration.id === state.current),
    }))
  );

  const loadList = useCallback(
    async (query: string) => {
      if (query.length < 2) {
        return [];
      }

      if (!internal?.integration.id) {
        return [];
      }

      try {
        const load = await fetch('/integrations/mentions', {
          method: 'POST',
          body: JSON.stringify({
            name: 'mention',
            id: internal.integration.id,
            data: { query },
          }),
        });

        const result = await load.json();
        return result;
      } catch (error) {
        console.error('Error loading mentions:', error);
        return [];
      }
    },
    [internal, fetch]
  );

  const editor = useEditor({
    extensions: [
      Document,
      Paragraph,
      Text,
      Underline,
      Bold,
      ItalicMark,
      StrikeMark,
      MonospaceMark,
      SocialTextStyleMark,
      BulletList,
      ListItem,
      Placeholder.configure({
        placeholder: t('write_something', 'Write something …'),
        emptyEditorClass: 'is-editor-empty',
      }),
      ...(editorType === 'html' || editorType === 'markdown'
        ? [
            Link.configure({
              openOnClick: false,
              autolink: true,
              defaultProtocol: 'https',
              protocols: ['http', 'https'],
              isAllowedUri: (url, ctx) => {
                try {
                  // prevent transforming plain emails like foo@bar.com into links
                  const trimmed = String(url).trim();
                  const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
                  if (emailPattern.test(trimmed)) {
                    return false;
                  }

                  // construct URL
                  const parsedUrl = url.includes(':')
                    ? new URL(url)
                    : new URL(`${ctx.defaultProtocol}://${url}`);

                  // use default validation
                  if (!ctx.defaultValidate(parsedUrl.href)) {
                    return false;
                  }

                  // disallowed protocols
                  const disallowedProtocols = ['ftp', 'file', 'mailto'];
                  const protocol = parsedUrl.protocol.replace(':', '');

                  if (disallowedProtocols.includes(protocol)) {
                    return false;
                  }

                  // only allow protocols specified in ctx.protocols
                  const allowedProtocols = ctx.protocols.map((p) =>
                    typeof p === 'string' ? p : p.scheme
                  );

                  if (!allowedProtocols.includes(protocol)) {
                    return false;
                  }

                  // all checks have passed
                  return true;
                } catch {
                  return false;
                }
              },
              shouldAutoLink: (url) => {
                try {
                  // prevent auto-linking of plain emails like foo@bar.com
                  const trimmed = String(url).trim();
                  const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
                  if (emailPattern.test(trimmed)) {
                    return false;
                  }

                  // construct URL
                  const parsedUrl = url.includes(':')
                    ? new URL(url)
                    : new URL(`https://${url}`);

                  // only auto-link if the domain is not in the disallowed list
                  const disallowedDomains = [
                    'example-no-autolink.com',
                    'another-no-autolink.com',
                  ];
                  const domain = parsedUrl.hostname;

                  return !disallowedDomains.includes(domain);
                } catch {
                  return false;
                }
              },
            }),
          ]
        : []),
      ...(internal?.integration?.id
        ? [
            Mention.configure({
              HTMLAttributes: {
                class: 'mention',
              },
              renderHTML({ options, node }) {
                return [
                  'span',
                  mergeAttributes(options.HTMLAttributes, {
                    'data-mention-id': node.attrs.id || '',
                    'data-mention-label': node.attrs.label || '',
                  }),
                  `@${node.attrs.label}`,
                ];
              },
              suggestion: suggestion(loadList),
            }),
          ]
        : []),
      // After Mention on purpose: TipTap resolves keyboard shortcuts in
      // extension order, so the @-suggestion popup keeps Escape and the arrow
      // keys while it is open.
      GhostCompletion,
      SocialTextDecoration,
      ...(editorType === 'html' || editorType === 'markdown'
        ? [
            Heading.configure({
              levels: [1, 2, 3],
            }),
          ]
        : []),
      History.configure({
        depth: 100, // default is 100
        newGroupDelay: 100, // default is 500ms
      }),
    ],
    content: value || '',
    editable,
    shouldRerenderOnTransaction: true,
    immediatelyRender: false,
    editorProps: {
      attributes: {
        // A contenteditable `<div>` has the generic role, which forbids a name
        // (axe: aria-prohibited-attr). `textbox` is the role an editable field
        // should expose and is where aria-label/aria-multiline belong.
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': ariaLabel ?? t('post_content', 'Post content'),
      },
    },
    // @ts-ignore
    onPaste: paste,
    onUpdate: (innerProps) => {
      onChange?.(innerProps.editor.getHTML());
    },
  });

  useEffect(() => {
    editor?.setEditable(editable);
  }, [editor, editable]);

  // Owns the debounce + request for the ghost text the extension renders.
  useGhostCompletion(editor);

  useImperativeHandle(ref, () => ({
    editor,
  }));

  return <EditorContent editor={editor} data-composer-content />;
});
OnlyEditor.displayName = 'OnlyEditor';
