import { describe, expect, it } from 'vitest';
import { toPreviewText } from './preview.text';

describe('toPreviewText', () => {
  it('converts every normal-editor style and renders a mention as a placeholder', () => {
    expect(
      toPreviewText(
        '<p><span data-text-style="script">Hello </span><span data-mention-id="u-1">@user</span> and welcome</p>',
        'normal'
      )
    ).toBe('ℋℯ𝓁𝓁ℴ [[[@user]]] and welcome');
  });

  it('keeps the text before a separately styled mention', () => {
    expect(
      toPreviewText(
        '<p><em>Hello</em> <span data-mention-id="u-1">@user</span> and welcome</p>',
        'normal'
      )
    ).toBe('𝘏𝘦𝘭𝘭𝘰 [[[@user]]] and welcome');
  });

  it('degrades Script and Small caps on Markdown and HTML channels like publishing', () => {
    const content =
      '<p><span data-text-style="script">Script</span> <span data-text-style="small-caps">Small</span> <strong>Bold</strong></p>';
    expect(toPreviewText(content, 'markdown')).toBe('Script Small 𝗕𝗼𝗹𝗱');
    expect(toPreviewText(content, 'html')).toBe('Script Small 𝗕𝗼𝗹𝗱');
    expect(toPreviewText(content, 'normal')).toBe('𝒮𝒸𝓇𝒾𝓅𝓉 Sᴍᴀʟʟ 𝗕𝗼𝗹𝗱');
  });
});
