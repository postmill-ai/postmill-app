import { describe, it, expect } from 'vitest';
import { renderMentionPlaceholders } from './mention.placeholder';

describe('renderMentionPlaceholders', () => {
  const span = (label: string) =>
    `<span class="font-bold font-[arial]" style="color: #2b5cd3">${label}</span>`;

  it('renders every placeholder as a mention label', () => {
    expect(
      renderMentionPlaceholders('Hi [[[@One]]] and [[[@Two]]] bye')
    ).toBe(`Hi ${span('@One')} and ${span('@Two')} bye`);
  });

  it('renders a placeholder in the cropped tail', () => {
    expect(renderMentionPlaceholders('Hi [[[@One]]]')).toBe(`Hi ${span('@One')}`);
  });

  it('leaves the placeholder brackets out of the output', () => {
    const rendered = renderMentionPlaceholders('[[[@One]]] [[[@Two]]]');
    expect(rendered).not.toContain('[[[');
    expect(rendered).not.toContain(']]]');
  });
});
