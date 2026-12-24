import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fitTextToBox, type MeasureText } from '@postmill-ai/nestjs-libraries/media/designer-doc/fit-text';
import { TextFormatPanel } from './text-format-panel';
import { announceTextEditDiscarded } from '../text-edit-session';
import {
  createDesignerStore,
  type DesignerElement,
  type DesignerOutput,
} from '../designer.store';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ orgId: 'org-1' }),
}));

vi.mock('./use-brand-colors', () => ({ useBrandColors: (): never[] => [] }));
vi.mock('./use-brand-fonts', async (importOriginal) => ({
  ...(await importOriginal()),
  useBrandFonts: (): never[] => [],
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => async () => ({ ok: true, json: async (): Promise<never[]> => [] }),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('../fonts', () => ({
  DESIGNER_FONTS: [],
  ensureFontLoaded: () => Promise.resolve(),
}));

vi.mock('../measure-text', () => ({
  fittedFontSize: (element: { fontSize?: number }) => element.fontSize ?? 16,
  growBoxFor: () => ({}),
  measureForElement: (): undefined => undefined,
}));

const measure: MeasureText = (text, size) => text.length * size * 0.5;

const fitted = (element: DesignerElement) =>
  fitTextToBox(
    {
      text: element.text ?? '',
      width: element.width,
      height: element.height,
      fontSize: element.fontSize ?? 16,
      lineHeight: element.lineHeight,
      letterSpacing: element.letterSpacing,
      autoFit: element.autoFit,
      minFontSize: element.autoFitMinFontSize,
    },
    measure
  );

const mountPanel = async (store: ReturnType<typeof createDesignerStore>) => {
  const view = render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <TextFormatPanel store={store} />
    </SWRConfig>
  );
  await act(async () => {
    await Promise.resolve();
  });
  return view;
};

const renderPanel = async (overrides: Partial<DesignerElement> = {}) => {
  const store = createDesignerStore();
  store.getState().addElement({
    id: 'copy',
    type: 'text',
    x: 0,
    y: 0,
    width: 300,
    height: 80,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
    text: 'Summer sale this weekend only at our downtown store',
    fontSize: 40,
    fontFamily: 'Inter',
    fill: '#000000',
    ...overrides,
  } as DesignerElement);
  store.getState().setSelectedIds(['copy']);
  const view = await mountPanel(store);
  return { store, view };
};

const element = (store: ReturnType<typeof createDesignerStore>) =>
  (store.getState().doc.outputs[0] as DesignerOutput).children[0];

const autoFitSwitch = () =>
  screen.getByRole('switch', { name: 'Auto-fit text' });

afterEach(cleanup);

describe('TextFormatPanel auto-fit controls', () => {
  it('restores legacy fitting after enabling, remounting, and disabling auto-fit', async () => {
    const { store, view } = await renderPanel();
    const before = element(store);
    expect(before.autoFit).toBeUndefined();
    const beforeFit = fitted(before);

    fireEvent.click(autoFitSwitch());
    expect(element(store).autoFit).toBe(true);
    expect(element(store).autoFitPrevious).toBeNull();
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Minimum font size' }), {
      target: { value: '6' },
    });
    expect(element(store).autoFitMinFontSize).toBe(6);

    view.unmount();
    await mountPanel(store);
    fireEvent.click(autoFitSwitch());
    const after = element(store);
    expect(after.autoFit).toBeUndefined();
    expect(after.autoFitMinFontSize).toBeUndefined();
    expect(after.autoFitPrevious).toBeUndefined();
    expect(after.autoFitPreviousMinFontSize).toBeUndefined();
    expect(fitted(after)).toEqual(beforeFit);
  });

  it('returns newly created explicit-off text to false after a remount', async () => {
    const { store, view } = await renderPanel({
      autoFit: false,
      autoFitMinFontSize: 12,
    });

    fireEvent.click(autoFitSwitch());
    expect(element(store).autoFit).toBe(true);
    expect(element(store).autoFitPrevious).toBe(false);
    expect(element(store).autoFitPreviousMinFontSize).toBe(12);
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Minimum font size' }), {
      target: { value: '6' },
    });

    view.unmount();
    await mountPanel(store);
    fireEvent.click(autoFitSwitch());

    expect(element(store).autoFit).toBe(false);
    expect(element(store).autoFitMinFontSize).toBe(12);
    expect(element(store).autoFitPrevious).toBeUndefined();
    expect(element(store).autoFitPreviousMinFontSize).toBeUndefined();
  });

  it('clamps the minimum to the authored font size', async () => {
    const { store } = await renderPanel({ autoFit: true, fontSize: 16 });
    const minimum = screen.getByRole('spinbutton', { name: 'Minimum font size' });

    fireEvent.change(minimum, { target: { value: '99' } });

    expect(element(store).autoFitMinFontSize).toBe(16);
    expect((minimum as HTMLInputElement).value).toBe('16');
  });

  it('retains a highlighted run when an Inspector select takes focus', async () => {
    const { store } = await renderPanel();
    const editor = document.createElement('div');
    editor.setAttribute('data-text-editor-id', 'copy');
    editor.setAttribute('contenteditable', 'true');
    editor.tabIndex = 0;
    editor.textContent = 'Summer sale this weekend only at our downtown store';
    document.body.appendChild(editor);
    editor.focus();
    expect(document.activeElement).toBe(editor);
    const range = document.createRange();
    range.setStart(editor.firstChild!, 0);
    range.setEnd(editor.firstChild!, 6);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    act(() => document.dispatchEvent(new Event('selectionchange')));

    const weight = screen.getByRole('combobox', { name: 'Weight' });
    weight.focus();
    selection.removeAllRanges();
    act(() => document.dispatchEvent(new Event('selectionchange')));
    fireEvent.change(weight, { target: { value: '700' } });

    expect(element(store).fontWeight).toBeUndefined();
    expect(element(store).richText).toEqual([
      { text: 'Summer', fontWeight: 700 },
      { text: ' sale this weekend only at our downtown store' },
    ]);

    editor.focus();
    range.setStart(editor.firstChild!, 2);
    range.collapse(true);
    selection.addRange(range);
    act(() => document.dispatchEvent(new Event('selectionchange')));
    weight.focus();
    fireEvent.change(weight, { target: { value: '500' } });
    expect(element(store).fontWeight).toBe(500);
    expect(element(store).richText?.every((run) => run.fontWeight === 500)).toBe(true);
    editor.remove();
  });

  it('forgets the highlighted range once the edit session ends without it', async () => {
    const { store } = await renderPanel();
    const editor = document.createElement('div');
    editor.setAttribute('data-text-editor-id', 'copy');
    editor.setAttribute('contenteditable', 'true');
    editor.tabIndex = 0;
    editor.textContent = 'Summer sale this weekend only at our downtown store';
    document.body.appendChild(editor);
    editor.focus();
    const range = document.createRange();
    range.setStart(editor.firstChild!, 0);
    range.setEnd(editor.firstChild!, 6);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    act(() => document.dispatchEvent(new Event('selectionchange')));

    // Escape discards the edit and unmounts the overlay: no editor remains,
    // so the remembered range is stale.
    editor.remove();

    const weight = screen.getByRole('combobox', { name: 'Weight' });
    fireEvent.pointerDown(weight);
    fireEvent.change(weight, { target: { value: '700' } });

    // With no live editor selection the Inspector styles the whole layer at
    // element level, exactly as it did before the retained-selection change.
    expect(element(store).fontWeight).toBe(700);
    expect(element(store).richText).toBeUndefined();
  });

  it('forgets the remembered range when the overlay reports a discarded session', async () => {
    const { store } = await renderPanel();
    const editor = document.createElement('div');
    editor.setAttribute('data-text-editor-id', 'copy');
    editor.setAttribute('contenteditable', 'true');
    editor.tabIndex = 0;
    editor.textContent = 'Summer sale this weekend only at our downtown store';
    document.body.appendChild(editor);
    editor.focus();
    const range = document.createRange();
    range.setStart(editor.firstChild!, 0);
    range.setEnd(editor.firstChild!, 6);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    act(() => document.dispatchEvent(new Event('selectionchange')));

    // The overlay announced a discard (Escape) and the session is over.
    selection.removeAllRanges();
    act(() => announceTextEditDiscarded('copy'));

    fireEvent.change(screen.getByRole('combobox', { name: 'Weight' }), {
      target: { value: '700' },
    });

    expect(element(store).fontWeight).toBe(700);
    expect(element(store).richText).toBeUndefined();
    editor.remove();
  });

  it('keeps the highlighted run when the pointer enters the panel before the editor closes', async () => {
    const { store } = await renderPanel();
    const editor = document.createElement('div');
    editor.setAttribute('data-text-editor-id', 'copy');
    editor.setAttribute('contenteditable', 'true');
    editor.tabIndex = 0;
    editor.textContent = 'Summer sale this weekend only at our downtown store';
    document.body.appendChild(editor);
    editor.focus();
    const range = document.createRange();
    range.setStart(editor.firstChild!, 0);
    range.setEnd(editor.firstChild!, 6);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    act(() => document.dispatchEvent(new Event('selectionchange')));

    const weight = screen.getByRole('combobox', { name: 'Weight' });
    // The pointerdown that ends the edit by moving into the Inspector still
    // sees the editor mounted, so the remembered range is carried over.
    fireEvent.pointerDown(weight);
    weight.focus();
    selection.removeAllRanges();
    act(() => document.dispatchEvent(new Event('selectionchange')));
    fireEvent.change(weight, { target: { value: '700' } });

    expect(element(store).fontWeight).toBeUndefined();
    expect(element(store).richText).toEqual([
      { text: 'Summer', fontWeight: 700 },
      { text: ' sale this weekend only at our downtown store' },
    ]);
    editor.remove();
  });

  it('keeps the highlighted run through a multi-step Inspector control', async () => {
    const { store } = await renderPanel();
    const editor = document.createElement('div');
    editor.setAttribute('data-text-editor-id', 'copy');
    editor.setAttribute('contenteditable', 'true');
    editor.tabIndex = 0;
    editor.textContent = 'Summer sale this weekend only at our downtown store';
    document.body.appendChild(editor);
    editor.focus();
    const range = document.createRange();
    range.setStart(editor.firstChild!, 0);
    range.setEnd(editor.firstChild!, 6);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    act(() => document.dispatchEvent(new Event('selectionchange')));

    const weight = screen.getByRole('combobox', { name: 'Weight' });
    // The pointerdown that starts the Inspector interaction sees the editor
    // mounted and hands the highlighted range over to the panel.
    fireEvent.pointerDown(weight);
    // The blur then unmounts the overlay; opening a popover and picking a
    // value is a second pointerdown with no editor in the DOM.
    editor.remove();
    fireEvent.pointerDown(weight);
    fireEvent.change(weight, { target: { value: '700' } });

    expect(element(store).fontWeight).toBeUndefined();
    expect(element(store).richText).toEqual([
      { text: 'Summer', fontWeight: 700 },
      { text: ' sale this weekend only at our downtown store' },
    ]);
  });

  it('styles the intended slice when the selection crosses a line break', async () => {
    const { store } = await renderPanel({
      text: 'ab\ncd',
      richText: [{ text: 'ab\ncd' }],
    });
    const editor = document.createElement('div');
    editor.setAttribute('data-text-editor-id', 'copy');
    editor.setAttribute('contenteditable', 'true');
    editor.tabIndex = 0;
    // What runsToHtml emits for the run text 'ab\ncd'.
    editor.innerHTML = 'ab<br>cd';
    document.body.appendChild(editor);
    editor.focus();
    const cd = editor.childNodes[2] as Text;
    const range = document.createRange();
    range.setStart(cd, 0);
    range.setEnd(cd, 2);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    act(() => document.dispatchEvent(new Event('selectionchange')));

    fireEvent.change(screen.getByRole('combobox', { name: 'Weight' }), {
      target: { value: '700' },
    });

    // 'cd' is offsets [3, 5) in run text: 'ab' plus the '\n' the <br> stands
    // for. Measuring with Range.toString() skipped the break and styled '\nc'.
    expect(element(store).richText).toEqual([
      { text: 'ab\n' },
      { text: 'cd', fontWeight: 700 },
    ]);
    editor.remove();
  });

  it('counts the newline a div block adds when Chrome splits lines', async () => {
    const { store } = await renderPanel({
      text: 'ab\ncd\nef',
      richText: [{ text: 'ab\ncd\nef' }],
    });
    const editor = document.createElement('div');
    editor.setAttribute('data-text-editor-id', 'copy');
    editor.setAttribute('contenteditable', 'true');
    editor.tabIndex = 0;
    // What Enter inside the contenteditable produces in Chrome: a div starts
    // the rest of the line, and the commit serializer puts the block's '\n'
    // before its content.
    editor.innerHTML = 'ab<div>cd</div><div>ef</div>';
    document.body.appendChild(editor);
    editor.focus();
    const ef = editor.querySelectorAll('div')[1].firstChild as Text;
    const range = document.createRange();
    range.setStart(ef, 0);
    range.setEnd(ef, 2);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    act(() => document.dispatchEvent(new Event('selectionchange')));

    fireEvent.change(screen.getByRole('combobox', { name: 'Weight' }), {
      target: { value: '700' },
    });

    // 'ef' starts at offset 6 of the serialized 'ab\ncd\nef'. Ignoring the
    // blocks' newlines measured [4, 6) and styled 'd\n' instead.
    expect(element(store).richText).toEqual([
      { text: 'ab\ncd\n' },
      { text: 'ef', fontWeight: 700 },
    ]);
    editor.remove();
  });

  it('styles the intended slice when typing has not been committed yet', async () => {
    const { store } = await renderPanel({
      text: 'abcd',
      richText: [{ text: 'abcd' }],
    });
    const editor = document.createElement('div');
    editor.setAttribute('data-text-editor-id', 'copy');
    editor.setAttribute('contenteditable', 'true');
    editor.tabIndex = 0;
    // The user typed 'X' after 'ab' during the edit; the store still reads
    // 'abcd' because typing only commits on blur.
    editor.textContent = 'abXcd';
    document.body.appendChild(editor);
    editor.focus();
    const textNode = editor.firstChild as Text;
    const range = document.createRange();
    range.setStart(textNode, 3);
    range.setEnd(textNode, 5);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    act(() => document.dispatchEvent(new Event('selectionchange')));

    fireEvent.change(screen.getByRole('combobox', { name: 'Weight' }), {
      target: { value: '700' },
    });

    // DOM offsets [3, 5) select 'cd'; applied to the store runs 'abcd' raw
    // they clamped to [3, 4) and styled only 'd'.
    expect(element(store).richText).toEqual([
      { text: 'ab' },
      { text: 'cd', fontWeight: 700 },
    ]);
    editor.remove();
  });

  it('maps a selection on a typed div line back to uncommitted run text', async () => {
    const { store } = await renderPanel({
      text: 'abcd',
      richText: [{ text: 'abcd' }],
    });
    const editor = document.createElement('div');
    editor.setAttribute('data-text-editor-id', 'copy');
    editor.setAttribute('contenteditable', 'true');
    editor.tabIndex = 0;
    // Chrome split the line on Enter; the serializer puts the block's '\n'
    // before 'cd', so the editor reads 'ab\ncd' while the store is 'abcd'.
    editor.innerHTML = 'ab<div>cd</div>';
    document.body.appendChild(editor);
    editor.focus();
    const cd = editor.querySelector('div')!.firstChild as Text;
    const range = document.createRange();
    range.setStart(cd, 0);
    range.setEnd(cd, 2);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    act(() => document.dispatchEvent(new Event('selectionchange')));

    fireEvent.change(screen.getByRole('combobox', { name: 'Weight' }), {
      target: { value: '700' },
    });

    // 'cd' is [3, 5) in the serialized editor text and [2, 4) in the store.
    expect(element(store).richText).toEqual([
      { text: 'ab' },
      { text: 'cd', fontWeight: 700 },
    ]);
    editor.remove();
  });
});

