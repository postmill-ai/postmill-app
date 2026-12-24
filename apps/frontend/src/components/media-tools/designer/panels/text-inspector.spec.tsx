import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TextInspector } from './text-inspector';
import { ensureFontLoaded } from '../fonts';
import { sharedStageRef } from '../stage-ref';
import {
  createDesignerStore,
  type DesignerElement,
  type DesignerOutput,
} from '../designer.store';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (key: string, fallback: string, vars?: Record<string, unknown>) =>
      vars
        ? fallback.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(vars[name]))
        : fallback,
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
  ensureFontLoaded: vi.fn(() => Promise.resolve()),
}));

vi.mock('../measure-text', () => ({
  fittedFontSize: (element: { fontSize?: number }) => element.fontSize ?? 16,
  measureForElement: () => (line: string, size: number) => line.length * size * 0.5,
  fitStyleBoxFor: (
    element: { text?: string; width: number; height: number; lineHeight?: number },
    fontSize: number,
    _measure: unknown,
    shrinkHeight = false,
  ) => {
    const lines = Math.ceil((element.text?.length ?? 0) * fontSize * 0.5 / Math.max(1, element.width));
    const height = Math.ceil(Math.max(1, lines) * (element.lineHeight || 1.2) * fontSize);
    return height > element.height || (shrinkHeight && height < element.height) ? { height } : {};
  },
}));

vi.mock('./designer-assistant-panel', () => ({
  DesignerAssistantPanel: (): null => null,
}));

type Store = ReturnType<typeof createDesignerStore>;

const textElement = (id: string, text: string): DesignerElement =>
  ({
    id,
    type: 'text',
    text,
    x: 120,
    y: 80,
    width: 240,
    height: 60,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
    fontSize: 16,
    fontFamily: 'Inter',
    fill: '#123456',
  }) as DesignerElement;

const output = (store: Store, index: number) =>
  store.getState().doc.outputs[index] as DesignerOutput;

const renderInspector = async (store: Store) => {
  const rendered = render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <TextInspector store={store} />
    </SWRConfig>
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return rendered;
};

const clickStyle = async (name: string | RegExp) => {
  fireEvent.click(screen.getByRole('button', { name }));
  await act(async () => {
    await Promise.resolve();
  });
};

const createSecondOutputPageTwoSelection = () => {
  const store = createDesignerStore();
  store.getState().addElement(textElement('page-one', 'Page one'));
  store.getState().addOutput({ formatId: 'story', name: 'Story', width: 1080, height: 1920 });
  store.getState().addPage();
  store.getState().addElement(textElement('page-two', 'Page two'));
  store.getState().setSelectedIds(['page-two']);
  return store;
};

afterEach(() => {
  sharedStageRef.current = null;
  vi.clearAllMocks();
});

