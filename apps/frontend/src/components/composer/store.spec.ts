import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useLaunchStore } from './store';
import {
  applyDesignFormatMatches,
  designAttachmentKey,
  designSelectionKey,
} from './design-format-matching';

const integration = (id: string) =>
  ({ id, name: `Channel ${id}`, identifier: 'twitter' } as any);

const resetStore = () => {
  useLaunchStore.getState().reset();
};

describe('useLaunchStore', () => {
  beforeEach(() => resetStore());

  describe('reset', () => {
    it('uses the current default date after the clock advances', () => {
      const moduleLoadTime = useLaunchStore.getState().date.valueOf();
      const advancedTime = moduleLoadTime + 6 * 60 * 60 * 1000;
      vi.useFakeTimers();

      try {
        vi.setSystemTime(advancedTime);
        useLaunchStore.getState().reset();

        expect(useLaunchStore.getState().date.valueOf()).toBe(advancedTime);
      } finally {
        vi.useRealTimers();
      }
    });
    it('keeps the first live owner and hands off only when it releases', () => {
      const store = useLaunchStore;
      store.getState().setGlobalValue([
        { id: 'draft', key: 'draft', content: 'Owner draft', delay: 0, media: [] },
      ]);
      store.getState().claimComposerInstance('first');
      store.getState().claimComposerInstance('second');
      expect(store.getState().activeComposerInstanceId).toBe('first');

      store.getState().reset({ instanceId: 'second' });
      expect(store.getState().global[0]?.content).toBe('Owner draft');

      store.getState().releaseComposerInstance('first');
      expect(store.getState().activeComposerInstanceId).toBe('second');
      store.getState().reset({ instanceId: 'second' });
      expect(store.getState().global).toEqual([]);

      store.getState().releaseComposerInstance('second');
      expect(store.getState().activeComposerInstanceId).toBeNull();
    });
  });

  describe('addOrRemoveSelectedIntegration (0.12 null guard)', () => {
    it('does not throw when passed an undefined integration', () => {
      expect(() =>
        useLaunchStore.getState().addOrRemoveSelectedIntegration(
          undefined as any,
          {}
        )
      ).not.toThrow();
    });

    it('selects, then deselects, clearing matching internal entries (4.5d)', () => {
      const store = useLaunchStore;
      const int = integration('a');

      store.getState().addOrRemoveSelectedIntegration(int, { foo: 1 });
      expect(store.getState().selectedIntegrations).toHaveLength(1);

      // Switch channel A to internal (per-channel) mode.
      store.getState().addRemoveInternal('a');
      expect(
        store.getState().internal.some((i) => i.integration.id === 'a')
      ).toBe(true);

      // Deselecting the channel must also drop its stale internal customization.
      store.getState().addOrRemoveSelectedIntegration(int, {});
      expect(store.getState().selectedIntegrations).toHaveLength(0);
      expect(
        store.getState().internal.some((i) => i.integration.id === 'a')
      ).toBe(false);
    });

    // Regression: the composer editor returns null when `loaded` is false and
    // nothing ever re-set it — removing a channel made the editor invisible
    // until a full reload.
    it('keeps loaded=true and resets current to global when the current channel is removed', () => {
      const store = useLaunchStore;
      const int = integration('a');

      store.getState().addOrRemoveSelectedIntegration(int, {});
      store.getState().setCurrent('a');
      expect(store.getState().current).toBe('a');

      store.getState().addOrRemoveSelectedIntegration(int, {});
      expect(store.getState().current).toBe('global');
      expect(store.getState().loaded).toBe(true);
    });
  });

  describe('addRemoveInternal (4.5d guard)', () => {
    it('is a no-op when the integration is not selected', () => {
      const store = useLaunchStore;
      const before = store.getState().internal;
      expect(() => store.getState().addRemoveInternal('missing')).not.toThrow();
      expect(store.getState().internal).toEqual(before);
    });
  });

  describe('addInternalValue initialization', () => {
    it('uses the loaded channel when the editor initializes before selection', () => {
      const store = useLaunchStore;
      const int = integration('a');
      const value = [
        {
          id: 'post-1',
          key: 'post-key-1',
          content: 'Existing post',
          delay: 0,
          media: [] as never[],
        },
      ];

      store.getState().setAllIntegrations([int]);
      expect(() =>
        store.getState().addInternalValue(0, int.id, value)
      ).not.toThrow();
      expect(store.getState().internal).toEqual([
        expect.objectContaining({ integration: int, integrationValue: value }),
      ]);

      store.getState().addOrRemoveSelectedIntegration(int, {});
      expect(store.getState().selectedIntegrations).toHaveLength(1);
      expect(store.getState().internal[0].integrationValue).toEqual(value);
    });
  });

  describe('provider validation', () => {
    it('publishes errors, skips identical writes, and clears them on deselection', () => {
      const store = useLaunchStore;
      const int = integration('dribbble-1');
      store.getState().addOrRemoveSelectedIntegration(int, {});
      store.getState().setProviderValidation(int.id, {
        valid: false,
        errors: ['Title is required'],
      });
      const first = store.getState().providerValidation;

      store.getState().setProviderValidation(int.id, {
        valid: false,
        errors: ['Title is required'],
      });
      expect(store.getState().providerValidation).toBe(first);

      store.getState().setProviderValidation(int.id, {
        valid: true,
        errors: [],
      });
      expect(store.getState().providerValidation[int.id]).toEqual({
        valid: true,
        errors: [],
      });

      store.getState().addOrRemoveSelectedIntegration(int, {});
      expect(store.getState().providerValidation[int.id]).toBeUndefined();
    });

    it('resets validation with the rest of the composer', () => {
      useLaunchStore.getState().setProviderValidation('channel-1', {
        valid: false,
        errors: ['Title is required'],
      });
      useLaunchStore.getState().reset();
      expect(useLaunchStore.getState().providerValidation).toEqual({});
    });
  });

  describe('reset', () => {
    // Regression (KAN-748): `repeater` was absent from initialState, so
    // `reset()` preserved the previous post's repeat interval and a new post
    // could be created as repeating without the user choosing it.
    it('clears the previous post repeat interval', () => {
      useLaunchStore.getState().setRepeater(7);
      expect(useLaunchStore.getState().repeater).toBe(7);

      useLaunchStore.getState().reset();

      expect(useLaunchStore.getState().repeater).toBeUndefined();
    });
  });

  describe('thread item identity (client key, ids stay pinned to slots)', () => {
    const seed = () =>
      useLaunchStore.getState().setGlobalValue([
        { id: 'id-1', key: 'key-1', content: 'A', delay: 0, media: [] },
        { id: 'id-2', key: 'key-2', content: 'B', delay: 0, media: [] },
        { id: 'id-3', key: 'key-3', content: 'C', delay: 0, media: [] },
      ]);

    it('keeps ids pinned to their slots when reordering, moving the key with the content', () => {
      const store = useLaunchStore;
      seed();

      store.getState().changeOrderGlobal(0, 'down');

      const global = store.getState().global;
      expect(global.map((g) => g.id)).toEqual(['id-1', 'id-2', 'id-3']);
      expect(global.map((g) => g.key)).toEqual(['key-2', 'key-1', 'key-3']);
      expect(global.map((g) => g.content)).toEqual(['B', 'A', 'C']);
    });

    it('attaches an upload to the key it started with after a reorder', () => {
      const store = useLaunchStore;
      seed();
      // Upload starts for A (slot 0), then A moves down to slot 1.
      store.getState().changeOrderGlobal(0, 'down');

      const attached = store
        .getState()
        .appendGlobalValueMedia('key-1', [{ id: 'media-1', path: '/m' }]);

      expect(attached).toBe(true);
      const global = store.getState().global;
      expect(global[1]).toMatchObject({ id: 'id-2', key: 'key-1', content: 'A' });
      expect(global[1].media).toEqual([{ id: 'media-1', path: '/m' }]);
      // The item now occupying the upload's original slot never receives it.
      expect(global[0]).toMatchObject({ id: 'id-1', key: 'key-2', content: 'B' });
      expect(global[0].media).toEqual([]);
    });

    it('keeps ids pinned to slot position while content shifts up on delete', () => {
      const store = useLaunchStore;
      seed();

      store.getState().deleteGlobalValue(1); // delete middle (B)

      const global = store.getState().global;
      expect(global.map((g) => g.id)).toEqual(['id-1', 'id-2']);
      // Content (and its key) shifted up onto the surviving ids.
      expect(global.map((g) => g.content)).toEqual(['A', 'C']);
      expect(global.map((g) => g.key)).toEqual(['key-1', 'key-3']);
    });

    it('does not attach media when the keyed item was deleted', () => {
      const store = useLaunchStore;
      seed();
      store.getState().deleteGlobalValue(0); // delete A while its upload runs

      const attached = store
        .getState()
        .appendGlobalValueMedia('key-1', [{ id: 'media-1', path: '/m' }]);

      expect(attached).toBe(false);
      expect(store.getState().global.flatMap((g) => g.media)).toEqual([]);
    });

    it('keeps per-channel keys through reorder, delete and upload', () => {
      const store = useLaunchStore;
      const int = integration('a');
      store.getState().setAllIntegrations([int]);
      store.getState().addInternalValue(0, int.id, [
        { id: 'int-1', key: 'int-key-1', content: 'A', delay: 0, media: [] },
        { id: 'int-2', key: 'int-key-2', content: 'B', delay: 0, media: [] },
      ]);

      store.getState().changeOrderInternal(int.id, 1, 'up');
      expect(
        store.getState().internal[0].integrationValue.map((v) => v.id)
      ).toEqual(['int-1', 'int-2']);
      expect(
        store.getState().internal[0].integrationValue.map((v) => v.key)
      ).toEqual(['int-key-2', 'int-key-1']);

      expect(
        store
          .getState()
          .appendInternalValueMedia(int.id, 'int-key-1', [
            { id: 'media-1', path: '/m' },
          ])
      ).toBe(true);
      expect(
        store.getState().internal[0].integrationValue.find(
          (v) => v.key === 'int-key-1'
        )?.media
      ).toEqual([{ id: 'media-1', path: '/m' }]);

      store.getState().deleteInternalValue(int.id, 1); // delete A's content
      expect(
        store
          .getState()
          .appendInternalValueMedia(int.id, 'int-key-1', [
            { id: 'media-2', path: '/m2' },
          ])
      ).toBe(false);
    });
  });

  describe('composer lock ownership', () => {
    it('keeps the lock while another owner still holds it', () => {
      const store = useLaunchStore;

      store.getState().acquireLock('uploader-a');
      store.getState().acquireLock('uploader-b');
      expect(store.getState().locked).toBe(true);
      expect(store.getState().lockedBy).toEqual(['uploader-a', 'uploader-b']);
      expect(store.getState().hasPendingOperations()).toBe(true);

      store.getState().releaseLock('uploader-a');
      expect(store.getState().locked).toBe(true);
      expect(store.getState().lockedBy).toEqual(['uploader-b']);
      expect(store.getState().hasPendingOperations()).toBe(true);

      store.getState().releaseLock('uploader-b');
      expect(store.getState().locked).toBe(false);
      expect(store.getState().lockedBy).toEqual([]);
      expect(store.getState().hasPendingOperations()).toBe(false);
    });

    it('ignores a release from an owner whose lock was already reset', () => {
      const store = useLaunchStore;

      store.getState().acquireLock('uploader-a');
      store.getState().reset();
      store.getState().acquireLock('uploader-b');

      // A stale uploader A settling after the composer reset must not unlock B.
      store.getState().releaseLock('uploader-a');
      expect(store.getState().locked).toBe(true);
      expect(store.getState().lockedBy).toEqual(['uploader-b']);
    });

    it('is idempotent when the same owner acquires twice', () => {
      const store = useLaunchStore;

      store.getState().acquireLock('uploader-a');
      store.getState().acquireLock('uploader-a');
      expect(store.getState().lockedBy).toEqual(['uploader-a']);

      store.getState().releaseLock('uploader-a');
      expect(store.getState().locked).toBe(false);
    });
  });

  describe('append media reports whether it was delivered', () => {
    const media = [{ id: 'media-1', path: '/media-1.png' }];

    it('returns true and appends when the global post still exists', () => {
      const store = useLaunchStore;
      store.getState().setGlobalValue([
        { id: 'post-1', key: 'post-key-1', content: 'A', delay: 0, media: [] },
      ]);

      expect(
        store.getState().appendGlobalValueMedia('post-key-1', media)
      ).toBe(true);
      expect(store.getState().global[0].media).toEqual(media);
    });

    it('returns false instead of silently dropping media after a reset', () => {
      const store = useLaunchStore;
      store.getState().setGlobalValue([
        { id: 'post-1', key: 'post-key-1', content: 'A', delay: 0, media: [] },
      ]);
      store.getState().reset();

      expect(
        store.getState().appendGlobalValueMedia('post-key-1', media)
      ).toBe(false);
      expect(store.getState().global).toEqual([]);
    });

    it('returns true only for an existing channel post', () => {
      const store = useLaunchStore;
      const int = integration('a');
      store.getState().setAllIntegrations([int]);
      store.getState().addInternalValue(0, int.id, [
        { id: 'post-1', key: 'int-key-1', content: 'A', delay: 0, media: [] },
      ]);

      expect(
        store.getState().appendInternalValueMedia(int.id, 'int-key-1', media)
      ).toBe(true);
      expect(
        store.getState().appendInternalValueMedia(int.id, 'missing-key', media)
      ).toBe(false);
      expect(
        store.getState().appendInternalValueMedia('missing', 'int-key-1', media)
      ).toBe(false);
    });
  });

  describe('submissionPending', () => {
    it('marks the payload as frozen and clears on reset', () => {
      const store = useLaunchStore;

      store.getState().setSubmissionPending(true);
      expect(store.getState().submissionPending).toBe(true);

      store.getState().reset();
      expect(store.getState().submissionPending).toBe(false);
    });
  });
});