describe('TextFormatPanel streamlined controls', () => {
  it('uses full-width alignment controls and full case labels with the existing updates', async () => {
    const { store } = await renderPanel();

    const align = screen.getByRole('radio', { name: 'Align left' });
    expect(align.className).toContain('flex-1');
    expect(align.className).toContain('h-[36px]');
    fireEvent.click(screen.getByRole('radio', { name: 'Align center' }));
    expect(element(store).align).toBe('center');

    fireEvent.click(screen.getByRole('radio', { name: 'UPPERCASE' }));
    expect(element(store).textTransform).toBe('uppercase');
    fireEvent.click(screen.getByRole('radio', { name: 'lowercase' }));
    expect(element(store).textTransform).toBe('lowercase');
    fireEvent.click(screen.getByRole('radio', { name: 'Title Case' }));
    expect(element(store).textTransform).toBe('capitalize');
    fireEvent.click(screen.getByRole('radio', { name: 'As typed' }));
    expect(element(store).textTransform).toBe('none');
  });

  it('folds advanced spacing into a collapsed, mounted section and keeps common spacing visible', async () => {
    const { store } = await renderPanel();
    const disclosure = screen.getByRole('button', { name: 'More spacing' });
    const paragraph = screen.getByRole('spinbutton', { name: 'Paragraph space', hidden: true });
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');
    expect(paragraph.closest('[hidden]')).not.toBeNull();
    expect(screen.getByRole('spinbutton', { name: 'Line height' }).closest('[hidden]')).toBeNull();
    expect(screen.getByRole('spinbutton', { name: 'Letter spacing' }).closest('[hidden]')).toBeNull();

    fireEvent.click(disclosure);
    expect(disclosure.getAttribute('aria-expanded')).toBe('true');
    fireEvent.change(paragraph, { target: { value: '12' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: 'First-line indent' }), { target: { value: '8' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Horizontal scale' }), { target: { value: '0.8' } });
    expect(element(store)).toMatchObject({ paragraphSpacing: 12, firstLineIndent: 8, textScaleX: 0.8 });

    fireEvent.click(disclosure);
    expect(paragraph.closest('[hidden]')).not.toBeNull();
    expect((paragraph as HTMLInputElement).value).toBe('12');
  });

  it('labels gradient fill commits from the Fill section as format_text', async () => {
    const { store } = await renderPanel({
      fillGradient: {
        type: 'linear',
        angle: 0,
        stops: [
          { offset: 0, color: '#000000' },
          { offset: 1, color: '#FFFFFF' },
        ],
      },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Add stop' }));

    expect(element(store).fillGradient?.stops).toHaveLength(3);
    expect(store.getState().historyLabels.at(-1)).toBe('format_text');
  });

  it('does not duplicate path, shadow, or outline controls in the Text panel', async () => {
    await renderPanel({ textShadow: { color: '#000000', blur: 4, offsetX: 2, offsetY: 2 } });
    expect(screen.queryByText('Text Path')).toBeNull();
    expect(screen.queryByText('Drop shadow')).toBeNull();
    expect(screen.queryByRole('switch', { name: 'Outline' })).toBeNull();
  });
});
