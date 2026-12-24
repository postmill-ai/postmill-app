import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('./elements', () => ({
  probeImageNaturalSize: vi.fn(),
}));

import { createDesignerStore, type DesignerOutput } from './designer.store';
import { probeImageNaturalSize } from './elements';
import { addImageElementFromMedia } from './insert-image';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const imagesOf = (store: ReturnType<typeof createDesignerStore>) =>
  (store.getState().doc.outputs[0] as DesignerOutput).children.filter(
    (c) => c.type === 'image'
  );

afterEach(() => {
  vi.clearAllMocks();
});

describe('addImageElementFromMedia', () => {
  it('places aspect-correct immediately when the picker knows the dimensions', async () => {
    const store = createDesignerStore(1080, 1080);
    addImageElementFromMedia(store, {
      url: '/uploads/photo.png',
      fileId: 'f1',
      width: 3000,
      height: 2000,
    });

    const [el] = imagesOf(store);
    expect(el).toBeTruthy();
    expect(el.src).toBe('/uploads/photo.png');
    // fitWithin(3000, 2000, 864, 864) → 864×576, centred.
    expect(el.width).toBe(864);
    expect(el.height).toBe(576);
    expect(el.x).toBe((1080 - 864) / 2);
    expect(el.naturalWidth).toBe(3000);
    expect(el.naturalHeight).toBe(2000);
    expect(el.fitMode).toBe('cover');
    expect(el.focalPoint).toEqual({ x: 0.5, y: 0.5 });
    // Known dims never trigger a probe.
    expect(probeImageNaturalSize).not.toHaveBeenCalled();
  });

  it('centers an aspect-correct drop on the document point', () => {
    const store = createDesignerStore(1080, 1080);
    addImageElementFromMedia(store, {
      url: '/uploads/photo.png', width: 3000, height: 2000, at: { x: 300, y: 400 },
    });

    const [el] = imagesOf(store);
    expect(el).toMatchObject({ x: -132, y: 112, width: 864, height: 576 });
  });

  it('places immediately with unknown dims, then corrects the box when the probe resolves', async () => {
    vi.mocked(probeImageNaturalSize).mockResolvedValue({ width: 2000, height: 1000 });
    const store = createDesignerStore(1080, 1080);

    addImageElementFromMedia(store, { url: '/uploads/raw.jpg', fileId: 'f2' });

    // The element is on the canvas synchronously — no waiting on a download.
    const [placed] = imagesOf(store);
    expect(placed).toBeTruthy();
    expect(placed.width).toBe(864);
    expect(placed.height).toBe(864);
    expect(placed.naturalWidth).toBeUndefined();

    await flush();

    const [corrected] = imagesOf(store);
    // Re-fit to the real 2:1 aspect around the same center.
    expect(corrected.width).toBe(864);
    expect(corrected.height).toBe(432);
    expect(corrected.y).toBe(108 + (864 - 432) / 2);
    expect(corrected.naturalWidth).toBe(2000);
    expect(corrected.naturalHeight).toBe(1000);
  });

  it('keeps the drop center when late metadata corrects the aspect ratio', async () => {
    vi.mocked(probeImageNaturalSize).mockResolvedValue({ width: 2000, height: 1000 });
    const store = createDesignerStore(1080, 1080);

    addImageElementFromMedia(store, { url: '/uploads/raw.jpg', at: { x: 300, y: 400 } });
    await flush();

    const [el] = imagesOf(store);
    expect(el).toMatchObject({ x: -132, y: 184, width: 864, height: 432 });
  });

  it('keeps a user-resized box and only records the natural size', async () => {
    vi.mocked(probeImageNaturalSize).mockResolvedValue({ width: 2000, height: 1000 });
    const store = createDesignerStore(1080, 1080);

    addImageElementFromMedia(store, { url: '/uploads/raw.jpg' });
    const [placed] = imagesOf(store);
    // The user reshapes the element before the probe comes back.
    store.getState().updateElementsSilent([placed.id], { width: 400, height: 300 });

    await flush();

    const [el] = imagesOf(store);
    expect(el.width).toBe(400);
    expect(el.height).toBe(300);
    expect(el.naturalWidth).toBe(2000);
    expect(el.naturalHeight).toBe(1000);
  });

  it('leaves a directly locked image untouched when the probe resolves', async () => {
    let resolveProbe!: (dims: { width: number; height: number }) => void;
    vi.mocked(probeImageNaturalSize).mockReturnValue(
      new Promise((resolve) => {
        resolveProbe = resolve;
      })
    );
    const store = createDesignerStore(1080, 1080);

    addImageElementFromMedia(store, { url: '/uploads/locked.jpg' });
    const [placed] = imagesOf(store);
    expect(store.getState().updateElement(placed.id, { locked: true })).toBe(true);
    store.getState().markSaved();
    const before = imagesOf(store)[0];
    const dirtyBefore = store.getState().isDirty;

    resolveProbe({ width: 2000, height: 1000 });
    await flush();

    expect(imagesOf(store)[0]).toEqual(before);
    expect(store.getState().isDirty).toBe(dirtyBefore);
  });

  it('leaves an image in a locked group untouched when the probe resolves', async () => {
    let resolveProbe!: (dims: { width: number; height: number }) => void;
    vi.mocked(probeImageNaturalSize).mockReturnValue(
      new Promise((resolve) => {
        resolveProbe = resolve;
      })
    );
    const store = createDesignerStore(1080, 1080);

    addImageElementFromMedia(store, { url: '/uploads/group-locked.jpg' });
    const [placed] = imagesOf(store);
    store.getState().addElement({
      id: 'locked-group', type: 'group', x: 0, y: 0, width: 0, height: 0,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    });
    expect(store.getState().updateElement(placed.id, { parentId: 'locked-group' })).toBe(true);
    expect(store.getState().updateElement('locked-group', { locked: true })).toBe(true);
    store.getState().markSaved();
    const before = imagesOf(store)[0];
    const dirtyBefore = store.getState().isDirty;

    resolveProbe({ width: 2000, height: 1000 });
    await flush();

    expect(imagesOf(store)[0]).toEqual(before);
    expect(store.getState().isDirty).toBe(dirtyBefore);
  });

  it('keeps the provisional box when the probe fails', async () => {
    vi.mocked(probeImageNaturalSize).mockResolvedValue(null);
    const store = createDesignerStore(1080, 1080);

    addImageElementFromMedia(store, { url: '/uploads/broken.jpg' });
    await flush();

    const [el] = imagesOf(store);
    expect(el.width).toBe(864);
    expect(el.height).toBe(864);
    expect(el.naturalWidth).toBeUndefined();
  });

  it('uses the picker media name and falls back without exposing internal ids', () => {
    const namedStore = createDesignerStore();
    addImageElementFromMedia(namedStore, {
      url: '/uploads/photo.png', name: 'Background photo.png', fileId: 'private-file-id', width: 100, height: 100,
    });
    expect(imagesOf(namedStore)[0].name).toBe('Background photo');

    const fallbackStore = createDesignerStore();
    addImageElementFromMedia(fallbackStore, {
      url: '/uploads/photo.png', name: 'file_abcdef1234567890.png', fileId: 'private-file-id', width: 100, height: 100,
    });
    expect(imagesOf(fallbackStore)[0].name).toBe('Image 1');
    expect(imagesOf(fallbackStore)[0].name).not.toContain('private-file-id');
  });

  it('corrects unknown dimensions on the active later page', async () => {
    vi.mocked(probeImageNaturalSize).mockResolvedValue({ width: 2000, height: 1000 });
    const store = createDesignerStore(1080, 1080);
    store.getState().addPage();

    addImageElementFromMedia(store, { url: '/uploads/page-2.jpg' });
    await flush();

    const output = store.getState().doc.outputs[0];
    expect((output as DesignerOutput).children).toHaveLength(0);
    expect((output as DesignerOutput).pages![0].children[0]).toMatchObject({
      src: '/uploads/page-2.jpg', width: 864, height: 432,
      naturalWidth: 2000, naturalHeight: 1000,
    });
  });

  it('does not resurrect an element that was removed before the probe resolved', async () => {
    vi.mocked(probeImageNaturalSize).mockResolvedValue({ width: 2000, height: 1000 });
    const store = createDesignerStore(1080, 1080);

    addImageElementFromMedia(store, { url: '/uploads/gone.jpg' });
    const [placed] = imagesOf(store);
    store.getState().removeElement(placed.id);

    await flush();

    expect(imagesOf(store)).toHaveLength(0);
  });

  it('corrects the insertion output after switching to an unrelated format', async () => {
    let resolveProbe!: (dims: { width: number; height: number }) => void;
    vi.mocked(probeImageNaturalSize).mockReturnValue(
      new Promise((resolve) => {
        resolveProbe = resolve;
      })
    );
    const store = createDesignerStore(1080, 1080);
    store.getState().addOutput(
      { formatId: 'ig-story', name: 'Independent', width: 1080, height: 1920 },
      { linkContent: false }
    );
    store.getState().setCurrentOutput(0);

    addImageElementFromMedia(store, { url: '/uploads/raw.jpg' });
    expect(imagesOf(store)[0].width).toBe(864);

    // Switch formats while the probe is in flight.
    store.getState().setCurrentOutput(1);
    resolveProbe({ width: 2000, height: 1000 });
    await flush();

    const source = store.getState().doc.outputs[0] as DesignerOutput;
    const switched = store.getState().doc.outputs[1] as DesignerOutput;
    expect(source.children[0]).toMatchObject({
      width: 864,
      height: 432,
      naturalWidth: 2000,
      naturalHeight: 1000,
    });
    // The format the user switched to is untouched.
    expect(switched.children).toHaveLength(0);
  });

  it('corrects linked copies seeded at insert time after switching formats', async () => {
    let resolveProbe!: (dims: { width: number; height: number }) => void;
    vi.mocked(probeImageNaturalSize).mockReturnValue(
      new Promise((resolve) => {
        resolveProbe = resolve;
      })
    );
    const store = createDesignerStore(1080, 1080);
    store.getState().addOutput(
      { formatId: 'x-post', name: 'Wide', width: 1200, height: 675 }
    );
    store.getState().setCurrentOutput(0);

    addImageElementFromMedia(store, { url: '/uploads/raw.jpg' });
    // The insert seeded a linked copy on the wide format, then the user moved
    // to it before the probe resolved.
    store.getState().setCurrentOutput(1);
    resolveProbe({ width: 2000, height: 1000 });
    await flush();

    const source = store.getState().doc.outputs[0] as DesignerOutput;
    const copy = store.getState().doc.outputs[1] as DesignerOutput;
    expect(source.children[0]).toMatchObject({
      width: 864,
      height: 432,
      naturalWidth: 2000,
      naturalHeight: 1000,
    });
    expect(copy.children[0]).toMatchObject({
      width: 960,
      height: 480,
      naturalWidth: 2000,
      naturalHeight: 1000,
    });
  });

  it('keeps a user-resized linked copy but still records natural dimensions', async () => {
    let resolveProbe!: (dims: { width: number; height: number }) => void;
    vi.mocked(probeImageNaturalSize).mockReturnValue(
      new Promise((resolve) => {
        resolveProbe = resolve;
      })
    );
    const store = createDesignerStore(1080, 1080);
    store.getState().addOutput(
      { formatId: 'x-post', name: 'Wide', width: 1200, height: 675 }
    );
    store.getState().setCurrentOutput(0);

    addImageElementFromMedia(store, { url: '/uploads/raw.jpg' });
    store.getState().setCurrentOutput(1);
    const copy = (store.getState().doc.outputs[1] as DesignerOutput).children[0];
    store.getState().updateElementsSilent([copy.id], { width: 400, height: 300 });

    store.getState().setCurrentOutput(0);
    resolveProbe({ width: 2000, height: 1000 });
    await flush();

    const corrected = (store.getState().doc.outputs[1] as DesignerOutput).children[0];
    expect(corrected).toMatchObject({
      width: 400,
      height: 300,
      naturalWidth: 2000,
      naturalHeight: 1000,
    });
  });
});
