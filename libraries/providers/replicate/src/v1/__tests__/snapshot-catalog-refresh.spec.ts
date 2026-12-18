import { describe, it, expect, vi } from 'vitest';
// @ts-expect-error — repo tooling is a plain ESM script with no type declarations.
import {
  buildReplicateMetadata,
  shouldAbortOnlineRefresh,
} from '../../../../../../tools/codegen/snapshot-replicate-catalog.mjs';

// A failed online refresh must never blank a model's committed input schema.
// The generator aborts without writing when any model fetch fails, and the
// merge itself preserves the committed fields as defence in depth.

const COMMITTED_VEO = {
  id: 'google/veo-3.1',
  label: 'veo-3.1',
  fields: [
    {
      name: 'duration',
      type: 'select',
      options: [{ value: '8', label: '8' }],
      default: '8',
    },
    { name: 'aspect_ratio', type: 'select' },
  ],
};

function existingMap() {
  return new Map([['text-to-video:google/veo-3.1', COMMITTED_VEO]]);
}

function inputSchemaResponse(properties: Record<string, unknown> | undefined) {
  return {
    name: 'stub-model',
    latest_version: {
      openapi_schema: {
        components: {
          schemas: properties ? { Input: { type: 'object', properties } } : {},
        },
      },
    },
  };
}

const baseOptions = {
  offline: false,
  token: 'test-token',
  metadataOnlyModels: {},
};

describe('buildReplicateMetadata', () => {
  it('preserves committed fields and records the failure when a model fetch throws', async () => {
    const fetchModel = vi.fn(async () => {
      throw new Error('simulated transient failure');
    });

    const result = await buildReplicateMetadata({
      ...baseOptions,
      allowlist: { 'text-to-video': ['google/veo-3.1'] },
      existingModelsByCategoryAndId: existingMap(),
      fetchModel,
    });

    expect(fetchModel).toHaveBeenCalledTimes(1);
    expect(result.fetched).toBe(0);
    expect(result.failures).toEqual([
      {
        category: 'text-to-video',
        modelId: 'google/veo-3.1',
        message: 'simulated transient failure',
      },
    ]);
    const entry = result.mediaModels['text-to-video'][0];
    expect(entry.fields.map((field: { name: string }) => field.name)).toEqual([
      'duration',
      'aspect_ratio',
    ]);
  });

  it('does not fabricate fields for a failed model that was never committed', async () => {
    const fetchModel = vi.fn(async () => {
      throw new Error('down');
    });

    const result = await buildReplicateMetadata({
      ...baseOptions,
      allowlist: { 'text-to-video': ['bytedance/seedance-1-pro'] },
      existingModelsByCategoryAndId: new Map(),
      fetchModel,
    });

    expect(result.failures).toHaveLength(1);
    expect(result.mediaModels['text-to-video'][0].fields).toEqual([]);
  });

  it('replaces fields and reports no failures when the refresh succeeds', async () => {
    const fetchModel = vi.fn(async () =>
      inputSchemaResponse({ seed: { type: 'integer', default: 0 } }),
    );

    const result = await buildReplicateMetadata({
      ...baseOptions,
      allowlist: { 'text-to-video': ['google/veo-3.1'] },
      existingModelsByCategoryAndId: existingMap(),
      fetchModel,
    });

    expect(result.failures).toEqual([]);
    expect(result.fetched).toBe(1);
    const entry = result.mediaModels['text-to-video'][0];
    expect(entry.fields.map((field: { name: string }) => field.name)).toEqual([
      'seed',
    ]);
  });

  it.each([
    ['a missing Input schema', undefined],
    ['an empty Input schema', {}],
  ])(
    'treats %s as a failure when committed fields exist',
    async (_label, properties) => {
      const fetchModel = vi.fn(async () => inputSchemaResponse(properties));

      const result = await buildReplicateMetadata({
        ...baseOptions,
        allowlist: { 'text-to-video': ['google/veo-3.1'] },
        existingModelsByCategoryAndId: existingMap(),
        fetchModel,
      });

      expect(result.failures).toHaveLength(1);
      expect(result.failures[0].message).toContain('no usable Input schema');
      const entry = result.mediaModels['text-to-video'][0];
      expect(entry.fields.map((field: { name: string }) => field.name)).toEqual(
        ['duration', 'aspect_ratio'],
      );
    },
  );

  it('keeps the documented tokenless behaviour: empty fields, no Replicate calls', async () => {
    const fetchModel = vi.fn();

    const result = await buildReplicateMetadata({
      ...baseOptions,
      token: '',
      allowlist: { 'text-to-video': ['google/veo-3.1'] },
      existingModelsByCategoryAndId: existingMap(),
      fetchModel,
    });

    expect(fetchModel).not.toHaveBeenCalled();
    expect(result.mediaModels['text-to-video'][0].fields).toEqual([]);
  });

  it('preserves committed fields in offline mode without calling Replicate', async () => {
    const fetchModel = vi.fn();
    const committed = {
      id: 'black-forest-labs/flux-dev',
      label: 'flux-dev',
      fields: [{ name: 'aspect_ratio', type: 'select' }],
    };

    const result = await buildReplicateMetadata({
      ...baseOptions,
      offline: true,
      allowlist: { 'text-to-image': ['black-forest-labs/flux-dev'] },
      existingModelsByCategoryAndId: new Map([
        ['text-to-image:black-forest-labs/flux-dev', committed],
      ]),
      fetchModel,
    });

    expect(fetchModel).not.toHaveBeenCalled();
    expect(result.failures).toEqual([]);
    expect(result.mediaModels['text-to-image'][0].fields).toEqual(
      committed.fields,
    );
  });
});

describe('shouldAbortOnlineRefresh', () => {
  it('aborts a token-backed online refresh when any model fetch failed', () => {
    expect(
      shouldAbortOnlineRefresh({ offline: false, token: 't', failureCount: 1 }),
    ).toBe(true);
  });

  it('does not abort a clean refresh, offline runs, or tokenless runs', () => {
    expect(
      shouldAbortOnlineRefresh({ offline: false, token: 't', failureCount: 0 }),
    ).toBe(false);
    expect(
      shouldAbortOnlineRefresh({ offline: true, token: 't', failureCount: 1 }),
    ).toBe(false);
    expect(
      shouldAbortOnlineRefresh({ offline: false, token: '', failureCount: 1 }),
    ).toBe(false);
  });
});
