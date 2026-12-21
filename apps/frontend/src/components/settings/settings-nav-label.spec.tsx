import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import {
  SettingsNavExternalLabel,
  settingsNavAccessibleLabel,
  settingsNavLabel,
} from '@postmill-ai/frontend/components/settings/settings-nav-label';
import {
  SETTINGS_NAV,
  type SettingsNavItem,
} from '@postmill-ai/frontend/components/settings/settings-nav.config';

// Shared by the desktop rail, the mobile strip and the /settings index card, so
// the "leaves Settings" cue can't drift between the three surfaces.

type Translator = Parameters<typeof settingsNavLabel>[1];

const item = (key: string): SettingsNavItem => {
  const found = SETTINGS_NAV.find((entry) => entry.key === key);
  if (!found) throw new Error(`nav item '${key}' not found`);
  return found;
};

// No Settings item leaves Settings today; the cue is still supported, so test
// it with a stand-in destination.
const externalItem: SettingsNavItem = {
  key: 'campaigns',
  href: '/campaigns',
  labelKey: 'campaigns',
  labelDefault: 'Campaigns',
  descKey: 'campaigns_settings_description',
  descDefault: 'Opens the Campaigns page.',
  external: true,
  icon: null,
};

/** Resolves the i18n key to its fallback, interpolating `{{param}}` values. */
const t: Translator = ((_key: string, fallback: string, vars?: Record<string, unknown>) =>
  vars
    ? Object.entries(vars).reduce(
        (text, [name, value]) => text.replace(`{{${name}}}`, String(value)),
        fallback
      )
    : fallback) as Translator;

afterEach(cleanup);

describe('settings nav label', () => {
  it('resolves an item label from its i18n key and default', () => {
    expect(settingsNavLabel(item('channels'), t)).toBe('Channels');
    expect(settingsNavLabel(externalItem, t)).toBe('Campaigns');
  });

  it('leaves the accessible name untouched for destinations inside Settings', () => {
    expect(settingsNavAccessibleLabel(item('channels'), t)).toBe('Channels');
  });

  it('tells assistive tech that an external shortcut leaves Settings', () => {
    expect(settingsNavAccessibleLabel(externalItem, t)).toBe(
      'Campaigns (leaves Settings)'
    );
  });

  it('interpolates the localized label into both the hint and the accessible name', () => {
    const german = ((key: string, fallback: string, vars?: Record<string, unknown>) => {
      const translated = {
        campaigns: 'Kampagnen',
        settings_nav_external_aria: '{{label}} (verlässt die Einstellungen)',
        settings_nav_external_hint: 'Öffnet {{label}}',
      }[key] ?? fallback;

      return vars
        ? Object.entries(vars).reduce(
            (text, [name, value]) => text.replace(`{{${name}}}`, String(value)),
            translated
          )
        : translated;
    }) as Translator;

    expect(settingsNavAccessibleLabel(externalItem, german)).toBe(
      'Kampagnen (verlässt die Einstellungen)'
    );
    render(<SettingsNavExternalLabel item={externalItem} t={german} />);
    expect(screen.getByText('Kampagnen')).toBeTruthy();
    expect(screen.getByText('Öffnet Kampagnen')).toBeTruthy();
  });
});

describe('SettingsNavExternalLabel', () => {
  it('renders the label, the visible destination hint and a decorative arrow', () => {
    const { container } = render(<SettingsNavExternalLabel item={externalItem} t={t} />);

    expect(screen.getByText('Campaigns')).toBeTruthy();
    expect(screen.getByText('Opens Campaigns')).toBeTruthy();

    const arrow = container.querySelector('[data-slot="settings-nav-external-icon"]');
    expect(arrow).toBeTruthy();
    // The arrow repeats the hint, so it must stay out of the accessible name.
    expect(arrow?.getAttribute('aria-hidden')).toBe('true');
  });
});
