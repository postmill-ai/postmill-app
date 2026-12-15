/**
 * Page accessors for multi-page image outputs (doc v8).
 *
 * A page is addressed by a 0-based `pageNumber` where 0 is the output itself
 * (`output.children` / `output.bg`) and n ≥ 1 is `output.pages[n - 1]`. Pages
 * carry no size — the output's canvas is shared. Shared by the frontend store
 * and the server renderer/ops so both read the same rules; no zod here.
 */
import type {
  DesignerBackground,
  DesignerElement,
  DesignerOutput,
  DesignerPageContent,
  VideoOutput,
} from './designer-doc.schema';
import { MAX_PAGES_PER_OUTPUT } from './designer-doc.limits';
import { genId } from './designer-doc.migrate';

/** Total page count of an output, including page 1 (`output.children`). */
export const pageCount = (output: Pick<DesignerOutput, 'pages'>): number =>
  1 + (output.pages?.length ?? 0);

/** True when the pageNumber addresses a real page of this output. */
export const isValidPage = (
  output: Pick<DesignerOutput, 'pages'>,
  pageNumber: number
): boolean =>
  Number.isInteger(pageNumber) && pageNumber >= 0 && pageNumber < pageCount(output);

/**
 * Elements of a page. Out-of-range pageNumbers resolve to page 1's children so
 * a stale `currentPage` after an undo/remove can never blank the canvas.
 */
export const pageChildren = (
  output: Pick<DesignerOutput, 'children' | 'pages'>,
  pageNumber: number
): DesignerElement[] => {
  if (pageNumber <= 0) return output.children ?? [];
  return output.pages?.[pageNumber - 1]?.children ?? output.children ?? [];
};

/**
 * Effective background of a page: the page's own override when set, else the
 * output-level `bg`. (The legacy flat `background` color string stays on the
 * output and is not overridden per page.)
 */
export const pageBackground = (
  output: Pick<DesignerOutput, 'bg' | 'pages'>,
  pageNumber: number
): DesignerBackground | undefined => {
  if (pageNumber <= 0) return output.bg;
  return output.pages?.[pageNumber - 1]?.background ?? output.bg;
};

/** Display name of a page: its own name, else a 1-based ordinal label. */
export const pageName = (
  output: Pick<DesignerOutput, 'pages'>,
  pageNumber: number
): string =>
  (pageNumber > 0 && output.pages?.[pageNumber - 1]?.name) ||
  `Page ${pageNumber + 1}`;

/**
 * Immutable write of a page's children — the write-side counterpart of
 * `pageChildren`. Page 0 writes `output.children`; n ≥ 1 writes
 * `output.pages[n - 1].children` (no-op object when the page does not exist).
 */
export const withPageChildren = (
  output: DesignerOutput,
  pageNumber: number,
  children: DesignerElement[]
): DesignerOutput => {
  if (pageNumber <= 0 || !output.pages?.[pageNumber - 1]) {
    return pageNumber <= 0 ? { ...output, children } : output;
  }
  const pages = output.pages.map((p, i) =>
    i === pageNumber - 1 ? { ...p, children } : p
  );
  return { ...output, pages };
};

/**
 * Append a page, or insert immediately after `afterPageNumber`. Returns null at
 * the cap or when the requested insertion point does not exist.
 */
export const appendPage = (
  output: DesignerOutput,
  page: DesignerPageContent,
  afterPageNumber?: number
): DesignerOutput | null => {
  if (
    pageCount(output) >= MAX_PAGES_PER_OUTPUT ||
    (afterPageNumber !== undefined && !isValidPage(output, afterPageNumber))
  ) {
    return null;
  }
  const pages = [...(output.pages ?? [])];
  pages.splice(afterPageNumber ?? pages.length, 0, page);
  return { ...output, pages };
};

/**
 * Remove page `pageNumber` (0-based). Ordinary Pages keep page 1 because it is
 * the output itself. Carousel passes `allowFirst`, promoting the next slide's
 * content and effective background into that base slot; the last slide can
 * never be removed.
 */
export const removePageAt = (
  output: DesignerOutput,
  pageNumber: number,
  allowFirst = false
): DesignerOutput | null => {
  if (!isValidPage(output, pageNumber) || pageCount(output) <= 1) return null;
  if (pageNumber === 0) {
    if (!allowFirst || !output.pages?.length) return null;
    const [first, ...pages] = output.pages;
    const inheritedBg = output.bg ?? (output.background
      ? { type: 'color' as const, color: output.background }
      : undefined);
    const promotedBg = first.background ?? inheritedBg;
    const remaining = pages.map((page) =>
      page.background === undefined && inheritedBg !== undefined
        ? { ...page, background: inheritedBg }
        : page
    );
    return {
      ...output,
      children: first.children,
      bg: promotedBg,
      background:
        promotedBg?.type === 'color' && promotedBg.color
          ? promotedBg.color
          : output.background,
      pages: remaining.length ? remaining : undefined,
    };
  }
  const pages = (output.pages ?? []).filter((_, i) => i !== pageNumber - 1);
  return { ...output, pages: pages.length ? pages : undefined };
};

/**
 * Page index to keep selected after `movePage(from, to)` reorders an output:
 * the moved page stays selected when it was current, and a current page the
 * move crosses stays selected (its index shifts one slot to keep the same page
 * under the cursor). Any other page's index is unchanged. Mirrors
 * `movePage`'s no-op/no-invalid rule.
 */
