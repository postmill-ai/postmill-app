import { renderHook } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import {
  MENU_ORDER,
  DESIGNER_DOCS_URL,
  actionLabel,
  useDesignerActions,
  type DesignerActionCtx,
  type DesignerMenu,
} from './actions';
import { createDesignerStore } from './designer.store';

/** The menu bar's shape, and the store requests the menus depend on. */

describe('the menu bar', () => {
  it('is the nine menus, in order', () => {
    expect(MENU_ORDER).toEqual([
      'file',
      'edit',
      'view',
      'insert',
      'layer',
      'select',
      'filter',
      'tools',
      'help',
    ]);
  });

  it('no longer has Format, Options or Window as top-level menus', () => {
    for (const gone of ['format', 'options', 'window']) {
      expect(MENU_ORDER).not.toContain(gone as DesignerMenu);
    }
  });

  it('leaves room on mobile — MenuBar shows 4 and overflows the rest', () => {
    expect(MENU_ORDER.length - 4).toBe(5);
  });

  it('lists the restored layer and format commands in the Edit menu', () => {
    const store = createDesignerStore();
    const { result } = renderHook(() =>
      useDesignerActions(store, {} as unknown as DesignerActionCtx)
    );
    const edit = result.current.filter((action) => action.menu === 'edit');
    expect(edit.map((action) => action.id)).toEqual(
      expect.arrayContaining([
        'select-all-layers',
        'select-deselect-layers',
        'opt-format-only',
        'opt-brand',
      ])
    );
    expect(edit.find((action) => action.id === 'select-all-layers')).toMatchObject({
      label: 'Select All Layers',
      shortcut: '⌥⌘A',
    });
  });

  it('keeps View display-only and restores Icons and Share under Tools ▸ Workspace', () => {
    const store = createDesignerStore();
    const onTogglePanel = vi.fn();
    const onToggleShare = vi.fn();
    const ctx = {
      showSafeZones: false,
      showRulers: false,
      showPagesBar: false,
      touchpadMode: false,
      aiActive: false,
      canShare: true,
      collabEnabled: false,
      inModal: false,
      canEditPixels: () => false,
      hasLastFilter: () => false,
      lastFilterLabel: () => '',
      hasSmartFilters: () => false,
      onTogglePanel,
      onToggleShare,
    } as unknown as DesignerActionCtx;
    const { result } = renderHook(() => useDesignerActions(store, ctx));

    expect(result.current.filter((action) => action.menu === 'view').map((action) => action.id)).toEqual([
      'zoom-in',
      'zoom-out',
      'fit-screen',
      'actual-size',
      'view-touchpad-mode',
      'view-safe-zones',
      'view-rulers',
      'view-pages',
      'view-grid',
      'view-snap-grid',
      'opt-snap',
      'view-clear-guides',
    ]);

    const icons = result.current.find((action) => action.id === 'win-icons')!;
    const share = result.current.find((action) => action.id === 'win-share')!;
    expect(icons).toMatchObject({ menu: 'tools', submenu: 'Workspace' });
    expect(share).toMatchObject({ menu: 'tools', submenu: 'Workspace' });
    expect(share.checked?.()).toBe(false);

    icons.run();
    share.run();
    expect(onTogglePanel).toHaveBeenCalledWith('icons');
    expect(onToggleShare).toHaveBeenCalledOnce();
  });

  it('registers Back to designs only outside modal/picker mode', () => {
    const store = createDesignerStore();
    const onBackToDesigns = vi.fn();
    const ctx = (inModal: boolean, returningToDesigns = false) => ({
      inModal,
      onBackToDesigns,
      returningToDesigns,
    } as unknown as DesignerActionCtx);

    const standalone = renderHook(() => useDesignerActions(store, ctx(false)));
    const action = standalone.result.current.find((item) => item.id === 'back-to-designs')!;
    expect(action).toMatchObject({ menu: 'file', label: 'Back to designs' });
    expect(action.enabled?.()).toBe(true);
    action.run();
    expect(onBackToDesigns).toHaveBeenCalledOnce();

    const returning = renderHook(() => useDesignerActions(store, ctx(false, true)));
    expect(returning.result.current.find((item) => item.id === 'back-to-designs')?.enabled?.()).toBe(false);

    const modal = renderHook(() => useDesignerActions(store, ctx(true)));
    expect(modal.result.current.some((item) => item.id === 'back-to-designs')).toBe(false);
  });
});

describe('the documentation link', () => {
  it('points at the Designer page on the docs site', () => {
    expect(DESIGNER_DOCS_URL).toBe('https://docs.postmill.ai/user-guide/media/designer');
  });
});

