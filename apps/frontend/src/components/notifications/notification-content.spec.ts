import { describe, expect, it } from 'vitest';
import { renderNotificationContent } from './notification-content';

describe('renderNotificationContent (KAN-1539)', () => {
  it('renders an injected image as literal text', () => {
    const html = renderNotificationContent(
      'Your post on <img src="https://attacker.example/p"> was published'
    );

    expect(html).not.toContain('<img');
    expect(html).toContain(
      '&lt;img src=&quot;https://attacker.example/p&quot;&gt;'
    );
  });

  it('renders an injected link as literal text', () => {
    const html = renderNotificationContent(
      '<a href="https://evil.example">Reconnect your channel</a>'
    );

    expect(html).not.toContain('<a ');
    expect(html).toContain(
      '&lt;a href=&quot;https://evil.example&quot;&gt;Reconnect your channel&lt;/a&gt;'
    );
  });

  it('does not restore attributes on an allowed tag', () => {
    const html = renderNotificationContent(
      '<strong style="position:fixed">spoof</strong>'
    );

    expect(html).not.toContain('<strong ');
    expect(html).toContain(
      '&lt;strong style=&quot;position:fixed&quot;&gt;spoof&lt;/strong&gt;'
    );
  });

  it('keeps system-authored strong, em and br formatting', () => {
    expect(
      renderNotificationContent(
        'You have <strong>3</strong> <em>new</em> comments<br/>now'
      )
    ).toBe('You have <strong>3</strong> <em>new</em> comments<br>now');
  });

  it('escapes entities and quotes', () => {
    expect(renderNotificationContent('A & B "quoted" \'single\'')).toBe(
      'A &amp; B &quot;quoted&quot; &#39;single&#39;'
    );
  });
});