export const currentPageAfterReorder = (
  currentPage: number,
  from: number,
  to: number
): number => {
  if (from === to) return currentPage;
  if (currentPage === from) return to;
  // Moving later (from < to) shifts pages in (from, to] one slot earlier.
  if (from < currentPage && currentPage <= to) return currentPage - 1;
  // Moving earlier (to < from) shifts pages in [to, from) one slot later.
  if (to <= currentPage && currentPage < from) return currentPage + 1;
  return currentPage;
};

/** Index of the page with this exact children array, or null when absent. */
const indexOfChildren = (
  output: Pick<DesignerOutput, 'children' | 'pages'>,
  children: DesignerElement[]
): number | null => {
  if (output.children === children) return 0;
  const index =
    output.pages?.findIndex((candidate) => candidate.children === children) ?? -1;
  return index >= 0 ? index + 1 : null;
};

/**
 * Page index to keep selected after an undo/redo swaps the current output for a
 * historical snapshot. Reorders preserve page objects (and extra-page ids), so
 * follow the edited page instead of keeping its old index. Page 1 has no id, so
 * its children array is used as the identity and can be found in either slot.
 * Falls back to clamping when the page no longer exists in the snapshot.
 */
export const currentPageAfterHistory = (
  from: DesignerOutput | VideoOutput | undefined,
  currentPage: number,
  to: DesignerOutput | VideoOutput | undefined
): number => {
  const source = from && 'children' in from ? from : undefined;
  const target = to && 'children' in to ? to : undefined;
  const targetCount = target ? pageCount(target) : 1;
  const clamp = (page: number) => Math.max(0, Math.min(page, targetCount - 1));
  if (!source || !target) return clamp(currentPage);

  const page = Math.max(0, Math.min(currentPage, pageCount(source) - 1));
  const extra = page > 0 ? source.pages?.[page - 1] : undefined;
  if (extra) {
    const byId =
      target.pages?.findIndex((candidate) => candidate.id === extra.id) ?? -1;
    if (byId >= 0) return byId + 1;
    return indexOfChildren(target, extra.children) ?? clamp(page);
  }
  return indexOfChildren(target, source.children) ?? clamp(page);
};

/**
 * Move a page across the FULL page range [0..pageCount). Each page travels as
 * a {name, background, children} bundle; the base slot (page 1) contributes
 * `{background: undefined, children: output.children}` — "inherits output.bg".
 * When a page with a background override lands on the base slot its override
 * is promoted to `output.bg` (the shared canvas default); a page leaving the
 * base slot carries no override, so it inherits whatever the new default is.
 */
export const movePage = (
  output: DesignerOutput,
  from: number,
  to: number
): DesignerOutput | null => {
  const count = pageCount(output);
  if (from === to || from < 0 || to < 0 || from >= count || to >= count) {
    return null;
  }
  const all: DesignerPageContent[] = [
    { id: genId(), children: output.children },
    ...(output.pages ?? []),
  ];
  const [moved] = all.splice(from, 1);
  all.splice(to, 0, moved);
  const [first, ...rest] = all;
  const promotedBg = first.background ?? output.bg;
  return {
    ...output,
    children: first.children,
    bg: promotedBg,
    background:
      promotedBg?.type === 'color' && promotedBg.color
        ? promotedBg.color
        : output.background,
    pages: rest.length ? rest : undefined,
  };
};

export const cloneElementsForDuplication = (
  children: DesignerElement[],
  origins: 'fresh' | 'preserve' | 'remove',
  idGen: () => string = genId
): DesignerElement[] => {
  const ids = new Map(children.map((el) => [el.id, idGen()]));
  const groups = new Map<string, string>();
  for (const el of children) {
    if (el.groupId && !groups.has(el.groupId)) groups.set(el.groupId, idGen());
  }
  return children.map((el) => ({
    ...JSON.parse(JSON.stringify(el)),
    id: ids.get(el.id)!,
    originId: origins === 'fresh'
      ? idGen()
      : origins === 'preserve'
        ? el.originId
        : undefined,
    parentId: el.parentId ? ids.get(el.parentId) : undefined,
    groupId: el.groupId ? groups.get(el.groupId) : undefined,
    productSceneProductId: el.productSceneProductId
      ? ids.get(el.productSceneProductId)
      : undefined,
  }));
};

/**
 * Deep-clone a page into a NEW page inserted right after it. Every element
 * gets a fresh id AND a fresh originId — a duplicate that kept the source's
 * originIds would read as linked to page 1 even though per-page edits are
 * deliberately local. Returns null at the cap or on a bogus pageNumber.
 */
export const duplicatePageAt = (
  output: DesignerOutput,
  pageNumber: number,
  newPageId?: string
): DesignerOutput | null => {
  if (
    !isValidPage(output, pageNumber) ||
    pageCount(output) >= MAX_PAGES_PER_OUTPUT
  ) {
    return null;
  }
  const sourceBg = pageBackground(output, pageNumber);
  const copy: DesignerPageContent = {
    id: newPageId ?? genId(),
    background: sourceBg ? JSON.parse(JSON.stringify(sourceBg)) : undefined,
    children: cloneElementsForDuplication(pageChildren(output, pageNumber), 'fresh'),
  };
  const pages = [...(output.pages ?? [])];
  // pageNumber 0 inserts at the head of the extras array (as page 2).
  pages.splice(pageNumber, 0, copy);
  return { ...output, pages };
};