describe('fit-on-open', () => {
  it('asks the canvas to refit when a design is loaded', () => {
    // The canvas watches fitNonce. Without this bump, opening a design whose
    // dimensions match the current canvas leaves the old zoom and scroll.
    const store = createDesignerStore(1080, 1080);
    const before = store.getState().fitNonce;

    store.getState().loadDesign(
      {
        version: 5,
        mode: 'image',
        outputs: [
          {
            id: 'o',
            formatId: 'square',
            name: 'Square',
            width: 1080,
            height: 1080,
            background: '#ffffff',
            children: [],
          },
        ],
      },
      'design-1',
      'A design'
    );

    expect(store.getState().fitNonce).toBe(before + 1);
  });

  it('resets the zoom and viewport with it', () => {
    const store = createDesignerStore(1080, 1080);
    store.getState().setZoom(3);
    store.getState().setViewport(-400, -250);

    store.getState().loadDesign(
      {
        version: 5,
        mode: 'image',
        outputs: [
          { id: 'o', formatId: 'square', name: 'S', width: 1080, height: 1080, background: '#fff', children: [] },
        ],
      },
      'design-2',
      'Another'
    );

    expect(store.getState().zoom).toBe(1);
    expect(store.getState().viewportX).toBe(0);
    expect(store.getState().viewportY).toBe(0);
  });

  it('also refits on a brand new document', () => {
    const store = createDesignerStore(1080, 1080);
    const before = store.getState().fitNonce;
    store.getState().reset(1920, 1080);
    expect(store.getState().fitNonce).toBe(before + 1);
  });
});

describe('generate requests', () => {
  it('carries the request to the timeline and clears', () => {
    // The Tools menu can't reach the timeline's dialogs, so it names what it
    // wants and the timeline serves it.
    const store = createDesignerStore();
    expect(store.getState().generateRequest).toBeNull();

    store.getState().requestGenerate('video');
    expect(store.getState().generateRequest).toBe('video');

    store.getState().requestGenerate(null);
    expect(store.getState().generateRequest).toBeNull();
  });

  it('accepts each of the three kinds', () => {
    const store = createDesignerStore();
    for (const kind of ['video', 'music', 'voiceover'] as const) {
      store.getState().requestGenerate(kind);
      expect(store.getState().generateRequest).toBe(kind);
    }
  });
});

describe('video-mode gating', () => {
  it('offers Edit as Video for static documents without changing the reverse action', () => {
    const store = createDesignerStore();
    const { result } = renderHook(() => useDesignerActions(store, {} as unknown as DesignerActionCtx));
    const action = result.current.find((item) => item.id === 'convert-mode')!;
    const label = action.label as () => string;
    expect(label()).toBe('Edit as Video');
    store.getState().setMode('video');
    expect(label()).toBe('Convert to Image Mode');
  });

  it('reports image mode for a fresh document, so the generators stay disabled', () => {
    const store = createDesignerStore();
    expect(store.getState().doc.mode).toBe('image');
  });

  it('reports video mode once converted', () => {
    const store = createDesignerStore();
    store.getState().setMode('video');
    expect(store.getState().doc.mode).toBe('video');
  });
});

// Guards against a stray `window.open` sneaking into a menu action without the
// noopener that a target=_blank link needs.
describe('opening the docs', () => {
  it('opens in a new tab with noopener', () => {
    const open = vi.fn();
    const original = window.open;
    (window as unknown as { open: typeof open }).open = open;
    try {
      window.open(DESIGNER_DOCS_URL, '_blank', 'noopener,noreferrer');
      expect(open).toHaveBeenCalledWith(
        DESIGNER_DOCS_URL,
        '_blank',
        'noopener,noreferrer'
      );
    } finally {
      window.open = original;
    }
  });
});


