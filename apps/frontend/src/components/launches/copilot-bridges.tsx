'use client';

import { FC, useMemo } from 'react';
import { useCopilotAction, useCopilotReadable } from '@copilotkit/react-core';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import useSWR from 'swr';

/**
 * CopilotKit context bridges for the composer.
 *
 * The `useCopilotReadable` / `useCopilotAction` hooks must run inside a
 * `<CopilotKit>` provider — but the provider is only mounted when the org has
 * an active AI provider (see use-ai-active.ts + layout.component.tsx). Calling
 * those hooks unconditionally would throw "wrap your app in <CopilotKit>" on
 * every /posts render when AI is off.
 *
 * So the hook usage lives here, in components the parent renders ONLY when AI
 * is active (`{aiActive && <...Bridge />}`). When AI is off, these never
 * render, no copilot hook runs, and there is no provider to require.
 *
 * They render nothing — they only register readables/actions with CopilotKit.
 */

type ComposerMedia = {
  id: string;
  path: string;
  alt?: string;
  width?: number;
  height?: number;
};

type ComposerItem = {
  content: string;
  media?: ComposerMedia[];
};

type ComposerFile = {
  id: string;
  name?: string | null;
  originalName?: string | null;
  path?: string;
  type?: string | null;
  alt?: string | null;
  description?: string | null;
  metadata?: {
    designId?: string;
    dimensions?: { width?: number; height?: number };
    mimeType?: string;
    mime?: string;
    durationMs?: number;
    durationSeconds?: number;
    width?: number;
    height?: number;
  } | null;
};

const nonEmptyString = (value: unknown) =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

const positiveNumber = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : undefined;

const firstPositiveNumber = (...values: unknown[]) => {
  for (const value of values) {
    const number = positiveNumber(value);
    if (number !== undefined) return number;
  }
  return undefined;
};

const mediaType = (file: ComposerFile | undefined, path: string) => {
  const fromMetadata = [file?.type, file?.metadata?.mimeType, file?.metadata?.mime]
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.split('/')[0].toLowerCase())
    .find((value) => value === 'image' || value === 'video');
  if (fromMetadata) return fromMetadata;
  if (/\.(mp4|webm|mov|m4v)(?:$|\?)/i.test(path)) return 'video';
  if (/\.(avif|gif|jpe?g|png|webp)(?:$|\?)/i.test(path)) return 'image';
  return undefined;
};

const fileName = (media: ComposerMedia, file?: ComposerFile) =>
  nonEmptyString(file?.originalName) ||
  nonEmptyString(file?.name) ||
  nonEmptyString(media.path.split(/[\\/]/).pop()) ||
  nonEmptyString(file?.path?.split(/[\\/]/).pop()) ||
  'Attached file';

const useComposerFiles = (items: ComposerItem[]) => {
  const fetch = useFetch();
  const mediaIds = useMemo(
    () =>
      [
        ...new Set(
          items.flatMap((item) =>
            (item.media || [])
              .map((media) => nonEmptyString(media.id))
              .filter((id): id is string => !!id)
          )
        ),
      ].sort(),
    [items]
  );
  const mediaKey = mediaIds.join(',');
  const { data } = useSWR<ComposerFile[]>(
    mediaIds.length ? ['composer-attached-media', mediaKey] : null,
    async () => {
      const chunks: string[][] = [];
      for (let index = 0; index < mediaIds.length; index += 100) {
        chunks.push(mediaIds.slice(index, index + 100));
      }
      const responses = await Promise.all(
        chunks.map(async (ids) => {
          try {
            const response = await fetch(
              `/files/by-ids?ids=${encodeURIComponent(ids.join(','))}`
            );
            if (!response.ok) return [];
            const body = (await response.json()) as { results?: ComposerFile[] };
            return Array.isArray(body.results) ? body.results : [];
          } catch {
            return [];
          }
        })
      );
      return responses.flat();
    },
    { revalidateOnFocus: false }
  );
  return data || [];
};

