'use client';

import { useSyncExternalStore } from 'react';

export type ShortcutPlatform = 'mac' | 'other';

export const shortcutPlatformFor = (platform: string): ShortcutPlatform =>
  /mac|iphone|ipad|ipod/i.test(platform) ? 'mac' : 'other';

export const detectShortcutPlatform = (): ShortcutPlatform => {
  if (typeof navigator === 'undefined') return 'other';
  return shortcutPlatformFor(`${navigator.platform} ${navigator.userAgent}`);
};

const subscribeToPlatform = () => () => {};
const serverPlatform = (): ShortcutPlatform => 'other';

export const useShortcutPlatform = (): ShortcutPlatform =>
  useSyncExternalStore(subscribeToPlatform, detectShortcutPlatform, serverPlatform);

const modifierLabels = (platform: ShortcutPlatform) => ({
  '⌘': platform === 'mac' ? '⌘' : 'Ctrl',
  '⌥': platform === 'mac' ? '⌥' : 'Alt',
  '⌃': platform === 'mac' ? '⌃' : 'Control',
  '⇧': platform === 'mac' ? '⇧' : 'Shift',
});

export const formatShortcut = (
  shortcut: string,
  platform: ShortcutPlatform
): string => {
  const labels = modifierLabels(platform);
  const chord = /^([⌘⌥⌃⇧]+)(.+)$/.exec(shortcut);
  if (chord) {
    const modifiers = [...chord[1]].map((modifier) => labels[modifier as keyof typeof labels]);
    return platform === 'mac'
      ? `${modifiers.join('')}${chord[2]}`
      : [...modifiers, chord[2]].join(' + ');
  }
  return shortcut.replace(/[⌘⌥⌃⇧]/g, (modifier) => labels[modifier as keyof typeof labels]);
};