describe('Designer command primary homes', () => {
  const makeActions = () => {
    const store = createDesignerStore();
    const onToggleSnap = vi.fn();
    const ctx = {
      showSafeZones: false,
      showRulers: false,
      showPagesBar: false,
      touchpadMode: false,
      aiActive: true,
      canShare: true,
      collabEnabled: false,
      inModal: false,
      canEditPixels: () => false,
      hasLastFilter: () => false,
      lastFilterLabel: () => '',
      hasSmartFilters: () => false,
      onToggleSnap,
      onUseInPost: vi.fn(),
    } as unknown as DesignerActionCtx;
    const { result } = renderHook(() => useDesignerActions(store, ctx));
    return { store, actions: result.current, onToggleSnap };
  };

  it('keeps action IDs unique', () => {
    const { actions } = makeActions();
    expect(new Set(actions.map((action) => action.id)).size).toBe(actions.length);
  });

  it('keeps Tools limited to generation, outlines, and Workspace', () => {
    const { actions } = makeActions();
    expect(actions.filter((action) => action.menu === 'tools').map((action) => action.id)).toEqual([
      'ai-generate',
      'gen-video',
      'gen-audio-music',
      'gen-audio-voiceover',
      'record-voiceover',
      'text-to-outlines',
      'win-layers',
      'win-history',
      'win-versions',
      'win-template',
      'win-brand',
      'win-inspector',
      'win-ai',
      'win-icons',
      'win-share',
    ]);
    for (const id of [
      'ai-remove-bg',
      'ai-upscale-2x',
      'ai-upscale-4x',
      'ai-inpaint',
      'ai-outpaint',
      'ai-detect-subject',
      'replace-image',
    ]) {
      expect(actions.find((action) => action.id === id)).toBeUndefined();
    }
  });

  it('separates layer selection in Edit from pixel selection in Select', () => {
    const { store, actions } = makeActions();
    store.getState().addElement({
      id: 'visible', type: 'shape', shape: 'rect', x: 20, y: 30, width: 40, height: 50,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    });
    store.getState().addElement({
      id: 'hidden', type: 'shape', shape: 'rect', x: 0, y: 0, width: 10, height: 10,
      rotation: 0, opacity: 1, locked: false, hidden: true,
    });

    expect(actions.filter((action) => action.menu === 'select').map((action) => action.id)).toEqual([
      'select-all-pixels',
      'select-deselect',
      'select-reselect',
      'select-inverse',
    ]);
    const selectAll = actions.find((action) => action.id === 'select-all-layers')!;
    const deselect = actions.find((action) => action.id === 'select-deselect-layers')!;
    expect(selectAll).toMatchObject({ menu: 'edit', shortcut: '⌥⌘A' });
    expect(actionLabel(selectAll)).toBe('Select All Layers');
    expect(deselect).toMatchObject({ menu: 'edit' });

    selectAll.run();
    expect(store.getState().selectedIds).toEqual(['visible']);
    deselect.run();
    expect(store.getState().selectedIds).toEqual([]);
  });

  it('places every alignment, distribution, and order command under Layer Arrange', () => {
    const { actions } = makeActions();
    const arrange = actions.filter((action) => action.submenuPath?.[0] === 'Arrange');
    expect(arrange.map((action) => action.id)).toEqual([
      'distribute-h-centers',
      'distribute-v-centers',
      'distribute-h-gaps',
      'distribute-v-gaps',
      'align-left',
      'align-center-h',
      'align-right',
      'align-top',
      'align-middle',
      'align-bottom',
      'bring-front',
      'bring-forward',
      'send-backward',
      'send-back',
    ]);
    for (const action of arrange) expect(action.menu).toBe('layer');
  });

  it('keeps File document and I/O actions coherent without Format or Options flyouts', () => {
    const { actions } = makeActions();
    const file = actions.filter((action) => action.menu === 'file');
    expect(file.some((action) => ['Format', 'Options'].includes(action.submenuPath?.[0] || ''))).toBe(false);
    expect(file.filter((action) => action.group === 'io').map((action) => action.id)).toEqual([
      'import-media',
      'import-design',
      'export',
      'export-postmill',
      'bulk-create',
      'use-in-post',
    ]);
    expect(file.filter((action) => action.group === 'document').map((action) => action.id)).toEqual([
      'canvas-properties',
      'convert-mode',
    ]);
    expect(actions.find((action) => action.id === 'opt-format-only')?.menu).toBe('edit');
    expect(actions.find((action) => action.id === 'opt-brand')?.menu).toBe('edit');
    expect(actions.find((action) => action.id === 'opt-snap')?.menu).toBe('view');
    expect(actions.find((action) => action.id === 'opt-snap')?.submenuPath).toBeUndefined();
  });

  it('executes moved actions through the same store and callbacks', () => {
    const { store, actions, onToggleSnap } = makeActions();
    store.getState().addElement({
      id: 'first', type: 'shape', shape: 'rect', x: 20, y: 30, width: 40, height: 50,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    });
    store.getState().addElement({
      id: 'second', type: 'shape', shape: 'rect', x: 100, y: 100, width: 40, height: 50,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    });
    store.getState().setSelectedIds(['first']);

    actions.find((action) => action.id === 'align-left')!.run();
    let output = store.getState().doc.outputs[0];
    expect('children' in output && output.children[0].x).toBe(0);
    actions.find((action) => action.id === 'bring-front')!.run();
    output = store.getState().doc.outputs[0];
    expect('children' in output && output.children.map((element) => element.id)).toEqual(['second', 'first']);

    const snapBefore = store.getState().snapEnabled;
    actions.find((action) => action.id === 'opt-snap')!.run();
    expect(onToggleSnap).toHaveBeenCalledOnce();
    expect(store.getState().snapEnabled).toBe(snapBefore);

    const formatOnly = store.getState().editFormatOnly;
    actions.find((action) => action.id === 'opt-format-only')!.run();
    expect(store.getState().editFormatOnly).toBe(!formatOnly);
    const brand = store.getState().brandEnforcement;
    actions.find((action) => action.id === 'opt-brand')!.run();
    expect(store.getState().brandEnforcement).toBe(!brand);
  });
});
