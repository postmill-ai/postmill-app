import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import pl from '@postmill-ai/react/translation/locales/pl/translation.json';
import ru from '@postmill-ai/react/translation/locales/ru/translation.json';
import { MobileQuickActions, MobileToolsDialog, MobileToolsSheet, MobileWorkspaceSheet } from './mobile-designer-tools';
import { createDesignerStore, type VideoOutput } from './designer.store';
import { railMemoryKey } from './tools';

const imageElement = {
  id: 'image-1', type: 'image' as const, x: 0, y: 0, width: 100, height: 100,
  rotation: 0, opacity: 1, locked: false, hidden: false, src: '/image.png',
};

describe('MobileQuickActions', () => {
  it('exposes tools and Inspector and performs static selection actions', async () => {
    const store = createDesignerStore();
    const onSave = vi.fn();
    const onOpenTools = vi.fn();
    const onToggleInspector = vi.fn();
    render(<MobileQuickActions store={store} onSave={onSave} onOpenTools={onOpenTools} onToggleInspector={onToggleInspector} />);

    expect(screen.getByRole('button', { name: 'Undo', exact: true }).disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Duplicate', exact: true }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Tools', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Inspector', exact: true }));
    expect(onOpenTools).toHaveBeenCalledOnce();
    expect(onToggleInspector).toHaveBeenCalledOnce();

    act(() => {
      store.getState().addElement(imageElement);
      store.getState().setSelectedIds(['image-1']);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Duplicate', exact: true }));
    expect((store.getState().doc.outputs[0] as any).children).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Delete', exact: true }));
    expect((store.getState().doc.outputs[0] as any).children).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }));
    expect(onSave).toHaveBeenCalledOnce();
  });

  it('batches static multi-duplicate and multi-delete into one undo entry each', () => {
    const store = createDesignerStore();
    act(() => {
      store.getState().addElement(imageElement);
      store.getState().addElement({ ...imageElement, id: 'image-2' });
      store.getState().setSelectedIds(['image-1', 'image-2']);
    });
    render(<MobileQuickActions store={store} onSave={vi.fn()} onOpenTools={vi.fn()} onToggleInspector={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Duplicate', exact: true }));
    expect((store.getState().doc.outputs[0] as any).children).toHaveLength(4);
    expect(store.getState().selectedIds).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Undo', exact: true }));
    expect((store.getState().doc.outputs[0] as any).children).toHaveLength(2);

    act(() => store.getState().setSelectedIds(['image-1', 'image-2']));
    fireEvent.click(screen.getByRole('button', { name: 'Delete', exact: true }));
    expect((store.getState().doc.outputs[0] as any).children).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Undo', exact: true }));
    expect((store.getState().doc.outputs[0] as any).children).toHaveLength(2);
  });

  it('uses the selected video clip and reacts to track lock changes', async () => {
    const store = createDesignerStore();
    store.getState().setMode('video');
    const output = store.getState().doc.outputs[0] as VideoOutput;
    const trackId = output.tracks[0].id;
    store.getState().addClip(0, trackId, {
      id: 'clip-1', startMs: 0, endMs: 1000, src: '/image.png',
      x: 0, y: 0, width: 100, height: 100,
    });
    const selected = { outputIndex: 0, trackId, clipId: 'clip-1' };
    store.getState().setSelectedClip(selected);
    store.getState().setSelectedClips([{ trackId, clipId: 'clip-1' }]);
    render(<MobileQuickActions store={store} onSave={vi.fn()} onOpenTools={vi.fn()} onToggleInspector={vi.fn()} />);

    act(() => store.getState().setTrackLocked(0, trackId, true));
    expect(screen.getByRole('button', { name: 'Duplicate', exact: true }).disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Delete', exact: true }).disabled).toBe(true);
    act(() => store.getState().setTrackLocked(0, trackId, false));
    expect(screen.getByRole('button', { name: 'Duplicate', exact: true }).disabled).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Duplicate', exact: true }));
    expect((store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips).toHaveLength(2);
    act(() => {
      store.getState().setSelectedClips([{ trackId, clipId: 'clip-1' }]);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Delete', exact: true }));
    expect((store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips).toHaveLength(1);
    expect((store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips[0].id).not.toBe('clip-1');
  });

  it('duplicates a multi-clip selection in one undoable operation', () => {
    const store = createDesignerStore();
    store.getState().setMode('video');
    const output = store.getState().doc.outputs[0] as VideoOutput;
    const trackId = output.tracks[0].id;
    store.getState().addClip(0, trackId, {
      id: 'clip-1', startMs: 0, endMs: 1000, src: '/image.png',
      x: 0, y: 0, width: 100, height: 100, groupId: 'source-group',
    });
    store.getState().addClip(0, trackId, {
      id: 'clip-2', startMs: 2000, endMs: 3000, src: '/image.png',
      x: 100, y: 100, width: 100, height: 100, groupId: 'source-group',
    });
    store.getState().setSelectedClip({ outputIndex: 0, trackId, clipId: 'clip-1' });
    store.getState().setSelectedClips([
      { trackId, clipId: 'clip-1' },
      { trackId, clipId: 'clip-2' },
    ]);
    store.getState().setPlayhead(4000);
    const historyLength = store.getState().history.length;
    render(<MobileQuickActions store={store} onSave={vi.fn()} onOpenTools={vi.fn()} onToggleInspector={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Duplicate', exact: true }));

    let clips = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    expect(clips).toHaveLength(4);
    expect(store.getState().history).toHaveLength(historyLength + 1);
    expect(store.getState().selectedClips).toHaveLength(2);
    expect(clips.filter((clip) => clip.groupId && clip.groupId !== 'source-group')).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: 'Undo', exact: true }));
    clips = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    expect(clips.map((clip) => clip.id)).toEqual(['clip-1', 'clip-2']);
  });
});

describe('MobileToolsSheet', () => {
  it('uses the shared tool registry and opens Brand', async () => {
    const onSelect = vi.fn();
    const onOpenBrand = vi.fn();
    render(
      <MobileToolsSheet
        activeTool="move"
        lastToolPerGroup={{}}
        aiAvailable
        onSelect={onSelect}
        activeToolOptions={{}}
        onToolOptionChange={vi.fn()}
        onOpenBrand={onOpenBrand}
      />
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Horizontal Type', exact: true }));
    expect(onSelect).toHaveBeenCalledWith('type-horizontal');
    fireEvent.click(screen.getByRole('button', { name: 'Brand', exact: true }));
    expect(onOpenBrand).toHaveBeenCalledOnce();
  });

  it('falls back to a working tool when Perspective Crop was remembered', () => {
    const onSelect = vi.fn();
    render(
      <MobileToolsSheet
        activeTool="move"
        lastToolPerGroup={{ [railMemoryKey('select')]: 'crop-perspective' }}
        aiAvailable
        onSelect={onSelect}
        activeToolOptions={{}}
        onToolOptionChange={vi.fn()}
        onOpenBrand={vi.fn()}
      />
    );
    // The remembered pending tool is skipped, so the group keeps its first
    // working member as the collapsed choice.
    expect(screen.getByRole('button', { name: 'Rectangular Marquee', exact: true })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show Select tools', exact: true }));
    const pending = screen.getByRole('button', { name: /Perspective Crop/ });
    expect(pending.hasAttribute('disabled')).toBe(true);
    expect(pending.getAttribute('data-tooltip-content')).toContain('not available yet');
    expect(pending.getAttribute('data-tooltip-content')).not.toContain('(C)');
    fireEvent.click(pending);
    expect(onSelect).not.toHaveBeenCalled();
    const workingCrop = screen.getByRole('button', { name: /^Crop\b/ });
    expect(workingCrop.hasAttribute('disabled')).toBe(false);
    fireEvent.click(workingCrop);
    expect(onSelect).toHaveBeenCalledWith('crop');
  });

  it.each([
    {
      locale: 'ru',
      translation: ru,
      expected: 'Перспективное кадрирование пока недоступно.',
    },
    {
      locale: 'pl',
      translation: pl,
      expected: 'Kadrowanie perspektywiczne nie jest jeszcze dostępne.',
    },
  ])('keeps the grammatically correct $locale hint on the pending row', async ({ locale, translation, expected }) => {
    const instance = i18next.createInstance();
    await instance.init({
      lng: locale,
      fallbackLng: 'en',
      defaultNS: 'translation',
      resources: { [locale]: { translation } },
      interpolation: { escapeValue: false },
    });
    render(
      <I18nextProvider i18n={instance}>
        <MobileToolsSheet
          activeTool="move"
          lastToolPerGroup={{}}
          aiAvailable
          onSelect={vi.fn()}
          activeToolOptions={{}}
          onToolOptionChange={vi.fn()}
          onOpenBrand={vi.fn()}
        />
      </I18nextProvider>
    );
    const collapsed = screen.getByRole('button', { name: translation.tool_marquee_rect });
    fireEvent.click(collapsed.parentElement!.querySelector('button[aria-expanded="false"]') as HTMLElement);
    const pending = screen.getByRole('button', { name: new RegExp(translation.tool_crop_perspective) });
    expect(pending.getAttribute('data-tooltip-content')).toBe(expected);
  });

  it('exposes non-default members with their own shortcuts and hints', () => {
    const onSelect = vi.fn();
    render(
      <MobileToolsSheet
        activeTool="move"
        lastToolPerGroup={{}}
        aiAvailable
        onSelect={onSelect}
        activeToolOptions={{}}
        onToolOptionChange={vi.fn()}
        onOpenBrand={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Show Retouch tools', exact: true }));
    const burn = screen.getByRole('button', { name: /Burn/ });
    expect(burn.getAttribute('data-tooltip-content')).toContain('(O)');
    expect(burn.getAttribute('data-tooltip-content')).toContain('darken pixels');
    fireEvent.click(burn);
    expect(onSelect).toHaveBeenCalledWith('burn');
  });
});

describe('MobileToolsDialog', () => {
  it('keeps the active tool, options, and option writes live while open', () => {
    const store = createDesignerStore();
    const LiveHarness = () => {
      const activeTool = store((state) => state.activeTool);
      const lastToolPerGroup = store((state) => state.lastToolPerGroup);
      const activeToolOptions = store((state) => state.toolOptions[activeTool]);
      return (
        <MobileToolsDialog
          open
          onClose={vi.fn()}
          activeTool={activeTool}
          lastToolPerGroup={lastToolPerGroup}
          aiAvailable
          onSelect={(toolId) => store.getState().setActiveTool(toolId)}
          activeToolOptions={activeToolOptions || {}}
          onToolOptionChange={(key, value) => store.getState().setToolOption(activeTool, key, value)}
          onOpenBrand={vi.fn()}
        />
      );
    };
    render(<LiveHarness />);

    fireEvent.click(screen.getByRole('button', { name: 'Rectangle', exact: true }));
    expect(screen.getByRole('button', { name: 'Rectangle', exact: true }).getAttribute('aria-pressed')).toBe('true');
    const radius = screen.getByRole('spinbutton', { name: 'Radius', exact: true });
    fireEvent.change(radius, { target: { value: '24' } });
    expect(store.getState().toolOptions['shape-rect']?.cornerRadius).toBe(24);
    expect(store.getState().toolOptions.move).toBeUndefined();
  });
});

describe('MobileWorkspaceSheet', () => {
  it('is non-modal and switches between half, expanded, and collapsed states', () => {
    const onClose = vi.fn();
    render(
      <MobileWorkspaceSheet open title="Inspector" onClose={onClose}>
        <div>Panel content</div>
      </MobileWorkspaceSheet>
    );
    const sheet = screen.getByRole('region', { name: 'Inspector' });
    expect(sheet.className).toContain('h-[32dvh]');
    expect(sheet.className).toContain('absolute');
    expect(sheet.className).toContain('max-h-full');
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Expand', exact: true }));
    expect(sheet.className).toContain('h-[65dvh]');
    fireEvent.click(screen.getByRole('button', { name: 'Half', exact: true }));
    expect(sheet.className).toContain('h-[32dvh]');
    fireEvent.click(screen.getByRole('button', { name: 'Collapse panel', exact: true }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('shares drag thresholds with keyboard controls and ignores unrelated pointers', () => {
    const onClose = vi.fn();
    render(
      <MobileWorkspaceSheet open title="Inspector" onClose={onClose}>
        <div>Panel content</div>
      </MobileWorkspaceSheet>
    );
    const sheet = screen.getByRole('region', { name: 'Inspector' });
    const handle = screen.getByRole('button', { name: 'Resize Inspector panel' });
    const pointer = (type: string, pointerId: number, clientY: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientY });
      Object.defineProperty(event, 'pointerId', { value: pointerId });
      fireEvent(handle, event);
    };

    fireEvent.click(screen.getByRole('button', { name: 'Expand', exact: true }));
    pointer('pointerdown', 1, 100);
    pointer('pointerup', 2, 160);
    expect(sheet.className).toContain('h-[65dvh]');
    pointer('pointerup', 1, 132);
    expect(sheet.className).toContain('h-[65dvh]');

    pointer('pointerdown', 1, 100);
    pointer('pointerup', 1, 133);
    expect(sheet.className).toContain('h-[32dvh]');
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(handle, { key: 'ArrowUp' });
    expect(sheet.className).toContain('h-[65dvh]');
    fireEvent.keyDown(handle, { key: 'ArrowDown' });
    expect(sheet.className).toContain('h-[32dvh]');
    fireEvent.keyDown(handle, { key: 'ArrowDown' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps the original start when a second pointer goes down', () => {
    const onClose = vi.fn();
    render(
      <MobileWorkspaceSheet open title="Inspector" onClose={onClose}>
        <div>Panel content</div>
      </MobileWorkspaceSheet>
    );
    const sheet = screen.getByRole('region', { name: 'Inspector' });
    const handle = screen.getByRole('button', { name: 'Resize Inspector panel' });
    const pointer = (type: string, pointerId: number, clientY: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientY });
      Object.defineProperty(event, 'pointerId', { value: pointerId });
      fireEvent(handle, event);
    };

    fireEvent.click(screen.getByRole('button', { name: 'Expand', exact: true }));
    pointer('pointerdown', 1, 100);
    pointer('pointerdown', 2, 400);
    pointer('pointerup', 1, 160);
    expect(sheet.className).toContain('h-[32dvh]');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('does not start a resize from a secondary mouse button', () => {
    const onClose = vi.fn();
    render(
      <MobileWorkspaceSheet open title="Inspector" onClose={onClose}>
        <div>Panel content</div>
      </MobileWorkspaceSheet>
    );
    const sheet = screen.getByRole('region', { name: 'Inspector' });
    const handle = screen.getByRole('button', { name: 'Resize Inspector panel' });
    const pointer = (type: string, clientY: number) => {
      const event = new MouseEvent(type, { bubbles: true, button: 2, clientY });
      Object.defineProperty(event, 'pointerId', { value: 1 });
      Object.defineProperty(event, 'pointerType', { value: 'mouse' });
      fireEvent(handle, event);
    };

    pointer('pointerdown', 100);
    pointer('pointerup', 180);
    expect(sheet.className).toContain('h-[32dvh]');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('keeps a drag active when another pointer is cancelled', () => {
    const onClose = vi.fn();
    render(
      <MobileWorkspaceSheet open title="Inspector" onClose={onClose}>
        <div>Panel content</div>
      </MobileWorkspaceSheet>
    );
    const handle = screen.getByRole('button', { name: 'Resize Inspector panel' });
    const pointer = (type: string, pointerId: number, clientY: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientY });
      Object.defineProperty(event, 'pointerId', { value: pointerId });
      fireEvent(handle, event);
    };

    pointer('pointerdown', 1, 100);
    pointer('pointercancel', 2, 100);
    pointer('pointerup', 1, 180);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('does not commit a cancelled or lost-capture drag', () => {
    const onClose = vi.fn();
    render(
      <MobileWorkspaceSheet open title="Inspector" onClose={onClose}>
        <div>Panel content</div>
      </MobileWorkspaceSheet>
    );
    const sheet = screen.getByRole('region', { name: 'Inspector' });
    const handle = screen.getByRole('button', { name: 'Resize Inspector panel' });
    const pointer = (type: string, clientY: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientY });
      Object.defineProperty(event, 'pointerId', { value: 1 });
      fireEvent(handle, event);
    };

    pointer('pointerdown', 100);
    pointer('pointercancel', 100);
    pointer('pointerup', 180);
    expect(sheet.className).toContain('h-[32dvh]');
    expect(onClose).not.toHaveBeenCalled();

    pointer('pointerdown', 100);
    const lostCapture = new Event('lostpointercapture', { bubbles: true });
    Object.defineProperty(lostCapture, 'pointerId', { value: 1 });
    fireEvent(handle, lostCapture);
    pointer('pointerup', 180);
    expect(sheet.className).toContain('h-[32dvh]');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('continues resizing when pointer capture finds no active pointer', () => {
    const original = Element.prototype.setPointerCapture;
    Object.defineProperty(Element.prototype, 'setPointerCapture', {
      configurable: true,
      value: vi.fn(() => {
        throw new DOMException('No active pointer', 'NotFoundError');
      }),
    });
    try {
      render(
        <MobileWorkspaceSheet open title="Inspector" onClose={vi.fn()}>
          <div>Panel content</div>
        </MobileWorkspaceSheet>
      );
      const handle = screen.getByRole('button', { name: 'Resize Inspector panel' });
      const pointerDown = new MouseEvent('pointerdown', { bubbles: true, clientX: 0, clientY: 100 });
      Object.defineProperty(pointerDown, 'pointerId', { value: 1 });
      expect(() => fireEvent(handle, pointerDown)).not.toThrow();
      expect(Element.prototype.setPointerCapture).toHaveBeenCalledWith(1);
      expect(() => fireEvent.pointerCancel(handle, { pointerId: 1 })).not.toThrow();
    } finally {
      Object.defineProperty(Element.prototype, 'setPointerCapture', {
        configurable: true,
        value: original,
      });
    }
  });

  it('supports a controlled Inspector snap and a Layers footer', () => {
    const onSnapChange = vi.fn();
    render(
      <MobileWorkspaceSheet
        open
        title="Layers"
        onClose={vi.fn()}
        snap="expanded"
        onSnapChange={onSnapChange}
        footer={<button type="button">Add layer</button>}
      >
        <div>Layer list</div>
      </MobileWorkspaceSheet>
    );

    const sheet = screen.getByRole('region', { name: 'Layers' });
    expect(sheet.className).toContain('h-[65dvh]');
    expect(screen.getByRole('button', { name: 'Add layer' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Half', exact: true }));
    expect(onSnapChange).toHaveBeenCalledWith('half');
    expect(sheet.className).toContain('h-[65dvh]');
  });
});
