import { beforeEach, describe, expect, it } from 'vitest';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import {
  applyTemplateContent,
  buildTemplateContent,
  buildTemplateFallback,
  resolveTemplateContent,
} from '@postmill-ai/frontend/components/composer/template.content';

const integration = (id: string) =>
  ({ id, name: `Channel ${id}`, identifier: 'twitter' }) as any;

const x = integration('x');
const linkedin = integration('linkedin');
const facebook = integration('facebook');

const apply = (content: string) =>
  applyTemplateContent(
    content,
    [x, linkedin, facebook],
    useLaunchStore.getState(),
  );

const state = () => useLaunchStore.getState();

beforeEach(() => state().reset());

describe('resolveTemplateContent', () => {
  it('reads the explicit global and internal layers from a v2 template', () => {
    const plan = resolveTemplateContent(
      JSON.stringify({
        version: 2,
        posts: [
          { integration: { id: 'x' }, value: [] },
          { integration: { id: 'linkedin' }, value: [] },
        ],
        global: [{ content: 'Shared', delay: 0, image: [] }],
        internal: [
          {
            integration: { id: 'x' },
            value: [
              { content: 'X first', delay: 5, image: [] },
              { content: 'X second', delay: 0, image: [] },
            ],
          },
        ],
      }),
    );

    expect(plan.global[0].content).toBe('<p>Shared</p>');
    expect(plan.internal).toHaveLength(1);
    expect(plan.internal[0].integrationId).toBe('x');
    expect(plan.internal[0].values.map((value) => value.content)).toEqual([
      '<p>X first</p>',
      '<p>X second</p>',
    ]);
    expect(plan.internal[0].values[0].delay).toBe(5);
  });

  it('promotes a legacy template value only when every channel agrees on it', () => {
    const plan = resolveTemplateContent(
      JSON.stringify({
        posts: [
          {
            integration: { id: 'x' },
            value: [{ content: 'Global caption', delay: 0, image: [] }],
          },
          {
            integration: { id: 'linkedin' },
            value: [{ content: 'Global caption', delay: 0, image: [] }],
          },
        ],
      }),
    );

    expect(plan.global.map((value) => value.content)).toEqual([
      '<p>Global caption</p>',
    ]);
    expect(plan.internal).toEqual([]);
  });

  it('keeps every channel as an override when a legacy template has mixed values', () => {
    const plan = resolveTemplateContent(
      JSON.stringify({
        posts: [
          {
            integration: { id: 'x' },
            value: [{ content: 'X only', delay: 0, image: [] }],
          },
          {
            integration: { id: 'linkedin' },
            value: [{ content: 'Global caption', delay: 0, image: [] }],
          },
          {
            integration: { id: 'facebook' },
            value: [{ content: 'Global caption', delay: 0, image: [] }],
          },
        ],
      }),
    );

    expect(plan.global).toEqual([]);
    expect(plan.internal.map((entry) => entry.integrationId).sort()).toEqual([
      'facebook',
      'linkedin',
      'x',
    ]);
  });

  it('returns an empty plan for malformed content', () => {
    expect(resolveTemplateContent('not json')).toEqual({
      posts: [],
      global: [],
      internal: [],
    });
  });
});

describe('buildTemplateContent', () => {
  it('stores the effective posts plus separate global and internal layers', () => {
    const content = buildTemplateContent({
      posts: [
        {
          integration: { id: 'x' },
          settings: { post_type: 'post' },
          value: [{ content: '<p>X only</p>', delay: 0, image: [] }],
        },
        {
          integration: { id: 'linkedin' },
          settings: {},
          value: [{ content: '<p>Shared</p>', delay: 0, image: [] }],
        },
      ],
      global: [
        {
          content: '<p>Shared</p>',
          delay: 0,
          media: [{ id: 'media-1', path: 'shared.jpg' }],
        },
      ],
      internal: [
        {
          integration: { id: 'x' },
          integrationValue: [
            {
              content: '<p>X only</p>',
              delay: 5,
              media: [{ id: 'media-2', path: 'x.jpg' }],
            },
          ],
        },
      ],
    });

    const parsed = JSON.parse(content);
    expect(parsed.version).toBe(2);
    expect(parsed.posts).toHaveLength(2);
    expect(parsed.global).toEqual([
      {
        content: '<p>Shared</p>',
        delay: 0,
        image: [{ id: 'media-1', path: 'shared.jpg' }],
      },
    ]);
    expect(parsed.internal).toEqual([
      {
        integration: { id: 'x' },
        value: [
          {
            content: '<p>X only</p>',
            delay: 5,
            image: [{ id: 'media-2', path: 'x.jpg' }],
          },
        ],
      },
    ]);
  });
});

