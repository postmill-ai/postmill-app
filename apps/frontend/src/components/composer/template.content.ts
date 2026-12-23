import { makeId } from '@postmill-ai/nestjs-libraries/services/make.is';
import {
  serializeComposerMedia,
  type ComposerMedia,
} from '@postmill-ai/frontend/components/composer/media';

/**
 * Saved post templates have two layers of content:
 *
 * - `global` is the shared composer content every channel starts from.
 * - `internal` holds the channels the author customized (caption, thread,
 *   delays and media). Those values must stay private to their channel.
 *
 * Templates written before this format only stored each channel's *effective*
 * values. `resolveTemplateContent` still understands those and restores the
 * shared content without copying one channel's override onto the rest.
 */

export interface TemplateValueInput {
  id?: string;
  key?: string;
  content?: string | null;
  delay?: number | null;
  image?: any[] | null;
  media?: any[] | null;
}

export interface TemplatePost {
  integration?: { id?: string } | null;
  settings?: any;
  value?: TemplateValueInput[] | null;
}

export const parsePostSettings = (value: unknown, fallback: any) => {
  if (value && typeof value === 'object') return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch {
      return fallback;
    }
  }
  return fallback;
};

export const getSettingsSourceIntegrationId = (existingData: {
  integration?: string;
  posts?: any[];
}) =>
  existingData.posts?.[0]?.integration?.id ||
  existingData.posts?.[0]?.integrationId ||
  existingData.integration;

export const buildTemplateFallback = (
  existingData: {
    group?: string;
    integration?: string;
    settings?: any;
    posts?: any[];
  },
  connected: { id: string }[],
) => {
  if (
    !existingData.group ||
    !existingData.integration ||
    !connected.some((item) => item.id === existingData.integration)
  ) {
    return { posts: [] as TemplatePost[], hasUnavailableChannel: false };
  }
  const rootPosts = (existingData.posts || []).filter(
    (post) => !post.parentPostId,
  );
  const settingsSourceIntegrationId =
    getSettingsSourceIntegrationId(existingData);
  const hasUnavailableChannel = rootPosts.some((post) => {
    const integrationId = post.integration?.id || post.integrationId;
    return (
      !!integrationId && !connected.some((item) => item.id === integrationId)
    );
  });
  if (hasUnavailableChannel) {
    return { posts: [] as TemplatePost[], hasUnavailableChannel };
  }

  const posts = rootPosts.flatMap((post) => {
    const integrationId = post.integration?.id || post.integrationId;
    if (!integrationId || !connected.some((item) => item.id === integrationId)) {
      return [];
    }
    return [
      {
        ...post,
        integration: { id: integrationId },
        settings: parsePostSettings(
          post.settings,
          integrationId === settingsSourceIntegrationId
            ? existingData.settings
            : {},
        ),
      },
    ];
  });
  if (!rootPosts.some((post) => post.integration?.id || post.integrationId)) {
    posts.push({
      integration: { id: existingData.integration },
      settings: parsePostSettings(undefined, existingData.settings),
    });
  }
  return { posts, hasUnavailableChannel };
};

export interface TemplateInternal {
  integration?: { id?: string } | null;
  integrationId?: string;
  value?: TemplateValueInput[] | null;
  integrationValue?: TemplateValueInput[] | null;
}

export interface TemplatePayload {
  version?: number;
  inter?: number;
  posts?: TemplatePost[];
  global?: TemplateValueInput[];
  internal?: TemplateInternal[];
}

export interface TemplateValue {
  id: string;
  key: string;
  content: string;
  delay: number;
  media: ComposerMedia[];
}

export interface TemplateInternalPlan {
  integrationId: string;
  values: TemplateValue[];
}

export interface TemplatePlan {
  posts: TemplatePost[];
  global: TemplateValue[];
  internal: TemplateInternalPlan[];
}

export interface TemplateApplyActions {
  reset: (options?: {
    preserveInitialization?: boolean;
    preserveContext?: boolean;
  }) => void;
  addOrRemoveSelectedIntegration: (integration: any, settings: any) => void;
  addRemoveInternal: (integrationId: string) => void;
  setGlobalValue: (values: TemplateValue[]) => void;
  setInternalValue: (integrationId: string, values: TemplateValue[]) => void;
  setCurrent: (current: string) => void;
}

const emptyValue = (): TemplateValue => ({
  id: makeId(10),
  key: makeId(10),
  content: '',
  delay: 0,
  media: [],
});

const normalizeContent = (content: unknown) => {
  const value = typeof content === 'string' ? content : '';
  if (value.indexOf('<p>') > -1) return value;
  return value
    .split('\n')
    .map((line) => `<p>${line}</p>`)
    .join('');
};

const normalizeMedia = (value: TemplateValueInput) => {
  const media = Array.isArray(value.image)
    ? value.image
    : Array.isArray(value.media)
      ? value.media
      : [];
  return media
    .filter((item): item is ComposerMedia => !!item && !!item.id && !!item.path)
    .map(serializeComposerMedia);
};

const normalizeValues = (
  values: TemplateValueInput[] | null | undefined,
): TemplateValue[] =>
  (Array.isArray(values) ? values : []).map((value) => ({
    id: makeId(10),
    key: makeId(10),
    content: normalizeContent(value?.content),
    delay: value?.delay || 0,
    media: normalizeMedia(value || {}),
  }));

