'use client';

import React, { useCallback, useRef, useState } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useDecisionModal } from '@postmill-ai/frontend/components/layout/new-modal';
import { readErrorMessage } from '@postmill-ai/frontend/components/media-tools/designer/read-error-message';
import { isFolderNotEmptyError } from '@postmill-ai/frontend/components/media-tools/designer/panels/template-folders';

/** Shape returned by `GET /files/folders` (a full nested tree, name-asc). */
export type FolderItem = {
  id: string;
  name: string;
  color: string | null;
  tags?: string | null;
  description?: string | null;
  parentId: string | null;
  children: FolderItem[];
  _count: { files: number; children: number };
  storageProviderId?: string | null;
  storageProvider?: { id: string; type: string; name: string } | null;
};

export function findFolder(folders: FolderItem[], id: string): FolderItem | null {
  for (const f of folders) {
    if (f.id === id) return f;
    if (f.children) {
      const found = findFolder(f.children, id);
      if (found) return found;
    }
  }
  return null;
}

/** Flattens the tree into a depth-tagged list, for pickers and select menus. */
export function collectFolders(
  items: FolderItem[],
  depth = 0
): { id: string; name: string; depth: number }[] {
  const result: { id: string; name: string; depth: number }[] = [];
  for (const item of items) {
    result.push({ id: item.id, name: item.name, depth });
    if (item.children) result.push(...collectFolders(item.children, depth + 1));
  }
  return result;
}

/**
 * The root→leaf chain leading to a folder, used by the breadcrumb and to build
 * the URL path. Empty for "All Files" or an id that is no longer in the tree.
 */
export function ancestorsOf(
  folders: FolderItem[],
  id: string | null
): FolderItem[] {
  if (!id) return [];
  for (const folder of folders) {
    if (folder.id === id) return [folder];
    const below = ancestorsOf(folder.children || [], id);
    if (below.length) return [folder, ...below];
  }
  return [];
}

/**
 * URL path segments for a folder: its ancestor names, except where a name is
 * shared by siblings. Sibling names aren't enforced unique, and a name-only
 * path always resolves to the first match (see {@link resolveFolderPath}), so
 * an ambiguous level names the folder by id instead. The resolver accepts
 * either, which keeps every click pointing at the folder the user chose.
 */
export function folderPathSegments(
  folders: FolderItem[],
  id: string | null
): string[] {
  const chain = ancestorsOf(folders, id);
  return chain.map((folder, depth) => {
    const siblings = depth === 0 ? folders : chain[depth - 1].children || [];
    const sameName = siblings.filter((sibling) => sibling.name === folder.name);
    return sameName.length > 1 ? folder.id : folder.name;
  });
}

/**
 * The reverse of {@link ancestorsOf}: resolve URL segments against the tree.
 * A segment matches a sibling name first, then a folder id. Returns null for
 * the root or a path that no longer exists (a folder was renamed or deleted).
 * Names aren't enforced unique, so a legacy name-only path still picks the
 * first match; {@link folderPathSegments} emits an id at those levels.
 */
export function resolveFolderPath(
  folders: FolderItem[],
  segments: string[]
): string | null {
  let level = folders;
  let resolved: string | null = null;
  for (const segment of segments) {
    const match =
      level.find((folder) => folder.name === segment) ??
      level.find((folder) => folder.id === segment);
    if (!match) return null;
    resolved = match.id;
    level = match.children || [];
  }
  return resolved;
}

/**
 * Direct children of the selected folder — or the tree roots at "All Files".
 * The full tree is already fetched for the sidebar, so the browse area needs no
 * extra request to show its subfolders.
 */
export function childrenOf(
  folders: FolderItem[],
  selectedFolderId: string | null
): FolderItem[] {
  if (!selectedFolderId) return folders;
  return findFolder(folders, selectedFolderId)?.children ?? [];
}

/**
 * Folder delete flow shared by the sidebar tree and the file list's folder
 * context menu (the two `DELETE /files/folders/:id` callers). A non-empty
 * folder 400s with "Folder is not empty"; the user gets one confirm to delete
 * anyway via `?force=true`, which unfiles the files (they land in All Files)
 * and re-parents subfolders to root — nothing is deleted but the folder.
 */
