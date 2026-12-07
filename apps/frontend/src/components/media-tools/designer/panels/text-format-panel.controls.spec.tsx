import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fitTextToBox, type MeasureText } from '@postmill-ai/nestjs-libraries/media/designer-doc/fit-text';
import { TextFormatPanel } from './text-format-panel';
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

vi.mock('./use-brand-colors', () => ({ useBrandColors: () => [] }));
vi.mock('./use-brand-fonts', async (importOriginal) => ({
  ...(await importOriginal()),
  useBrandFonts: () => [],
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => async () => ({ ok: true, json: async () => [] }),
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
  measureForElement: () => undefined,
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
  screen.getByRole('switch', { name: 'Auto-fit text', exact: true });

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

  it('does not duplicate path, shadow, or outline controls in the Text panel', async () => {
    await renderPanel({ textShadow: { color: '#000000', blur: 4, offsetX: 2, offsetY: 2 } });
    expect(screen.queryByText('Text Path')).toBeNull();
    expect(screen.queryByText('Drop shadow')).toBeNull();
    expect(screen.queryByRole('switch', { name: 'Outline' })).toBeNull();
  });
});
