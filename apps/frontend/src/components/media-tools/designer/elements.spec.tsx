import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import Konva from 'konva';
import { Stage, Layer, Transformer } from 'react-konva';
import { CanvasElements } from './elements';
import type { DesignerElement } from './designer.store';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Konva's Transformer.destroy() detaches its nodes before firing the final
 * `transformend`, so an interrupted resize never reaches the layer's own
 * handler. The canvas still ends the store gesture; image filters have to
 * notice that, or `isTransforming` stays true and every later filter change
 * skips its re-cache.
 */

const filteredImage = (patch: Partial<DesignerElement> = {}): DesignerElement =>
  ({
    id: 'img-1',
    type: 'image',
    src: 'https://cdn.example.com/filtered.png',
    x: 20,
    y: 30,
    width: 200,
    height: 100,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
    filters: ['brightness:1.1'],
    ...patch,
  }) as DesignerElement;

let root: Root | null = null;
let stage: Konva.Stage | null = null;
let controls: {
  beginGesture: () => void;
  endGesture: () => void;
  setElements: (elements: DesignerElement[]) => void;
} | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  stage = null;
  controls = null;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

const renderElements = async (initial: DesignerElement[], gestureDepth = 1) => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);

  const Harness = () => {
    const [elements, setElements] = React.useState(initial);
    const [depth, setDepth] = React.useState(gestureDepth);
    const [showTransformer, setShowTransformer] = React.useState(true);
    const [node, setNode] = React.useState<Konva.Node | null>(null);
    const stageRef = React.useRef<Konva.Stage>(null);

    React.useEffect(() => {
      setNode(stageRef.current?.findOne('#img-1') || null);
    }, []);

    React.useEffect(() => {
      controls = {
        beginGesture: () => setDepth(1),
        // What #1423's canvas cleanup does when the Transformer unmounts
        // mid-resize: end the store gesture.
        endGesture: () => {
          setShowTransformer(false);
          setDepth(0);
        },
        setElements,
      };
    }, []);

    return (
      <Stage width={400} height={400} ref={stageRef}>
        <Layer>
          <CanvasElements
            elements={elements}
            onSelect={() => {}}
            gestureDepth={depth}
          />
          {showTransformer && node && <Transformer nodes={[node]} />}
        </Layer>
      </Stage>
    );
  };

  await act(async () => {
    root!.render(<Harness />);
  });
  stage = Konva.stages[Konva.stages.length - 1] as Konva.Stage;
};

/** Let the ImageNode's 150ms filter debounce and the cache pass run. */
const flushFilterDebounce = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 220));
  });
};

const cacheCallsOn = (spy: ReturnType<typeof vi.spyOn>, node: Konva.Node) =>
  spy.mock.contexts.filter((context: unknown) => context === node).length;

describe('image filter transform guard', () => {
  it('clears when the Transformer unmounts mid-resize and re-caches on the next change', async () => {
    await renderElements([filteredImage()]);
    const group = stage!.findOne<Konva.Group>('#img-1')!;
    const node = group.findOne<Konva.Image>('Image')!;
    expect(node).toBeTruthy();
    await flushFilterDebounce();

    const cacheSpy = vi.spyOn(Konva.Image.prototype, 'cache');
    const callsBefore = cacheCallsOn(cacheSpy, node);

    // The node's own transformstart fires (Konva does emit it per node), but
    // the matching per-node transformend is what the unmount loses.
    await act(async () => {
      group.fire('transformstart');
      controls!.setElements([filteredImage({ width: 240 })]);
    });
    await flushFilterDebounce();
    expect(cacheCallsOn(cacheSpy, node)).toBe(callsBefore);

    // Escape / tool switch / undo removes the Transformer mid-drag. The canvas
    // ends the gesture even though no per-node transformend arrives.
    await act(async () => {
      controls!.endGesture();
    });
    await flushFilterDebounce();
    const callsAfterGestureEnd = cacheCallsOn(cacheSpy, node);
    expect(callsAfterGestureEnd).toBeGreaterThan(callsBefore);

    // With the guard cleared, the next filter change must re-cache again.
    await act(async () => {
      controls!.setElements([filteredImage({ width: 240, filters: ['brightness:1.3'] })]);
    });
    await flushFilterDebounce();
    expect(cacheCallsOn(cacheSpy, node)).toBeGreaterThan(callsAfterGestureEnd);
  });

  it('clears even when the start and interrupted end land in one render batch', async () => {
    await renderElements([filteredImage()], 0);
    const group = stage!.findOne<Konva.Group>('#img-1')!;
    const node = group.findOne<Konva.Image>('Image')!;
    await flushFilterDebounce();

    const cacheSpy = vi.spyOn(Konva.Image.prototype, 'cache');
    const callsBefore = cacheCallsOn(cacheSpy, node);

    // A fast Escape can make React coalesce beginGesture, transformstart and
    // endGesture into a single render, so the gestureDepth prop never appears
    // to change. The node must still stop treating itself as transforming.
    await act(async () => {
      controls!.beginGesture();
      group.fire('transformstart');
      controls!.endGesture();
    });
    await flushFilterDebounce();

    await act(async () => {
      controls!.setElements([filteredImage({ filters: ['brightness:1.3'] })]);
    });
    await flushFilterDebounce();
    expect(cacheCallsOn(cacheSpy, node)).toBeGreaterThan(callsBefore);
  });
});
