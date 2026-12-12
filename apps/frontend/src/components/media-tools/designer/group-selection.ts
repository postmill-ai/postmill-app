import { groupBounds } from '@postmill-ai/nestjs-libraries/media/designer-doc/layer-tree';
import type { DesignerElement } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';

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