const valueKey = (values: TemplateValue[]) =>
  JSON.stringify(
    values.map(({ content, delay, media }) => ({ content, delay, media })),
  );

const parsePayload = (raw?: string): TemplatePayload | null => {
  try {
    const parsed = JSON.parse(raw || '{}');
    return Array.isArray(parsed) ? { posts: parsed } : parsed || null;
  } catch {
    return null;
  }
};

const parseInternal = (
  internal: unknown,
  posts: TemplatePost[],
): TemplateInternalPlan[] => {
  if (!Array.isArray(internal)) return [];
  const postIds = new Set(
    posts.map((post) => post?.integration?.id).filter(Boolean),
  );
  const seen = new Set<string>();
  return internal.flatMap((entry: TemplateInternal) => {
    const integrationId = entry?.integration?.id || entry?.integrationId || '';
    if (!integrationId || seen.has(integrationId)) return [];
    if (postIds.size && !postIds.has(integrationId)) return [];
    seen.add(integrationId);
    return [
      {
        integrationId,
        values: normalizeValues(entry.value || entry.integrationValue),
      },
    ];
  });
};

/**
 * Older templates (and payloads produced by clients that only send `posts`)
 * have no separate global/internal split. Without that metadata there is no
 * reliable way to tell a customized channel from the shared draft, and picking
 * one channel's value as global is exactly the leak this format fixes. So we
 * only promote a value when every channel agrees on it; otherwise keep every
 * channel's own effective content as an override.
 */
const resolveLegacyTemplate = (posts: TemplatePost[]) => {
  if (!posts.length) {
    return {
      global: [] as TemplateValue[],
      internal: [] as TemplateInternalPlan[],
    };
  }

  const entries = posts.flatMap((post) => {
    const integrationId = post?.integration?.id;
    if (!integrationId) return [];
    return [{ integrationId, values: normalizeValues(post.value) }];
  });

  if (!entries.length) {
    return {
      global: [] as TemplateValue[],
      internal: [] as TemplateInternalPlan[],
    };
  }

  if (
    entries.every(
      (entry) => valueKey(entry.values) === valueKey(entries[0].values),
    )
  ) {
    return { global: entries[0].values, internal: [] };
  }

  return { global: [] as TemplateValue[], internal: entries };
};

export const resolveTemplateContent = (raw?: string): TemplatePlan => {
  const payload = parsePayload(raw);
  const posts = Array.isArray(payload?.posts) ? payload.posts : [];

  if (Array.isArray(payload?.global)) {
    return {
      posts,
      global: normalizeValues(payload.global),
      internal: parseInternal(payload.internal, posts),
    };
  }

  return { posts, ...resolveLegacyTemplate(posts) };
};

const serializeValues = (
  values: { content: string; delay: number; media?: ComposerMedia[] }[],
) =>
  (Array.isArray(values) ? values : []).map((value) => ({
    content: value.content,
    delay: value.delay || 0,
    image: (value.media || []).map(serializeComposerMedia),
  }));

export interface TemplateBuildParams {
  inter?: number;
  posts: TemplatePost[];
  global: { content: string; delay: number; media?: ComposerMedia[] }[];
  internal: {
    integration: { id: string };
    integrationValue: {
      content: string;
      delay: number;
      media?: ComposerMedia[];
    }[];
  }[];
}

/**
 * The v2 envelope on its own. Settings → Templates stores the composer payload
 * object verbatim, so it merges these fields instead of a serialized string.
 */
export const buildTemplatePayload = (params: TemplateBuildParams) => ({
  ...(params.inter ? { inter: params.inter } : {}),
  version: 2,
  posts: params.posts,
  global: serializeValues(params.global),
  internal: params.internal.map((entry) => ({
    integration: { id: entry.integration.id },
    value: serializeValues(entry.integrationValue),
  })),
});

export const buildTemplateContent = (params: TemplateBuildParams) =>
  JSON.stringify(buildTemplatePayload(params));

export const applyTemplateContent = (
  raw: string | undefined,
  integrations: { id: string }[],
  actions: TemplateApplyActions,
  fallbackPosts: TemplatePost[] = [],
): TemplatePlan => {
  const plan = resolveTemplateContent(raw);

  actions.reset({ preserveInitialization: true, preserveContext: true });

  const selected = new Set<string>();
  const selectPosts = (posts: TemplatePost[]) => {
    for (const post of posts) {
      const integrationId = post?.integration?.id;
      if (!integrationId || selected.has(integrationId)) continue;
      const integration = integrations.find((item) => item.id === integrationId);
      if (!integration) continue;
      actions.addOrRemoveSelectedIntegration(integration, post.settings || {});
      selected.add(integrationId);
    }
  };
  selectPosts(plan.posts);
  if (selected.size === 0) selectPosts(fallbackPosts);

  actions.setGlobalValue(plan.global.length ? plan.global : [emptyValue()]);

  for (const entry of plan.internal) {
    if (!selected.has(entry.integrationId)) continue;
    actions.addRemoveInternal(entry.integrationId);
    actions.setInternalValue(entry.integrationId, entry.values);
  }

  actions.setCurrent('global');
  return plan;
};