describe('TextInspector type tool', () => {
  it('puts Horizontal/Vertical first and activates the tool without editing text', async () => {
    const store = createDesignerStore();
    store.getState().addElement(textElement('copy', 'Keep me'));
    const before = store.getState().doc;
    await renderInspector(store);

    const vertical = screen.getByRole('radio', { name: 'Vertical' });
    expect(vertical.compareDocumentPosition(screen.getByText('Text Styles'))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    fireEvent.click(vertical);

    expect(store.getState().activeTool).toBe('type-vertical');
    expect(store.getState().lastToolPerGroup.type).toBe('type-vertical');
    expect(store.getState().doc).toBe(before);
  });
});

describe('TextInspector paged text', () => {
  it('keeps page 1 controls and linked-output edits unchanged', async () => {
    const store = createDesignerStore();
    store.getState().addElement(textElement('page-one', 'Page one'));
    store.getState().addOutput({ formatId: 'story', name: 'Story', width: 1080, height: 1920 });
    store.getState().setCurrentOutput(0);
    store.getState().setSelectedIds(['page-one']);
    await renderInspector(store);

    expect(screen.getByText('Text Styles')).toBeTruthy();
    expect(screen.getByText('Pairings')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Text formatting' })).toBeTruthy();
    await clickStyle(/Heading 1/);

    expect(output(store, 0).children[0]).toMatchObject({ id: 'page-one', fontSize: 48, fontWeight: 700 });
    expect(output(store, 1).children[0]).toMatchObject({ fontFamily: 'Inter', fontWeight: 700, lineHeight: 1.1 });
  });

  it('shows page 2 controls and edits only the selected page text', async () => {
    const store = createSecondOutputPageTwoSelection();
    const linkedPageOneFontSize = output(store, 1).children[0].fontSize;
    store.getState().setOutputBackground({ type: 'color', color: '#000000' });
    await renderInspector(store);

    expect(screen.getByText('Text Styles')).toBeTruthy();
    expect(screen.getByText('Pairings')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Text formatting' })).toBeTruthy();
    const warning = screen.getByRole('alert');
    expect(warning.textContent).toContain('Text is hard to read on this background');
    expect(warning.textContent).not.toContain('Low contrast');
    expect(warning.textContent).not.toMatch(/\d+\.\d+:1/);
    expect(warning.className).toContain('text-yellow-800');
    expect(warning.className).toContain('dark:text-yellow-200');
    expect(screen.getByTestId('designer-contrast-fixes').className).toContain('flex-nowrap');

    expect(screen.queryByRole('button', { name: 'Darken background' })).toBeNull();
    await clickStyle(/Heading 1/);
    fireEvent.click(screen.getByRole('button', { name: 'Text color' }));
    const colorTrigger = screen.getByRole('button', { name: '#123456', expanded: true });
    expect(colorTrigger.getAttribute('aria-expanded')).toBe('true');
    const color = screen.getByRole('textbox', { name: 'Hex color' });
    fireEvent.change(color, { target: { value: '#abcdef' } });
    fireEvent.blur(color);

    expect(output(store, 1).pages?.[0].children.find((element) => element.id === 'page-two')).toMatchObject({
      id: 'page-two',
      fontSize: 64,
      fontWeight: 700,
      fill: '#ABCDEF',
    });
    expect(output(store, 1).children[0]).toMatchObject({ fontSize: linkedPageOneFontSize, fill: '#123456' });
    expect(output(store, 0).children[0]).toMatchObject({ fontSize: 16, fill: '#123456' });
    expect(output(store, 0).pages).toBeUndefined();
  });

  it('darkens a full-bleed image directly below the text without stacking dimmers', async () => {
    const store = createDesignerStore();
    const canvas = store.getState().doc.outputs[0];
    store.getState().addElement({
      id: 'full-bleed-photo',
      type: 'image',
      src: 'photo.png',
      x: 0,
      y: 0,
      width: canvas.width,
      height: canvas.height,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
    } as DesignerElement);
    store.getState().addElement({ ...textElement('image-text', 'Read me'), fill: '#ffffff' });
    await renderInspector(store);
    const historyDepth = store.getState().history.length;

    fireEvent.click(screen.getByRole('button', { name: 'Darken background' }));
    let children = output(store, 0).children;
    expect(children.map((element) => element.id)).toEqual([
      'full-bleed-photo',
      children[1].id,
      'image-text',
    ]);
    expect(children[1]).toMatchObject({
      type: 'shape',
      name: 'Background Dimmer',
      x: 0,
      y: 0,
      width: canvas.width,
      height: canvas.height,
      opacity: 0.75,
    });
    expect(children[0]).toMatchObject({ id: 'full-bleed-photo', src: 'photo.png' });
    expect(children[2]).toMatchObject({ id: 'image-text', fill: '#ffffff' });
    expect(store.getState().selectedIds).toEqual(['image-text']);
    expect(store.getState().history).toHaveLength(historyDepth + 1);

    fireEvent.click(screen.getByRole('button', { name: 'Darken background' }));
    children = output(store, 0).children;
    expect(children.filter((element) => element.name === 'Background Dimmer')).toHaveLength(1);
    expect(children).toHaveLength(3);
    expect(store.getState().history).toHaveLength(historyDepth + 1);
  });

  it('resamples the dimmed background and clears the contrast warning', async () => {
    const store = createDesignerStore();
    store.getState().addElement({ ...textElement('sampled-text', 'Read me'), fill: '#ffffff' });
    const node = {
      getClientRect: () => ({ x: 0, y: 0, width: 100, height: 40 }),
      visible: vi.fn(),
      getLayer: () => ({ batchDraw: vi.fn() }),
    };
    sharedStageRef.current = {
      findOne: () => node,
      toCanvas: () => {
        const value = output(store, 0).children.some((element) => element.name === 'Background Dimmer') ? 64 : 255;
        return {
          width: 1,
          height: 1,
          getContext: () => ({
            getImageData: () => ({ data: new Uint8ClampedArray([value, value, value, 255]) }),
          }),
        };
      },
    } as any;
    await renderInspector(store);
    expect(screen.getByRole('alert').textContent).toContain('Text is hard to read on this background');

    fireEvent.click(screen.getByRole('button', { name: 'Darken background' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(output(store, 0).children.some((element) => element.name === 'Background Dimmer')).toBe(true);
    expect(output(store, 0).children.find((element) => element.id === 'sampled-text')?.fill).toBe('#ffffff');
  });

  it('toggles and groups a backdrop with the primary text on page 2 only', async () => {
    const store = createSecondOutputPageTwoSelection();
    await renderInspector(store);

    expect(screen.getByRole('group', { name: 'Readability' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add Text Backdrop' })).toBeNull();
    const description = 'Adds a solid or see-through box behind the text, so it stays readable on busy photos.';
    expect(screen.getByText(description)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'About Text backdrop' }).getAttribute('data-tooltip-content')).toBe(description);
    const toggle = screen.getByRole('switch', { name: 'Text backdrop' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);

    const pageOne = output(store, 1).children;
    const pageTwo = output(store, 1).pages?.[0].children ?? [];
    const backdrop = pageTwo.find((element) => element.name === 'Text Backdrop');
    const primary = pageTwo.find((element) => element.id === 'page-two');
    expect(backdrop).toMatchObject({
      type: 'shape',
      x: 112,
      y: 76,
      width: 256,
      height: 68,
    });
    expect(primary?.parentId).toBe(backdrop?.parentId);
    expect(primary?.parentId).toBeTruthy();
    expect(store.getState().selectedIds).toEqual(['page-two']);
    expect(pageOne).toHaveLength(1);
    expect(pageOne[0].name).not.toBe('Text Backdrop');
    expect(output(store, 0).pages).toBeUndefined();

    const enabledToggle = screen.getByRole('switch', { name: 'Text backdrop' });
    expect(enabledToggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(enabledToggle);

    const afterRemoval = output(store, 1).pages?.[0].children ?? [];
    expect(afterRemoval.some((element) => element.name === 'Text Backdrop')).toBe(false);
    expect(afterRemoval.filter((element) => element.type === 'group')).toHaveLength(0);
    expect(afterRemoval.find((element) => element.id === 'page-two')?.parentId).toBeUndefined();
    expect(store.getState().selectedIds).toEqual(['page-two']);
    expect(output(store, 1).children).toHaveLength(1);
    expect(screen.getByRole('switch', { name: 'Text backdrop' }).getAttribute('aria-checked')).toBe('false');

    fireEvent.click(screen.getByRole('switch', { name: 'Text backdrop' }));
    const secondAddition = output(store, 1).pages?.[0].children ?? [];
    expect(secondAddition.filter((element) => element.type === 'group')).toHaveLength(1);
    expect(secondAddition.some((element) => element.name === 'Text Backdrop')).toBe(true);
    expect(store.getState().selectedIds).toEqual(['page-two']);
    fireEvent.click(screen.getByRole('switch', { name: 'Text backdrop' }));

    const finalChildren = output(store, 1).pages?.[0].children ?? [];
    expect(finalChildren.filter((element) => element.type === 'group')).toHaveLength(0);
    expect(finalChildren).toHaveLength(1);
    expect(finalChildren[0]).toMatchObject({ id: 'page-two', type: 'text' });
    expect(store.getState().selectedIds).toEqual(['page-two']);
  });

  it('reuses and preserves an existing text group when toggling a backdrop', async () => {
    const store = createDesignerStore();
    store.getState().addElement(textElement('grouped-text', 'Grouped'));
    store.getState().groupSelection(['grouped-text']);
    store.getState().setSelectedIds(['grouped-text']);
    const originalGroup = output(store, 0).children.find((element) => element.type === 'group');
    const originalGroupId = output(store, 0).children.find((element) => element.id === 'grouped-text')?.groupId;
    await renderInspector(store);

    fireEvent.click(screen.getByRole('switch', { name: 'Text backdrop' }));
    const withBackdrop = output(store, 0).children;
    expect(withBackdrop.filter((element) => element.type === 'group')).toHaveLength(1);
    expect(withBackdrop.find((element) => element.type === 'group')?.id).toBe(originalGroup?.id);
    expect(withBackdrop.find((element) => element.name === 'Text Backdrop')?.parentId).toBe(originalGroup?.id);
    expect(store.getState().selectedIds).toEqual(['grouped-text']);

    fireEvent.click(screen.getByRole('switch', { name: 'Text backdrop' }));
    const restored = output(store, 0).children;
    expect(restored.some((element) => element.name === 'Text Backdrop')).toBe(false);
    expect(restored.find((element) => element.type === 'group')?.id).toBe(originalGroup?.id);
    expect(restored.find((element) => element.id === 'grouped-text')).toMatchObject({
      parentId: originalGroup?.id,
      groupId: originalGroupId,
    });
    expect(store.getState().selectedIds).toEqual(['grouped-text']);
  });

  it('preserves colors and rich-run typography when applying a style', async () => {
    const store = createDesignerStore();
    store.getState().addElement({
      ...textElement('rich', 'Rich text'),
      fill: '#123456',
      fillGradient: {
        type: 'linear',
        angle: 45,
        stops: [
          { offset: 0, color: '#111111' },
          { offset: 1, color: '#eeeeee' },
        ],
      },
      richText: [
        { text: 'Rich', fill: '#aa0000', fontFamily: 'Georgia', fontSize: 18, fontWeight: 400 },
        { text: ' text', fill: '#00aa00', fontFamily: 'Arial', fontSize: 28, fontWeight: 700 },
      ],
    });
    store.getState().setSelectedIds(['rich']);
    await renderInspector(store);

    await clickStyle(/Heading 1/);

    const current = output(store, 0).children[0];
    expect(current.fill).toBe('#123456');
    expect(current.fillGradient?.angle).toBe(45);
    expect(current.richText?.map((run) => run.fill)).toEqual(['#aa0000', '#00aa00']);
    expect(current.richText?.map((run) => run.fontFamily)).toEqual(['Georgia', 'Arial']);
    expect(current.richText?.map((run) => run.fontSize)).toEqual([18, 28]);
    expect(current.richText?.map((run) => run.fontWeight)).toEqual([400, 700]);
    expect(current.fontSize).toBe(48);
  });

  it('uses bounded canvas-relative sizing with a stable style hierarchy', async () => {
    const store = createDesignerStore(1200, 675);
    store.getState().addElement(textElement('heading', 'Heading'));
    store.getState().setSelectedIds(['heading']);
    await renderInspector(store);

    await clickStyle(/Heading 1/);
    expect(output(store, 0).children[0].fontSize).toBe(40);
    await clickStyle('Body');

    const current = output(store, 0).children[0];
    expect(current.fontSize).toBe(13);
    expect(current.height).toBe(60);
    expect(store.getState().doc.outputs[0]).toMatchObject({ width: 1200, height: 675 });
  });

  it('resolves the preset font before committing measured growth', async () => {
    let resolveFont = () => {};
    vi.mocked(ensureFontLoaded).mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolveFont = resolve;
    }));
    const store = createDesignerStore();
    store.getState().addElement(textElement('deferred', 'A much longer heading'));
    store.getState().setSelectedIds(['deferred']);
    await renderInspector(store);
    const depth = store.getState().history.length;

    fireEvent.click(screen.getByRole('button', { name: /Heading 1/ }));
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].fontSize).toBe(16);
    expect(store.getState().history).toHaveLength(depth);

    resolveFont();
    await waitFor(() => expect(output(store, 0).children[0].fontSize).toBe(48));
    expect(ensureFontLoaded).toHaveBeenCalledWith('Inter', [700], false);
    expect(output(store, 0).children[0].height).toBe(159);
    expect(store.getState().history).toHaveLength(depth + 1);
  });

  it('keeps the clicked style when the pointer leaves before its font resolves', async () => {
    let resolveFont = () => {};
    vi.mocked(ensureFontLoaded).mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolveFont = resolve;
    }));
    const store = createDesignerStore();
    store.getState().addElement(textElement('deferred-leave', 'A much longer heading'));
    store.getState().setSelectedIds(['deferred-leave']);
    await renderInspector(store);
    const depth = store.getState().history.length;
    const heading = screen.getByRole('button', { name: /Heading 1/ });

    fireEvent.click(heading);
    fireEvent.mouseLeave(heading);
    expect(output(store, 0).children[0].fontSize).toBe(16);

    resolveFont();
    await waitFor(() => expect(output(store, 0).children[0].fontSize).toBe(48));
    expect(output(store, 0).children[0].height).toBe(159);
    expect(store.getState().history).toHaveLength(depth + 1);
  });

  it('does not push history when the text is removed before its font resolves', async () => {
    let resolveFont = () => {};
    vi.mocked(ensureFontLoaded).mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolveFont = resolve;
    }));
    const store = createDesignerStore();
    store.getState().addElement(textElement('deferred-delete', 'A much longer heading'));
    store.getState().setSelectedIds(['deferred-delete']);
    await renderInspector(store);

    fireEvent.click(screen.getByRole('button', { name: /Heading 1/ }));
    act(() => { store.getState().removeElement('deferred-delete'); });
    const depth = store.getState().history.length;

    await act(async () => {
      resolveFont();
      await Promise.resolve();
    });
    expect(output(store, 0).children).toHaveLength(0);
    expect(store.getState().history).toHaveLength(depth);
  });

  it('shrinks feature-grown boxes only back to their remembered authored height', async () => {
    const store = createDesignerStore();
    store.getState().addElement(textElement('grown', 'A much longer heading'));
    store.getState().setSelectedIds(['grown']);
    await renderInspector(store);

    await clickStyle(/Heading 1/);
    expect(output(store, 0).children[0].height).toBe(159);
    await clickStyle('Body');
    expect(output(store, 0).children[0].height).toBe(60);
    await clickStyle(/Heading 1/);
    expect(output(store, 0).children[0].height).toBe(159);
    await clickStyle('Reset style');
    expect(output(store, 0).children[0].height).toBe(60);
  });

  it('ignores a stale slow-font apply after a newer preset wins', async () => {
    let resolveHeading = () => {};
    let resolveBody = () => {};
    vi.mocked(ensureFontLoaded)
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveHeading = resolve; }))
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveBody = resolve; }));
    const store = createDesignerStore();
    store.getState().addElement(textElement('raced', 'Race'));
    store.getState().setSelectedIds(['raced']);
    await renderInspector(store);
    const depth = store.getState().history.length;

    fireEvent.click(screen.getByRole('button', { name: /Heading 1/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Body' }));
    resolveBody();
    await waitFor(() => expect(output(store, 0).children[0].fontSize).toBe(16));
    expect(store.getState().history).toHaveLength(depth + 1);

    resolveHeading();
    await act(async () => { await Promise.resolve(); });
    expect(output(store, 0).children[0].fontSize).toBe(16);
    expect(store.getState().history).toHaveLength(depth + 1);
  });

  it('shows the real Heading 2 hierarchy and highlights only the active base preset', async () => {
    const store = createDesignerStore();
    store.getState().addElement(textElement('hierarchy', 'Hierarchy'));
    store.getState().setSelectedIds(['hierarchy']);
    await renderInspector(store);

    const heading1 = screen.getByRole('button', { name: 'Heading 1' });
    const heading2 = screen.getByRole('button', { name: 'Heading 2' });
    const subheading = screen.getByRole('button', { name: 'Subheading' });
    expect(heading1.querySelector('span')?.style.fontSize).toBe('22px');
    expect(heading2.querySelector('span')?.style.fontSize).toBe('18px');
    expect(subheading.querySelector('span')?.style.fontSize).toBe('16px');
    expect(heading2.querySelector('span')?.style.fontFamily).toBe('"Inter"');

    await clickStyle('Heading 2');
    expect(output(store, 0).children[0]).toMatchObject({ fontSize: 36, fontWeight: 700 });
    expect(heading2.getAttribute('aria-pressed')).toBe('true');
    expect(subheading.getAttribute('aria-pressed')).toBe('false');

    await clickStyle('Subheading');
    expect(output(store, 0).children[0]).toMatchObject({ fontSize: 24, fontWeight: 600 });
    expect(heading2.getAttribute('aria-pressed')).toBe('false');
    expect(subheading.getAttribute('aria-pressed')).toBe('true');
  });

  it('keeps an active preset highlighted when rich-run typography intentionally differs', async () => {
    const store = createDesignerStore();
    store.getState().addElement({
      ...textElement('rich-active', 'Rich active'),
      richText: [{ text: 'Rich', fontFamily: 'Georgia', fontSize: 18 }, { text: ' active', fontWeight: 700 }],
    });
    store.getState().setSelectedIds(['rich-active']);
    await renderInspector(store);

    await clickStyle('Heading 2');
    expect(screen.getByRole('button', { name: 'Heading 2' }).getAttribute('aria-pressed')).toBe('true');
    expect(output(store, 0).children[0].richText?.map((run) => run.fontFamily)).toEqual(['Georgia', undefined]);
  });

  it('uses real pairing font previews and explicit independent heading/body actions', async () => {
    const store = createDesignerStore();
    store.getState().addElement(textElement('paired', 'Pairing'));
    store.getState().setSelectedIds(['paired']);
    await renderInspector(store);

    const heading = screen.getByRole('button', { name: 'Apply Editorial heading' });
    const body = screen.getByRole('button', { name: 'Apply Editorial body' });
    const preview = heading.querySelectorAll('span')[1];
    expect(preview.style.fontFamily).toBe('"Playfair Display"');
    expect(preview.textContent).toBe('Editorial Heading');
    expect(body.querySelectorAll('span')[1].style.fontFamily).toBe('"Inter"');

    await clickStyle('Apply Editorial body');
    expect(output(store, 0).children[0]).toMatchObject({ fontFamily: 'Inter', fontSize: 16, lineHeight: 1.55 });
    expect(body.getAttribute('aria-pressed')).toBe('true');
    await clickStyle('Apply Editorial heading');
    expect(output(store, 0).children[0]).toMatchObject({ fontFamily: 'Playfair Display', fontSize: 48, fontWeight: 700 });
    expect(heading.getAttribute('aria-pressed')).toBe('true');
    expect(body.getAttribute('aria-pressed')).toBe('false');
  });
});
