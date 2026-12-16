/**
 * The subset of a saved file the uploader hands back to its host. The full File
 * row is spread in at runtime; only this shape is part of the completion
 * contract (folder id is what a persistent upload notice needs).
 */
export type UploadedFile = {
  id?: string;
  name?: string;
  originalName?: string | null;
  folderId?: string | null;
  [key: string]: unknown;
};
