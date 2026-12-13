import { describe, it, expect } from 'vitest';
import {
  renderMentionPlaceholders,
  replaceMentionsWithPlaceholders,
} from './mention.placeholder';

const mention = (id: string, label: string) =>
  `<span data-mention-id="${id}">${label}</span>`;

describe('replaceMentionsWithPlaceholders', () => {
  it('replaces every mention span, not only the first one', () => {
    expect(
      replaceMentionsWithPlaceholders(
        `<p>Hi ${mention('1', '@One')} and ${mention('2', '@Two')} bye</p>`
      )
    ).toBe('<p>Hi [[[@One]]] and [[[@Two]]] bye</p>');
  });

  it('leaves text without mentions untouched', () => {
    expect(replaceMentionsWithPlaceholders('<p>no mentions here</p>')).toBe(
      '<p>no mentions here</p>'
    );
  });
});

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
