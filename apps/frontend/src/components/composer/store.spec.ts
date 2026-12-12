import { describe, it, expect, beforeEach } from 'vitest';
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
        { id: 'post-1', content: 'Existing post', delay: 0, media: [] },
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

  describe('deleteGlobalValue (4.5g documented id-reuse)', () => {
    it('keeps ids pinned to slot position while content shifts up', () => {
      const store = useLaunchStore;
      store.getState().setGlobalValue([
        { id: 'id-1', content: 'A', delay: 0, media: [] },
        { id: 'id-2', content: 'B', delay: 0, media: [] },
        { id: 'id-3', content: 'C', delay: 0, media: [] },
      ]);

      store.getState().deleteGlobalValue(1); // delete middle (B)

      const global = store.getState().global;
      expect(global.map((g) => g.id)).toEqual(['id-1', 'id-2']);
      // Content shifted up onto the surviving ids — the deliberate behavior.
      expect(global.map((g) => g.content)).toEqual(['A', 'C']);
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
      { id: 'value-1', content: 'Shared', delay: 0, media: [{ id: 'file-ig', path: '/ig.png' }] },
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
      { id: 'value-1', content: '', delay: 0, media: [{ id: 'file-ig', path: '/ig.png' }] },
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
      { id: 'value-1', content: 'First', delay: 0, media: [{ id: 'file-ig', path: '/ig.png' }] },
      { id: 'value-2', content: 'Second', delay: 0, media: [{ id: 'plain', path: '/plain.png' }] },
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
      { id: 'value-1', content: 'First', delay: 0, media: [{ id: 'plain', path: '/plain.png' }] },
      { id: 'value-2', content: 'Second', delay: 0, media: [{ id: 'file-ig', path: '/ig.png' }] },
      { id: 'value-3', content: 'Third', delay: 0, media: [{ id: 'other', path: '/other.png' }] },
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
      { id: 'value-1', content: 'First', delay: 0, media: [{ id: 'file-ig', path: '/ig.png' }] },
      { id: 'value-2', content: 'Second', delay: 0, media: [{ id: 'plain', path: '/plain.png' }] },
    ]);
    const attachmentKey = designAttachmentKey('value-1', 'file-ig');
    store.getState().setDesignAttachment(attachmentKey, catalog as any);
    store.getState().setDesignManualSelection(attachmentKey, 'ig-channel', 'story');

    store.getState().deleteGlobalValue(0);

    expect(store.getState().designAttachments).toEqual({});
    expect(store.getState().designManualSelections).toEqual({});
  });
});