describe('applyTemplateContent', () => {
  it('round-trips saved shared and per-channel content', () => {
    const content = buildTemplateContent({
      posts: [
        {
          integration: { id: 'x' },
          settings: { post_type: 'post' },
          value: [{ content: '<p>X only</p>', delay: 5, image: [] }],
        },
        {
          integration: { id: 'linkedin' },
          settings: {},
          value: [{ content: '<p>Shared</p>', delay: 0, image: [] }],
        },
      ],
      global: [{ content: '<p>Shared</p>', delay: 0, media: [] }],
      internal: [
        {
          integration: { id: 'x' },
          integrationValue: [{ content: '<p>X only</p>', delay: 5, media: [] }],
        },
      ],
    });

    apply(content);

    expect(state().global.map((value) => value.content)).toEqual([
      '<p>Shared</p>',
    ]);
    expect(
      state()
        .internal.find((item) => item.integration.id === 'x')
        ?.integrationValue.map((value) => value.content),
    ).toEqual(['<p>X only</p>']);
    expect(
      state().internal.some((item) => item.integration.id === 'linkedin'),
    ).toBe(false);
  });

  it('restores shared content and leaves customized channels on their own values', () => {
    apply(
      JSON.stringify({
        version: 2,
        posts: [
          { integration: { id: 'x' }, settings: {}, value: [] },
          { integration: { id: 'linkedin' }, settings: {}, value: [] },
        ],
        global: [{ content: '<p>Global caption</p>', delay: 0, image: [] }],
        internal: [
          {
            integration: { id: 'x' },
            value: [
              {
                content: '<p>X-only caption</p>',
                delay: 10,
                image: [{ id: 'media-x', path: 'x.jpg' }],
              },
              {
                content: '<p>X thread</p>',
                delay: 0,
                image: [],
              },
            ],
          },
        ],
      }),
    );

    expect(
      state().selectedIntegrations.map((item) => item.integration.id),
    ).toEqual(['x', 'linkedin']);
    expect(state().global).toHaveLength(1);
    expect(state().global[0].content).toBe('<p>Global caption</p>');

    const override = state().internal.find(
      (item) => item.integration.id === 'x',
    );
    expect(override?.integrationValue).toHaveLength(2);
    expect(override?.integrationValue[0]).toMatchObject({
      content: '<p>X-only caption</p>',
      delay: 10,
      media: [expect.objectContaining({ id: 'media-x', path: 'x.jpg' })],
    });
    expect(override?.integrationValue[1].content).toBe('<p>X thread</p>');
    expect(
      state().internal.some((item) => item.integration.id === 'linkedin'),
    ).toBe(false);
  });

  it('never promotes a legacy channel override to the shared content', () => {
    apply(
      JSON.stringify({
        posts: [
          {
            integration: { id: 'x' },
            value: [{ content: 'X only', delay: 0, image: [] }],
          },
          {
            integration: { id: 'linkedin' },
            value: [{ content: 'Global caption', delay: 0, image: [] }],
          },
          {
            integration: { id: 'facebook' },
            value: [{ content: 'Global caption', delay: 0, image: [] }],
          },
        ],
      }),
    );

    expect(state().global.map((value) => value.content)).toEqual(['']);
    expect(
      state()
        .internal.find((item) => item.integration.id === 'x')
        ?.integrationValue.map((value) => value.content),
    ).toEqual(['<p>X only</p>']);
    expect(
      state()
        .internal.find((item) => item.integration.id === 'linkedin')
        ?.integrationValue.map((value) => value.content),
    ).toEqual(['<p>Global caption</p>']);
  });
});

describe('buildTemplateFallback', () => {
  it.each([undefined, ''])(
    'keeps existing channel settings when root settings are %s',
    (settings) => {
      const result = buildTemplateFallback(
        {
          group: 'group-1',
          integration: 'x',
          settings: { post_type: 'story' },
          posts: [{ id: 'post-1', integrationId: 'x', settings }],
        },
        [x],
      );

      expect(result.posts).toEqual([
        expect.objectContaining({
          integration: { id: 'x' },
          settings: { post_type: 'story' },
        }),
      ]);
    },
  );

  it('uses the legacy single-channel fallback when roots have no integration id', () => {
    const result = buildTemplateFallback(
      {
        group: 'group-1',
        integration: 'x',
        settings: { post_type: 'post' },
        posts: [{ id: 'post-1' }],
      },
      [x],
    );

    expect(result.posts).toEqual([
      {
        integration: { id: 'x' },
        settings: { post_type: 'post' },
      },
    ]);
  });

  it.each(['x', 'linkedin'])(
    'uses first-root shared settings when the fallback opens %s',
    (openedChannelId) => {
      const result = buildTemplateFallback(
        {
          group: 'group-1',
          integration: openedChannelId,
          settings: { post_type: 'story' },
          posts: [
            {
              id: 'post-1',
              integrationId: 'x',
              settings: JSON.stringify({ post_type: 'story' }),
            },
            { id: 'post-2', integrationId: 'linkedin', settings: null },
          ],
        },
        [x, linkedin],
      );

      expect(result.posts).toEqual([
        expect.objectContaining({ settings: { post_type: 'story' } }),
        expect.objectContaining({ settings: {} }),
      ]);
    },
  );

  it('marks a mixed group unavailable instead of supplying an unsafe fallback', () => {
    const result = buildTemplateFallback(
      {
        group: 'group-1',
        integration: 'x',
        settings: {},
        posts: [
          { id: 'post-1', integrationId: 'x' },
          { id: 'post-2', integrationId: 'disconnected' },
        ],
      },
      [x],
    );

    expect(result).toEqual({ posts: [], hasUnavailableChannel: true });
  });
});
