'use client';

import { FC, ReactNode } from 'react';
import type { Editor } from '@tiptap/core';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import {
  MenuItem,
  ToolbarDropdown,
} from '@postmill-ai/frontend/components/composer/toolbar-dropdown';

const TEXT_STYLE_MARKS = [
  'bold',
  'italic',
  'socialTextStyle',
  'monospace',
  'underline',
  'strike',
];

const TextStyleOption: FC<{
  label: string;
  active: boolean;
  onSelect: () => void;
}> = ({ label, active, onSelect }) => (
  <button
    type="button"
    aria-label={label}
    aria-pressed={active}
    onClick={onSelect}
    className="select-none cursor-pointer rounded-[6px] w-[30px] h-[30px] flex justify-center items-center text-textColor"
  >
    <span aria-hidden="true" className="text-[12px] font-[600]">
      Aa
    </span>
  </button>
);

export const TextStylePicker: FC<{
  editor: Editor | null;
  children?: ReactNode;
}> = ({ editor, children }) => {
  const t = useT();
  const isActive = (name: string, attributes?: Record<string, unknown>) =>
    editor?.isActive(name, attributes) ?? false;
  const normalActive = TEXT_STYLE_MARKS.every((mark) => !isActive(mark));

  const clearAlphabetStyles = () => {
    if (!editor) return null;
    return editor.chain().unsetMark('socialTextStyle').unsetMark('monospace');
  };

  const toggleAlphabetMark = (name: 'bold' | 'italic') => {
    const chain = clearAlphabetStyles();
    if (!chain) return;
    chain.toggleMark(name).focus().run();
  };

  const toggleBoldItalic = () => {
    const chain = clearAlphabetStyles();
    if (!chain || !editor) return;
    const active = isActive('bold') && isActive('italic');
    if (active) {
      chain.unsetMark('bold').unsetMark('italic').focus().run();
      return;
    }
    chain.setMark('bold').setMark('italic').focus().run();
  };

  const toggleExclusiveMark = (name: 'monospace') => {
    if (!editor) return;
    const active = isActive(name);
    const chain = editor
      .chain()
      .unsetMark('bold')
      .unsetMark('italic')
      .unsetMark('socialTextStyle')
      .unsetMark(name);
    if (!active) {
      chain.setMark(name);
    }
    chain.focus().run();
  };

  const toggleCustomStyle = (textStyle: 'script' | 'small-caps') => {
    if (!editor) return;
    const active = isActive('socialTextStyle', { textStyle });
    const chain = editor
      .chain()
      .unsetMark('bold')
      .unsetMark('italic')
      .unsetMark('monospace')
      .unsetMark('socialTextStyle');
    if (!active) {
      chain.setMark('socialTextStyle', { textStyle });
    }
    chain.focus().run();
  };

  const clearTextStyles = () => {
    if (!editor) return;
    const chain = editor.chain();
    TEXT_STYLE_MARKS.forEach((mark) => chain.unsetMark(mark));
    chain.focus().run();
  };

  const option = (
    label: string,
    renderedLabel: ReactNode,
    active: boolean,
    onSelect: () => void,
  ) => (
    <MenuItem label={renderedLabel}>
      <TextStyleOption label={label} active={active} onSelect={onSelect} />
    </MenuItem>
  );

  return (
    <ToolbarDropdown
      label={t('text_style', 'Text style')}
      width={280}
      closeOnSelect={false}
      icon={
        <span aria-hidden="true" className="text-[12px] font-[600]">
          Aa
        </span>
      }
    >
      {option(
        t('normal_text', 'Normal text'),
        t('normal_text', 'Normal text'),
        normalActive,
        clearTextStyles,
      )}
      {option(
        t('bold', 'Bold'),
        <span className="font-bold">{t('bold', 'Bold')}</span>,
        isActive('bold') && !isActive('italic'),
        () => toggleAlphabetMark('bold'),
      )}
      {option(
        t('italic', 'Italic'),
        <span className="italic">{t('italic', 'Italic')}</span>,
        isActive('italic') && !isActive('bold'),
        () => toggleAlphabetMark('italic'),
      )}
      {option(
        t('bold_italic', 'Bold italic'),
        <span className="font-bold italic">
          {t('bold_italic', 'Bold italic')}
        </span>,
        isActive('bold') && isActive('italic'),
        toggleBoldItalic,
      )}
      {option(
        t('script', 'Script'),
        <span data-text-style="script">{t('script', 'Script')}</span>,
        isActive('socialTextStyle', { textStyle: 'script' }),
        () => toggleCustomStyle('script'),
      )}
      {option(
        t('small_caps', 'Small caps'),
        <span data-text-style="small-caps">
          {t('small_caps', 'Small caps')}
        </span>,
        isActive('socialTextStyle', { textStyle: 'small-caps' }),
        () => toggleCustomStyle('small-caps'),
      )}
      {option(
        t('monospace', 'Monospace'),
        <span className="font-mono">{t('monospace', 'Monospace')}</span>,
        isActive('monospace'),
        () => toggleExclusiveMark('monospace'),
      )}
      {option(
        t('underline', 'Underline'),
        <span className="underline">{t('underline', 'Underline')}</span>,
        isActive('underline'),
        () => editor?.chain().toggleUnderline().focus().run(),
      )}
      {option(
        t('strikethrough', 'Strikethrough'),
        <span className="line-through">
          {t('strikethrough', 'Strikethrough')}
        </span>,
        isActive('strike'),
        () => editor?.chain().toggleMark('strike').focus().run(),
      )}
      {children}
      <p className="px-[10px] py-[8px] text-[11px] leading-[1.45] text-newTableText border-t border-newTableBorder mt-[4px]">
        {t(
          'text_style_accessibility_note',
          'Works on Facebook, Instagram, LinkedIn, X and Threads. Use it for a few words: screen readers may skip styled letters.',
        )}
      </p>
    </ToolbarDropdown>
  );
};
