import { describe, expect, it } from 'vitest';
import { formatShortcut, shortcutPlatformFor } from './shortcut-platform';

describe('Designer shortcut platform labels', () => {
  it.each([
    ['MacIntel', 'mac'],
    ['iPhone', 'mac'],
    ['Win32', 'other'],
    ['Linux x86_64', 'other'],
  ] as const)('maps %s to %s', (platform, expected) => {
    expect(shortcutPlatformFor(platform)).toBe(expected);
  });

  it.each([
    ['⌘S', '⌘S', 'Ctrl + S'],
    ['⇧⌘Z', '⇧⌘Z', 'Shift + Ctrl + Z'],
    ['⌥⌘A', '⌥⌘A', 'Alt + Ctrl + A'],
    ['⌃⌘F', '⌃⌘F', 'Control + Ctrl + F'],
    ['⌘+', '⌘+', 'Ctrl + +'],
    ['⌘-', '⌘-', 'Ctrl + -'],
    ['⇧⌘>', '⇧⌘>', 'Shift + Ctrl + >'],
    ['?', '?', '?'],
    ['Delete / Backspace', 'Delete / Backspace', 'Delete / Backspace'],
    ['Shift / ⌘ + click', 'Shift / ⌘ + click', 'Shift / Ctrl + click'],
    ['Pinch / ⌘ + scroll', 'Pinch / ⌘ + scroll', 'Pinch / Ctrl + scroll'],
  ])('formats %s without changing the key', (shortcut, mac, other) => {
    expect(formatShortcut(shortcut, 'mac')).toBe(mac);
    expect(formatShortcut(shortcut, 'other')).toBe(other);
  });
});
