import { describe, expect, it } from 'vitest';
import {
  createComposerDirtySnapshot,
  createEmptyComposerDirtySnapshot,
  isComposerDirty,
  type ComposerDirtyState,
} from './composer-dirty';

const loadedPost = (): ComposerDirtyState => ({
  global: [{ content: '', delay: 0, media: [] }],
  internal: [
    {
      integration: { id: 'channel-1' },
      integrationValue: [
        {
          content: '<p>Scheduled caption</p>',
          delay: 0,
          media: [{ id: 'media-1', path: '/media/one.png' }],
        },
      ],
    },
  ],
  channels: [
    { id: 'channel-1', settings: { firstComment: '', post_type: 'post' } },
  ],
  date: Date.parse('2030-01-01T10:00:00.000Z'),
  repeater: undefined,
  tags: [],
  color: null,
  shortLink: null,
  brandId: null,
  campaignId: null,
  designAttachments: {},
  designManualSelections: {},
});

const emptyPost = (): ComposerDirtyState => ({
  global: [{ content: '', delay: 0, media: [] }],
  internal: [],
  channels: [],
  date: null,
  repeater: undefined,
  tags: [],
  color: null,
  shortLink: null,
  brandId: null,
  campaignId: null,
  designAttachments: {},
  designManualSelections: {},
});

describe('composer dirty snapshot', () => {
  it('stays clean when a normalized loaded post is unchanged', () => {
    const loaded = loadedPost();
    const baseline = createComposerDirtySnapshot(loaded);
    const reopenedWithDifferentKeyOrder = {
      ...loadedPost(),
      channels: [
        {
          id: 'channel-1',
          settings: { post_type: 'post', firstComment: '' },
        },
      ],
    };

    expect(
      isComposerDirty(
        baseline,
        createComposerDirtySnapshot(reopenedWithDifferentKeyOrder)
      )
    ).toBe(false);
  });

  it('detects typed content, added media, and date changes', () => {
    const baseline = createComposerDirtySnapshot(loadedPost());

    const typed = loadedPost();
    typed.internal[0].integrationValue[0].content +=
      '<p>One more character</p>';
    expect(isComposerDirty(baseline, createComposerDirtySnapshot(typed))).toBe(
      true
    );

    const media = loadedPost();
    media.internal[0].integrationValue[0].media?.push({
      id: 'media-2',
      path: '/media/two.png',
    });
    expect(isComposerDirty(baseline, createComposerDirtySnapshot(media))).toBe(
      true
    );

    expect(
      isComposerDirty(
        baseline,
        createComposerDirtySnapshot({
          ...loadedPost(),
          date: Date.parse('2030-01-02T10:00:00.000Z'),
        })
      )
    ).toBe(true);
  });

  it('detects channel and provider settings changes', () => {
    const baseline = createComposerDirtySnapshot(loadedPost());

    expect(
      isComposerDirty(
        baseline,
        createComposerDirtySnapshot({ ...loadedPost(), channels: [] })
      )
    ).toBe(true);
    expect(
      isComposerDirty(
        baseline,
        createComposerDirtySnapshot({
          ...loadedPost(),
          channels: [
            { id: 'channel-1', settings: { post_type: 'story' } },
          ],
        })
      )
    ).toBe(true);
  });

  it('keeps a new empty composer clean and detects new text', () => {
    const baseline = createEmptyComposerDirtySnapshot(emptyPost());
    expect(isComposerDirty(baseline, createComposerDirtySnapshot(emptyPost()))).toBe(
      false
    );

    const typed = emptyPost();
    typed.global[0].content = '<p>New post</p>';
    expect(isComposerDirty(baseline, createComposerDirtySnapshot(typed))).toBe(
      true
    );
  });

  it('detects content seeded into a new composer without flagging its initial channels', () => {
    const seeded = {
      ...emptyPost(),
      channels: [{ id: 'channel-1', settings: { post_type: 'post' } }],
    };
    const baseline = createEmptyComposerDirtySnapshot(seeded);
    const empty = {
      ...seeded,
      global: [{ content: '', delay: 0, media: [] as never[] }],
    };

    expect(isComposerDirty(baseline, createComposerDirtySnapshot(empty))).toBe(
      false
    );

    seeded.global[0].content = '<p>Handed off from the assistant</p>';
    expect(isComposerDirty(baseline, createComposerDirtySnapshot(seeded))).toBe(
      true
    );
  });

  it('ignores empty provider defaults registered after the baseline', () => {
    const baseline = createComposerDirtySnapshot(loadedPost());
    const withLateDefaults = loadedPost();
    withLateDefaults.channels[0].settings = {
      ...withLateDefaults.channels[0].settings,
      'plug--late--integrations': [],
      'plug--other--integrations': undefined,
      'plug--disabled--active': null,
      optionalText: '',
    };

    expect(
      isComposerDirty(
        baseline,
        createComposerDirtySnapshot(withLateDefaults)
      )
    ).toBe(false);
  });

  it.each(['<p></p>', '<p>&nbsp;</p>', '<p><br></p>'])(
    'treats empty editor markup %s as empty content',
    (content) => {
      const baseline = createEmptyComposerDirtySnapshot(emptyPost());
      const emptied = emptyPost();
      emptied.global[0].content = content;

      expect(
        isComposerDirty(baseline, createComposerDirtySnapshot(emptied))
      ).toBe(false);
    }
  );

  it('keeps empty markup significant when media is attached', () => {
    const baseline = createEmptyComposerDirtySnapshot(emptyPost());
    const withMedia = emptyPost();
    withMedia.global[0] = {
      content: '<p></p>',
      delay: 0,
      media: [{ id: 'media-1', path: '/media/one.png' }],
    };

    expect(
      isComposerDirty(baseline, createComposerDirtySnapshot(withMedia))
    ).toBe(true);
  });

  it('detects design attachments and manual format selections', () => {
    const baseline = createComposerDirtySnapshot(loadedPost());
    const withDesign = loadedPost();
    withDesign.designAttachments = {
      'value-1:media-1': {
        design: { id: 'design-1', name: 'Campaign' },
        sourceFileId: 'media-1',
      },
    };
    expect(
      isComposerDirty(baseline, createComposerDirtySnapshot(withDesign))
    ).toBe(true);

    const withSelection = loadedPost();
    withSelection.designManualSelections = {
      'value-1:media-1:channel-1': 'output-2',
    };
    expect(
      isComposerDirty(baseline, createComposerDirtySnapshot(withSelection))
    ).toBe(true);
  });
});