export function useFolderDelete(opts: {
  selectedFolderId: string | null;
  onSelectFolder: (id: string | null) => void;
  onRefresh: () => void;
  /** Force-deleting unfiles the folder's files — any file list is stale until refetched. */
  onContentsUnfiled?: () => void;
}) {
  const fetch = useFetch();
  const toaster = useToaster();
  const t = useT();
  const decision = useDecisionModal();
  const { selectedFolderId, onSelectFolder, onRefresh, onContentsUnfiled } = opts;

  return useCallback(
    async (id: string) => {
      let force = false;
      let res = await fetch(`/files/folders/${id}`, { method: 'DELETE' });
      if (!res.ok) {
        const message = await readErrorMessage(
          res,
          t('cannot_delete_folder', 'Could not delete folder')
        );
        if (!isFolderNotEmptyError(res.status, message)) {
          toaster.show(message, 'warning');
          return;
        }
        const confirmed = await decision.open({
          title: t('delete_folder', 'Delete folder'),
          description: t(
            'delete_folder_unfile_contents_all_files',
            'Delete folder and move contents to All Files?'
          ),
          approveLabel: t('delete', 'Delete'),
          cancelLabel: t('cancel', 'Cancel'),
          approveDanger: true,
        });
        if (!confirmed) return;
        force = true;
        res = await fetch(`/files/folders/${id}?force=true`, { method: 'DELETE' });
        if (!res.ok) {
          toaster.show(
            await readErrorMessage(res, t('cannot_delete_folder', 'Could not delete folder')),
            'warning'
          );
          return;
        }
      }
      toaster.show(t('folder_deleted', 'Folder deleted'), 'success');
      if (selectedFolderId === id) onSelectFolder(null);
      onRefresh();
      if (force) onContentsUnfiled?.();
    },
    [fetch, toaster, t, decision, selectedFolderId, onSelectFolder, onRefresh, onContentsUnfiled]
  );
}

/**
 * Drop-target wiring shared by the sidebar tree, folder tiles and folder rows.
 * File tiles set the dragged file id as `text/plain`; dropping calls
 * `PUT /files/:id/move`.
 *
 * `dragenter`/`dragleave` fire for every descendant, so a per-target counter is
 * needed to know when the pointer has genuinely left.
 */
export function useFolderDropTarget(onDropFile: (fileId: string, folderId: string | null) => void) {
  const [dragOverFolderId, setDragOverFolderId] = useState<string | null | undefined>(undefined);
  const counters = useRef<Map<string, number>>(new Map());

  const key = (folderId: string | null) => folderId || '__all__';

  const onDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
  }, []);

  const onDragEnter = useCallback((folderId: string | null) => {
    const k = key(folderId);
    counters.current.set(k, (counters.current.get(k) || 0) + 1);
    setDragOverFolderId(folderId);
  }, []);

  const onDragLeave = useCallback((folderId: string | null) => {
    const k = key(folderId);
    const count = (counters.current.get(k) || 0) - 1;
    if (count <= 0) {
      counters.current.delete(k);
      setDragOverFolderId((prev) => (prev === folderId ? undefined : prev));
    } else {
      counters.current.set(k, count);
    }
  }, []);

  const onDrop = useCallback(
    (e: React.DragEvent, folderId: string | null) => {
      e.preventDefault();
      e.stopPropagation();
      setDragOverFolderId(undefined);
      counters.current.delete(key(folderId));

      const fileId = e.dataTransfer.getData('text/plain');
      if (!fileId) return;
      onDropFile(fileId, folderId);
    },
    [onDropFile]
  );

  /** Spread onto a drop target; `isOver` drives the highlight. */
  const dropProps = useCallback(
    (folderId: string | null) => ({
      onDragOver,
      onDragEnter: () => onDragEnter(folderId),
      onDragLeave: () => onDragLeave(folderId),
      onDrop: (e: React.DragEvent) => onDrop(e, folderId),
    }),
    [onDragOver, onDragEnter, onDragLeave, onDrop]
  );

  const isOver = useCallback(
    (folderId: string | null) => dragOverFolderId !== undefined && dragOverFolderId === folderId,
    [dragOverFolderId]
  );

  return { dropProps, isOver };
}
