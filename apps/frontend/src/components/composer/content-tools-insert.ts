import type { Editor } from '@tiptap/core';

export type ContentToolsInsertMode = 'append' | 'replace';

export const insertContentToolsResult = (
  editor: Editor | null,
  content: string,
  mode: ContentToolsInsertMode
) => {
  if (!editor || !content) {
    return false;
  }

  if (mode === 'replace') {
    return editor
      .chain()
      .focus()
      .selectAll()
      .insertContent({ type: 'text', text: content })
      .run();
  }

  return editor
    .chain()
    .focus('end')
    .insertContent({
      type: 'text',
      text: `${editor.isEmpty ? '' : '\n\n'}${content}`,
    })
    .run();
};