describe('useLaunchStore Designer assignments', () => {
  const catalog = {
    design: { id: 'design-1', name: 'Launch' },
    sourceFileId: 'file-ig',
    sourceOutputId: 'ig',
    formats: [
      {
        outputId: 'ig', formatId: 'ig-portrait', name: 'IG', width: 1080, height: 1350,
        provider: 'instagram', category: 'social', file: { id: 'file-ig', path: '/ig.png' },
      },
      {
        outputId: 'fb', formatId: 'fb-post', name: 'Facebook', width: 1200, height: 630,
        provider: 'facebook', category: 'social', file: { id: 'file-fb', path: '/fb.png' },
      },
      {
        outputId: 'story', formatId: 'ig-story', name: 'Story', width: 1080, height: 1920,
        provider: 'instagram', category: 'story', file: { id: 'file-story', path: '/story.png' },
      },
    ],
  } as const;

  beforeEach(() => resetStore());

  it('freezes the effective matched media only when entering explicit channel editing', () => {
    const channel = { ...integration('facebook-channel'), identifier: 'facebook' };
    useLaunchStore.getState().setGlobalValue([
      { id: 'value-1', key: 'value-key-1', content: 'Shared', delay: 0, media: [{ id: 'file-ig', path: '/ig.png' }] },
    ]);
    useLaunchStore.getState().addOrRemoveSelectedIntegration(channel, {});
    useLaunchStore.getState().setDesignAttachment(
      designAttachmentKey('value-1', 'file-ig'),
      catalog as any,
    );

    expect(useLaunchStore.getState().internal).toEqual([]);
    useLaunchStore.getState().addRemoveInternal(channel.id);

    expect(useLaunchStore.getState().internal[0].integrationValue[0]).toMatchObject({
      content: 'Shared',
      media: [{ id: 'file-fb', path: '/fb.png' }],
    });
  });

  it('clears catalogs and manual selections when the source media is removed', () => {
    const attachmentKey = designAttachmentKey('value-1', 'file-ig');
    useLaunchStore.getState().setGlobalValue([
      { id: 'value-1', key: 'value-key-1', content: '', delay: 0, media: [{ id: 'file-ig', path: '/ig.png' }] },
    ]);
    useLaunchStore.getState().setDesignAttachment(attachmentKey, catalog as any);
    useLaunchStore.getState().setDesignManualSelection(attachmentKey, 'channel-1', 'fb');

    useLaunchStore.getState().setGlobalValueMedia(0, []);

    expect(useLaunchStore.getState().designAttachments).toEqual({});
    expect(useLaunchStore.getState().designManualSelections).toEqual({});
  });

  it('prunes manual selections and post types on channel deselection', () => {
    const channel = integration('channel-1');
    const attachmentKey = designAttachmentKey('value-1', 'file-ig');
    useLaunchStore.getState().addOrRemoveSelectedIntegration(channel, {});
    useLaunchStore.getState().setDesignManualSelection(attachmentKey, channel.id, 'fb');
    useLaunchStore.getState().setChannelPostType(channel.id, 'story');
    expect(useLaunchStore.getState().designManualSelections[
      designSelectionKey(attachmentKey, channel.id)
    ]).toBe('fb');

    useLaunchStore.getState().addOrRemoveSelectedIntegration(channel, {});

    expect(useLaunchStore.getState().designManualSelections).toEqual({});
    expect(useLaunchStore.getState().channelPostTypes).toEqual({});
  });

  it('carries catalogs and manual choices with their media when thread items reorder', () => {
    const store = useLaunchStore;
    store.getState().setGlobalValue([
      { id: 'value-1', key: 'value-1', content: 'First', delay: 0, media: [{ id: 'file-ig', path: '/ig.png' }] },
      { id: 'value-2', key: 'value-2', content: 'Second', delay: 0, media: [{ id: 'plain', path: '/plain.png' }] },
    ]);
    const attachmentKey = designAttachmentKey('value-1', 'file-ig');
    store.getState().setDesignAttachment(attachmentKey, catalog as any);
    store.getState().setDesignManualSelection(attachmentKey, 'ig-channel', 'story');

    store.getState().changeOrderGlobal(0, 'down');

    const movedAttachmentKey = designAttachmentKey('value-2', 'file-ig');
    expect(store.getState().global[0].media[0].id).toBe('plain');
    expect(store.getState().global[1].media[0].id).toBe('file-ig');
    expect(store.getState().designAttachments[movedAttachmentKey]).toEqual(catalog);
    expect(store.getState().designAttachments[attachmentKey]).toBeUndefined();
    expect(store.getState().designManualSelections[
      designSelectionKey(movedAttachmentKey, 'ig-channel')
    ]).toBe('story');
    expect(store.getState().designManualSelections[
      designSelectionKey(attachmentKey, 'ig-channel')
    ]).toBeUndefined();

    const submission = applyDesignFormatMatches(
      store.getState().global,
      store.getState().designAttachments,
      'ig-channel',
      'instagram',
      'post',
      store.getState().designManualSelections,
    );
    expect(submission[1].media[0]).toMatchObject({
      id: 'file-story',
      designFormat: { outputId: 'story', manual: true },
    });
  });

  it('carries catalogs and manual choices with surviving media when an earlier thread item is deleted', () => {
    const store = useLaunchStore;
    store.getState().setGlobalValue([
      { id: 'value-1', key: 'value-1', content: 'First', delay: 0, media: [{ id: 'plain', path: '/plain.png' }] },
      { id: 'value-2', key: 'value-2', content: 'Second', delay: 0, media: [{ id: 'file-ig', path: '/ig.png' }] },
      { id: 'value-3', key: 'value-3', content: 'Third', delay: 0, media: [{ id: 'other', path: '/other.png' }] },
    ]);
    const attachmentKey = designAttachmentKey('value-2', 'file-ig');
    store.getState().setDesignAttachment(attachmentKey, catalog as any);
    store.getState().setDesignManualSelection(attachmentKey, 'ig-channel', 'story');

    store.getState().deleteGlobalValue(0);

    const movedAttachmentKey = designAttachmentKey('value-1', 'file-ig');
    expect(store.getState().global.map((value) => value.id)).toEqual(['value-1', 'value-2']);
    expect(store.getState().designAttachments[movedAttachmentKey]).toEqual(catalog);
    expect(store.getState().designAttachments[attachmentKey]).toBeUndefined();
    expect(store.getState().designManualSelections[
      designSelectionKey(movedAttachmentKey, 'ig-channel')
    ]).toBe('story');

    const submission = applyDesignFormatMatches(
      store.getState().global,
      store.getState().designAttachments,
      'ig-channel',
      'instagram',
      'post',
      store.getState().designManualSelections,
    );
    expect(submission[0].media[0]).toMatchObject({
      id: 'file-story',
      designFormat: { outputId: 'story', manual: true },
    });
  });

  it('drops a deleted thread item\'s catalogs and manual choices', () => {
    const store = useLaunchStore;
    store.getState().setGlobalValue([
      { id: 'value-1', key: 'value-1', content: 'First', delay: 0, media: [{ id: 'file-ig', path: '/ig.png' }] },
      { id: 'value-2', key: 'value-2', content: 'Second', delay: 0, media: [{ id: 'plain', path: '/plain.png' }] },
    ]);
    const attachmentKey = designAttachmentKey('value-1', 'file-ig');
    store.getState().setDesignAttachment(attachmentKey, catalog as any);
    store.getState().setDesignManualSelection(attachmentKey, 'ig-channel', 'story');

    store.getState().deleteGlobalValue(0);

    expect(store.getState().designAttachments).toEqual({});
    expect(store.getState().designManualSelections).toEqual({});
  });
});


describe('deleteGlobalValue (4.5g documented id-reuse)', () => {
  it('keeps ids pinned to slot position while content shifts up', () => {
    const store = useLaunchStore;
    store.getState().setGlobalValue([
      { id: 'id-1', key: 'id-1', content: 'A', delay: 0, media: [] },
      { id: 'id-2', key: 'id-2', content: 'B', delay: 0, media: [] },
      { id: 'id-3', key: 'id-3', content: 'C', delay: 0, media: [] },
    ]);

    store.getState().deleteGlobalValue(1);

    const global = store.getState().global;
    expect(global.map((g) => g.id)).toEqual(['id-1', 'id-2']);
    expect(global.map((g) => g.content)).toEqual(['A', 'C']);
  });
});
