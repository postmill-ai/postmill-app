import { makeId } from '@postmill-ai/nestjs-libraries/services/make.is';
import { storageGet, storageSet } from '@postmill-ai/frontend/lib/safe-storage';

export type GeneratorHandoffPost = {
  content: string;
  imageIds: string[];
};

const HANDOFF_KEY = 'composer:generator-handoff';

// Stores the Generator's posts for /posts/post in this tab: a whole thread can
// outgrow a proxy's request-line limit (8 KB on the bundled nginx). Returns the
// id the URL carries, or undefined when storage is unavailable.
export const saveGeneratorHandoff = (
  posts: GeneratorHandoffPost[],
): string | undefined => {
  const id = makeId(10);
  return storageSet('session', HANDOFF_KEY, JSON.stringify({ id, posts }))
    ? id
    : undefined;
};

// A link can name an id but cannot write the payload, so it cannot inject posts.
export const readGeneratorHandoff = (
  id: string | null,
): GeneratorHandoffPost[] | undefined => {
  if (!id) {
    return undefined;
  }

  const raw = storageGet('session', HANDOFF_KEY);
  if (!raw) {
    return undefined;
  }

  try {
    const stored = JSON.parse(raw);
    if (!stored || stored.id !== id || !Array.isArray(stored.posts)) {
      return undefined;
    }

    return stored.posts
      .filter((post: any) => post && typeof post.content === 'string')
      .map((post: any) => ({
        content: post.content,
        imageIds: Array.isArray(post.imageIds)
          ? post.imageIds.filter(
              (imageId: unknown): imageId is string =>
                typeof imageId === 'string' && !!imageId,
            )
          : [],
      }));
  } catch {
    return undefined;
  }
};
