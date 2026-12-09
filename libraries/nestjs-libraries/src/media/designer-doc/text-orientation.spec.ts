import { describe, expect, it } from 'vitest';
import {
  projectTextOrientation,
  textForOrientation,
  verticalText,
} from './text-orientation';
import {
  DesignerDocStrictSchema,
  type DesignerElement,
} from './designer-doc.schema';
import { DESIGNER_DOC_VERSION } from './designer-doc.limits';

const textElement = (patch: Partial<DesignerElement> = {}): DesignerElement => ({
  id: 'text-1',
  type: 'text',
  x: 0,
  y: 0,
  width: 40,
  height: 200,
  rotation: 0,
  opacity: 1,
  locked: false,
  hidden: false,
  text: 'A🙂B',
  ...patch,
});

describe('text orientation', () => {
  it('keeps horizontal text unchanged', () => {
    const element = textElement();
    expect(projectTextOrientation(element)).toBe(element);
    expect(textForOrientation('A🙂B', 'horizontal')).toBe('A🙂B');
  });

  it('projects graphemes and paragraphs without changing editable source', () => {
    const element = textElement({ text: 'A🙂B\nC', textOrientation: 'vertical' });
    const projected = projectTextOrientation(element);
    expect(verticalText('A🙂B')).toBe('A\n🙂\nB');
    expect(projected.text).toBe('A\n🙂\nB\n\nC');
    expect(element.text).toBe('A🙂B\nC');
  });

  it('retains rich-run styling while separating adjacent runs into vertical lines', () => {
    const projected = projectTextOrientation(textElement({
      text: 'AB',
      textOrientation: 'vertical',
      richText: [
        { text: 'A', fill: '#112233' },
        { text: 'B', fontWeight: 700 },
      ],
    }));
    expect(projected.richText).toEqual([
      { text: 'A\n', fill: '#112233' },
      { text: 'B', fontWeight: 700 },
    ]);
  });

  it('lets curved and on-path layouts retain their own geometry', () => {
    const curved = textElement({ textOrientation: 'vertical', curve: 20 });
    expect(projectTextOrientation(curved)).toBe(curved);
  });

  it('round-trips optional orientation on static text and video clips at doc v18', () => {
    const staticDoc = DesignerDocStrictSchema.parse({
      version: DESIGNER_DOC_VERSION,
      mode: 'image',
      outputs: [{
        id: 'out', formatId: 'square', name: 'Square', width: 100, height: 200,
        background: '#FFFFFF',
        children: [textElement({ textOrientation: 'vertical' })],
      }],
    });
    expect(staticDoc.outputs[0].children[0].textOrientation).toBe('vertical');

    const videoDoc = DesignerDocStrictSchema.parse({
      version: DESIGNER_DOC_VERSION,
      mode: 'video',
      outputs: [{
        id: 'out', formatId: 'square', name: 'Square', width: 100, height: 200,
        fps: 30, durationMs: 1000,
        tracks: [{
          id: 'track', type: 'text',
          clips: [{ id: 'clip', startMs: 0, endMs: 1000, text: 'AB', textOrientation: 'vertical' }],
        }],
      }],
    });
    expect(videoDoc.outputs[0].tracks[0].clips[0].textOrientation).toBe('vertical');
  });
});
