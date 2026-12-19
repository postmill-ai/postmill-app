import type { DesignerDoc, DesignerElement, DesignerOutput } from './designer-doc.schema';
import {
  smartReflow,
  estimateFocalPoint,
  computeContainerBoxes,
  computeGroupBoxes,
  computeTextStackBoxes,
  repairSeededLayout,
  reflowBackground,
  boxOverlapRatio,
  CONTAINED_RATIO,
  type GroupBox,
  type TypeBasisCanvas,
} from './reflow';
import { genId } from './designer-doc.migrate';

/**
 * Clone a source element into a target output, scaling/centering it with
 * `smartReflow`. A supplied `originId` links it for shared updates; omitting
 * it removes the source link for an independent copy. `groupBox` (the element's group combined bbox on
 * the SOURCE canvas) lets grouped pairs — CTA label + pill/underline, badge +
 * label — reflow through one shared anchor instead of splitting apart.
 * `containerBox` (the layout panel the element sits inside, source-space) makes
 * it reflow horizontally against that panel instead of the whole canvas.
 */
export const seedCopy = (
  el: DesignerElement,
  sourceOutput: TypeBasisCanvas,
  targetOutput: TypeBasisCanvas & { formatId?: string },
  originId: string | undefined,
  groupBox?: GroupBox,
  containerBox?: GroupBox
): DesignerElement => {
  const smart = smartReflow(
    el,
    sourceOutput,
    targetOutput,
    groupBox,
    containerBox
  );
  const newW = smart.width ?? el.width;
  const newH = smart.height ?? el.height;
  const base: DesignerElement = JSON.parse(JSON.stringify(el));
  const copy: DesignerElement = {
    ...base,
    id: genId(),
  };
  if (originId) copy.originId = originId;
  else delete copy.originId;
  Object.assign(copy, smart);
  if (copy.x === undefined) copy.x = (targetOutput.width - newW) / 2;
  if (copy.y === undefined) copy.y = (targetOutput.height - newH) / 2;
  if (
    copy.type === 'image' &&
    copy.fitMode === 'cover' &&
    !copy.focalPoint &&
    copy.naturalWidth &&
    copy.naturalHeight
  ) {
    copy.focalPoint = estimateFocalPoint(copy.naturalWidth, copy.naturalHeight);
  }
  return copy;
};

export const resizeImageOutput = (
  output: DesignerOutput,
  width: number,
  height: number,
  formatId?: string,
  name?: string
): DesignerOutput => {
  const resized: DesignerOutput = {
    ...output,
    width,
    height,
    formatId: formatId ?? output.formatId,
    name: name ?? output.name,
  };
  const groupBoxes = computeGroupBoxes(output.children, output);
  const stackBoxes = computeTextStackBoxes(output.children, output);
  const containerBoxes = computeContainerBoxes(output.children);
  resized.children = output.children.map((el) =>
    seedCopy(
      el,
      output,
      resized,
      el.originId || el.id,
      stackBoxes.get(el) ?? (el.groupId ? groupBoxes.get(el.groupId) : undefined),
      containerBoxes.get(el)
    )
  );
  resized.pages = output.pages?.map((page) => {
    const pageBoxes = computeGroupBoxes(page.children, output);
    const pageStacks = computeTextStackBoxes(page.children, output);
    const pageContainers = computeContainerBoxes(page.children);
    return {
      ...page,
      children: page.children.map((el) =>
        seedCopy(
          el,
          output,
          resized,
          el.originId || el.id,
          pageStacks.get(el) ?? (el.groupId ? pageBoxes.get(el.groupId) : undefined),
          pageContainers.get(el)
        )
      ),
    };
  });
  return resized;
};

