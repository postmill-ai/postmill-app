import type { DesignerDoc } from './designer.store';

/**
 * A pending `.pdesign` import creates its design on the server, but the response
 * must only be adopted if the editor still owns the document/session the import
 * started from. Otherwise a slow import can replace work the user did while it
 * was in flight, or a design they opened/started in the meantime.
 */
export interface DesignImportState {
  designSession: number;
  doc: DesignerDoc;
  designName: string;
}

export interface DesignImportStore {
  getState: () => DesignImportState;
}

export interface DesignImportToken {
  /** Caller-owned sequence; any newer import or start/open action supersedes it. */
  sequence: number;
  session: number;
  doc: DesignerDoc;
  designName: string;
}

export type DesignImportStatus =
  | 'current'
  | 'superseded'
  | 'session-changed'
  | 'document-changed';

export type DesignImportOutcome =
  | 'adopt'
  | 'declined'
  | 'superseded'
  | 'session-changed'
  | 'document-changed';

export const beginDesignImport = (
  store: DesignImportStore,
  sequence: number
): DesignImportToken => {
  const state = store.getState();
  return {
    sequence,
    session: state.designSession,
    doc: state.doc,
    designName: state.designName,
  };
};

export const classifyDesignImport = (
  store: DesignImportStore,
  token: DesignImportToken,
  currentSequence: number
): DesignImportStatus => {
  if (currentSequence !== token.sequence) return 'superseded';
  const state = store.getState();
  if (state.designSession !== token.session) return 'session-changed';
  // Documents are immutable snapshots, so an edit changes the identity. The
  // name is checked separately because renaming only dirties the metadata.
  if (state.doc !== token.doc || state.designName !== token.designName) {
    return 'document-changed';
  }
  return 'current';
};

/**
 * Decides whether a completed import may be adopted.
 *
 * A newer action or a different design session always wins. If only the current
 * document changed, the caller can supply a confirmation callback so the user
 * makes a fresh, explicit discard decision before their newer edits are replaced.
 */
export const settleDesignImport = async (
  store: DesignImportStore,
  token: DesignImportToken,
  currentSequence: () => number,
  confirmDocumentChanges?: () => Promise<boolean>
): Promise<DesignImportOutcome> => {
  const status = classifyDesignImport(store, token, currentSequence());
  if (status === 'current') return 'adopt';
  if (status !== 'document-changed' || !confirmDocumentChanges) return status;
  if (!(await confirmDocumentChanges())) return 'declined';

  // The confirmation is async: another import/open may have won while it was
  // open, in which case the stale response still must not be adopted.
  const after = classifyDesignImport(store, token, currentSequence());
  if (after === 'superseded' || after === 'session-changed') return after;
  return 'adopt';
};
