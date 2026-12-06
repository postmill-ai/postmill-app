import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { SocialTextContent } from './social-text-content';

afterEach(cleanup);

describe('SocialTextContent', () => {
  it('colours social tokens in previews without mutating the source', () => {
    const content = '<p>#Launch @team https://example.com/a#part</p>';
    const { container } = render(<SocialTextContent content={content} />);

    expect(container.querySelector('.preview-social-hashtag')?.textContent).toBe('#Launch');
    expect(container.querySelector('.preview-social-mention')?.textContent).toBe('@team');
    expect(container.querySelector('.preview-social-url')?.textContent).toBe('https://example.com/a#part');
    expect(container.textContent).toBe('#Launch @team https://example.com/a#part');
    expect(content).toBe('<p>#Launch @team https://example.com/a#part</p>');
  });

  it('colours letter-containing tags but not numeric-only tokens', () => {
    const { container } = render(
      <SocialTextContent content={'<p>#42 #1 #cafe #100DaysOfCode #5G #fff</p>'} />
    );
    expect(
      [...container.querySelectorAll('.preview-social-hashtag')].map(
        (node) => node.textContent
      )
    ).toEqual(['#cafe', '#100DaysOfCode', '#5G', '#fff']);
    expect(container.textContent).toBe('#42 #1 #cafe #100DaysOfCode #5G #fff');
  });

  it('keeps sanitization authoritative and preserves existing markup', () => {
    const { container } = render(
      <SocialTextContent content={'<p><strong>#Safe</strong><script>alert(1)</script></p>'} />
    );
    expect(container.querySelector('strong .preview-social-hashtag')?.textContent).toBe('#Safe');
    expect(container.querySelector('script')).toBeNull();
    expect(container.textContent).not.toContain('alert');
  });
});