export const seedChildren = (
  elements: DesignerElement[],
  sourceOutput: TypeBasisCanvas,
  targetOutput: TypeBasisCanvas & { formatId?: string },
  originIdFor: (el: DesignerElement) => string | undefined
): DesignerElement[] => {
  const groupBoxes = computeGroupBoxes(elements, sourceOutput);
  const stackBoxes = computeTextStackBoxes(elements, sourceOutput, true);
  const backdropStackBoxes = new Map<number, GroupBox>();
  elements.forEach((element, index) => {
    if (element.type !== 'text' || !element.text?.trim() || element.hidden || (element.opacity ?? 1) <= 0) return;
    const stackBox = stackBoxes.get(element);
    if (!stackBox) return;
    for (let candidateIndex = index - 1; candidateIndex >= 0; candidateIndex--) {
      const candidate = elements[candidateIndex];
      if (candidate.type !== 'shape' || candidate.hidden || candidate.groupId) continue;
      if (candidate.width >= sourceOutput.width * 0.95 || candidate.height >= sourceOutput.height * 0.95) continue;
      if (boxOverlapRatio(element, candidate) < CONTAINED_RATIO) continue;
      backdropStackBoxes.set(candidateIndex, stackBox);
      break;
    }
  });
  const containerBoxes = computeContainerBoxes(elements);
  const copies = elements.map((el, index) =>
    seedCopy(
      el,
      sourceOutput,
      targetOutput,
      originIdFor(el),
      stackBoxes.get(el) ?? backdropStackBoxes.get(index) ?? (el.groupId ? groupBoxes.get(el.groupId) : undefined),
      containerBoxes.get(el)
    )
  );
  const repaired = repairSeededLayout(elements, copies, sourceOutput, targetOutput);
  const idMap = new Map(elements.map((el, index) => [el.id, copies[index].id]));
  return repaired.map((copy, index) => {
    const next = { ...copy };
    const parentId = elements[index].parentId;
    if (parentId) next.parentId = idMap.get(parentId) ?? parentId;
    if (next.productSceneProductId) {
      const productId = idMap.get(next.productSceneProductId);
      if (productId) next.productSceneProductId = productId;
      else delete next.productSceneProductId;
    }
    return next;
  });
};

/** Restore only visible primary origins absent from a linked target's first page. */
export const restoreMissingPrimaryElements = (
  primary: DesignerOutput,
  target: DesignerOutput
): { output: DesignerOutput; restored: number } => {
  const targetOrigins = new Set(
    target.children.flatMap((element) => element.originId ? [element.originId] : [])
  );
  const missingIndexes = primary.children.flatMap((element, index) =>
    element.originId && !element.hidden && (element.opacity ?? 1) > 0 && !targetOrigins.has(element.originId)
      ? [index]
      : []
  );
  if (!missingIndexes.length) return { output: target, restored: 0 };

  const missing = new Set(missingIndexes);
  const seeded = seedChildren(primary.children, primary, target, (element) => element.originId);
  const targetByOrigin = new Map(
    target.children.flatMap((element) => element.originId ? [[element.originId, element] as const] : [])
  );
  const idMap = new Map<string, string>();
  primary.children.forEach((element, index) => {
    const existing = element.originId ? targetByOrigin.get(element.originId) : undefined;
    idMap.set(element.id, existing?.id ?? seeded[index].id);
  });

  const additions = new Map<number, DesignerElement>();
  missingIndexes.forEach((index) => {
    const copy = { ...seeded[index] };
    if (copy.parentId) copy.parentId = idMap.get(copy.parentId) ?? copy.parentId;
    if (copy.productSceneProductId) {
      const productId = idMap.get(copy.productSceneProductId);
      if (productId) copy.productSceneProductId = productId;
      else delete copy.productSceneProductId;
    }
    additions.set(index, copy);
  });

  const children = [...target.children];
  for (let index = primary.children.length - 1; index >= 0; index--) {
    const addition = additions.get(index);
    if (!addition) continue;
    const following = primary.children.slice(index + 1)
      .map((element) => idMap.get(element.id))
      .find((id): id is string => !!id && children.some((element) => element.id === id));
    if (following) {
      children.splice(children.findIndex((element) => element.id === following), 0, addition);
      continue;
    }
    const preceding = primary.children.slice(0, index).reverse()
      .map((element) => idMap.get(element.id))
      .find((id): id is string => !!id && children.some((element) => element.id === id));
    if (preceding) {
      children.splice(children.findIndex((element) => element.id === preceding) + 1, 0, addition);
    } else {
      children.push(addition);
    }
  }

  return { output: { ...target, children }, restored: missing.size };
};

/** Rebuild a stored static template's variants from its unchanged primary output. */
export const reseedImageOutputsFromPrimary = (doc: DesignerDoc): DesignerDoc => {
  const primary = doc.outputs[0];
  if (!primary || !('children' in primary)) return doc;
  return {
    ...doc,
    outputs: doc.outputs.map((output, index) => {
      if (index === 0 || !('children' in output)) return output;
      const target = {
        ...output,
        background: primary.background,
        typeBudget: primary.typeBudget,
      } as DesignerOutput;
      const pages = primary.pages?.map((page) => ({
        ...page,
        id: genId(),
        children: seedChildren(
          page.children,
          primary,
          target,
          () => genId()
        ),
      }));
      return {
        ...target,
        bg: reflowBackground(primary.bg, target),
        children: seedChildren(primary.children, primary, target, (el) => el.originId),
        ...(pages?.length ? { pages } : { pages: undefined }),
      };
    }),
  } as DesignerDoc;
};
