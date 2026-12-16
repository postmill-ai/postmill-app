import {
  descendantIds,
  groupBounds,
  groupGeometryPatches,
  isEffectivelyLocked,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/layer-tree';
import type { Box } from '@postmill-ai/nestjs-libraries/media/designer-doc/align-distribute';
import type { DesignerElement } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';

export type SelectionGeometryTarget = Box & Pick<DesignerElement, 'type'>;

export const selectionGeometryTargets = (
  children: DesignerElement[],
  selectedIds: string[]
): SelectionGeometryTarget[] => {
  const selected = new Set(selectedIds);
  const covered = new Set<string>();
  for (const element of children) {
    if (selected.has(element.id) && element.type === 'group') {
      for (const id of descendantIds(children, element.id)) covered.add(id);
    }
  }
  return children.flatMap((element): SelectionGeometryTarget[] => {
    if (!selected.has(element.id) || covered.has(element.id)) return [];
    if (element.type === 'group') {
      const bounds = groupBounds(children, element.id);
      return bounds ? [{ id: element.id, type: element.type, ...bounds }] : [];
    }
    return [{
      id: element.id,
      type: element.type,
      x: element.x,
      y: element.y,
      width: element.width,
      height: element.height,
    }];
  });
};

export const selectionTargetGeometryPatches = (
  children: DesignerElement[],
  target: SelectionGeometryTarget,
  updates: Partial<DesignerElement>,
  canMove: (element: DesignerElement) => boolean = () => true
) => {
  const patches = target.type === 'group'
    ? groupGeometryPatches(children, target.id, updates)
    : [{ id: target.id, updates }];
  const byId = new Map(children.map((element) => [element.id, element]));
  return patches.filter((patch) => {
    const element = byId.get(patch.id);
    return !!element && canMove(element);
  });
};

const patchMatchesElement = (
  element: DesignerElement,
  updates: Partial<DesignerElement>,
): boolean =>
  Object.entries(updates).every(
    ([key, value]) => (element as unknown as Record<string, unknown>)[key] === value,
  );

/**
 * Apply one alignment/distribution result to every movable member of a target.
 *
 * This is the single write path for Arrange, the Inspector and the assistant:
 * locked layers (including members of locked groups) are skipped, patches that
 * would write the value a layer already has are dropped, and the return value
 * says whether anything actually moved so callers only push history for a real
 * change.
 */
export const applySelectionTargetGeometry = (
  children: DesignerElement[],
  target: SelectionGeometryTarget,
  updates: Partial<DesignerElement>,
  updateElement: (id: string, updates: Partial<DesignerElement>) => boolean,
): boolean => {
  const byId = new Map(children.map((element) => [element.id, element]));
  let changed = false;
  const patches = selectionTargetGeometryPatches(
    children,
    target,
    updates,
    (element) => !isEffectivelyLocked(children, element),
  );
  for (const patch of patches) {
    const element = byId.get(patch.id);
    if (!element || patchMatchesElement(element, patch.updates)) continue;
    if (updateElement(patch.id, patch.updates)) changed = true;
  }
  return changed;
};

export const selectedGroupOutlines = (
  children: DesignerElement[],
  selectedIds: string[]
) => {
  const byId = new Map(children.map((element) => [element.id, element]));
  const groupIds = new Set<string>();
  for (const id of selectedIds) {
    const element = byId.get(id);
    if (!element) continue;
    if (element.type === 'group') groupIds.add(element.id);
    else if (element.parentId && byId.get(element.parentId)?.type === 'group') {
      groupIds.add(element.parentId);
    }
  }
  return Array.from(groupIds).flatMap((groupId) => {
    const bounds = groupBounds(children, groupId);
    return bounds ? [{ groupId, ...bounds }] : [];
  });
};