const useSourceDesignNames = (files: ComposerFile[]) => {
  const fetch = useFetch();
  const designIds = useMemo(
    () =>
      [
        ...new Set(
          files
            .map((file) => nonEmptyString(file.metadata?.designId))
            .filter((id): id is string => !!id)
        ),
      ].sort(),
    [files]
  );
  const designKey = designIds.join(',');
  const { data } = useSWR<readonly (readonly [string, string])[]>(
    designIds.length ? ['composer-media-designs', designKey] : null,
    async () => {
      const designs = await Promise.all(
        designIds.map(async (id) => {
          try {
            const response = await fetch(
              `/media/designs/${encodeURIComponent(id)}`
            );
            if (!response.ok) return null;
            const design = (await response.json()) as { name?: unknown };
            const name = nonEmptyString(design.name);
            return name ? ([id, name] as const) : null;
          } catch {
            return null;
          }
        })
      );
      return designs.filter(
        (design): design is readonly [string, string] => design !== null
      );
    },
    { revalidateOnFocus: false }
  );
  return data || [];
};

export const EditorCopilotBridge: FC<{
  items: ComposerItem[];
  setValue: (value: string[]) => void;
}> = ({ items, setValue }) => {
  const files = useComposerFiles(items);
  const designs = useSourceDesignNames(files);
  const filesById = useMemo(
    () => new Map(files.map((file) => [file.id, file])),
    [files]
  );
  const designNamesById = useMemo(() => new Map(designs), [designs]);
  const attachedMedia = items.map((item, index) => ({
    postNumber: index + 1,
    media: (item.media || []).map((media) => {
      const file = filesById.get(media.id);
      const metadata = file?.metadata;
      const width = firstPositiveNumber(
        media.width,
        metadata?.dimensions?.width,
        metadata?.width
      );
      const height = firstPositiveNumber(
        media.height,
        metadata?.dimensions?.height,
        metadata?.height
      );
      const durationSeconds = positiveNumber(metadata?.durationSeconds);
      const durationMs =
        positiveNumber(metadata?.durationMs) ??
        (durationSeconds !== undefined ? durationSeconds * 1000 : undefined);
      const type = mediaType(file, media.path);
      const alt = nonEmptyString(media.alt ?? file?.alt);
      const description = nonEmptyString(file?.description);
      const designId = nonEmptyString(metadata?.designId);
      const sourceDesignName = designId
        ? designNamesById.get(designId)
        : undefined;
      return {
        fileName: fileName(media, file),
        ...(type ? { type } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(alt ? { alt } : {}),
        ...(description ? { description } : {}),
        ...(sourceDesignName ? { sourceDesignName } : {}),
      };
    }),
  }));

  useCopilotReadable({
    description: 'Current content of posts',
    value: items.map((p) => p.content),
  });

  useCopilotReadable({
    description:
      'Attached media metadata for each post. postNumber is 1-based and matches the order of Current content of posts.',
    value: attachedMedia,
  });

  useCopilotAction({
    name: 'setPosts',
    description: 'a thread of posts',
    parameters: [
      {
        name: 'content',
        type: 'string[]',
        description: 'a thread of posts',
      },
    ],
    handler: async ({ content }) => {
      setValue(content);
    },
  });

  return null;
};

export const PickPlatformCopilotBridge: FC<{
  isMain: boolean;
  integrations: unknown;
  handler: (args: { integrationsId: string[] }) => void | Promise<void>;
  deps: unknown[];
}> = ({ isMain, integrations, handler, deps }) => {
  useCopilotReadable({
    description: isMain
      ? 'All available platforms channels'
      : 'Possible platforms channels to edit',
    value: JSON.stringify(integrations),
  });

  useCopilotAction(
    {
      name: isMain ? `addOrRemovePlatform` : 'setSelectedIntegration',
      description: isMain
        ? `Add or remove channels to schedule your post to, pass all the ids as array`
        : 'Set selected integrations',
      parameters: [
        {
          name: 'integrationsId',
          type: 'string[]',
          description: 'List of integrations id to set as selected',
          required: true,
        },
      ],
      handler,
    },
    deps
  );

  return null;
};
