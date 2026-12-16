import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { LANGUAGE_CODES } from '@postmill-ai/provider-kernel';

// G2 (i18n regression guard): belt-and-suspenders on top of languages.sync.spec.
// Locks in the Hebrew/Bengali/Georgian removal and enforces locale key parity so a
// half-translated batch (missing or empty locale keys) fails CI, not production.
//
// The used-key audit closes the other half of the hole: a `t('key', 'Fallback')`
// call whose key is missing from `en` used to render English forever with no
// failure anywhere. `tools/codegen/collect-i18n-keys.mjs` extracts the keys from
// source; this spec runs the extractor directly, so there is no committed
// manifest to drift or to conflict with every parallel UI PR.

const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const LOCALES_DIR = path.join(
  REPO_ROOT,
  'libraries/react-shared-libraries/src/translation/locales'
);
const UI_LOCALES = ['ar', 'de', 'es', 'fr', 'id', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'ru', 'tr', 'vi', 'zh'];
const PLURAL_SUFFIXES = ['_zero', '_one', '_two', '_few', '_many', '_other'];
const I18N_CONFIG_PATH = path.join(REPO_ROOT, 'i18n.json');

const load = (locale: string): Record<string, string> =>
  JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, locale, 'translation.json'), 'utf8'));

// KAN-1958 moved the en token of setup_brand_remove_colour to American spelling,
// but the translated catalogs still interpolate {{colour}} and are intentionally
// left unchanged. The call site passes both names, so treat them as equivalent for
// this key only; every other key keeps strict placeholder parity.
const PLACEHOLDER_ALIASES: Record<string, Record<string, string>> = {
  setup_brand_remove_colour: { colour: 'color' },
};

const placeholders = (value: string, key?: string): string[] => {
  const aliases = (key && PLACEHOLDER_ALIASES[key]) || {};
  return [
    ...new Set(
      (value.match(/\{\{\s*[\w.]+\s*\}\}/g) || []).map((p) => {
        const name = p.replace(/[{}\s]/g, '');
        return `{{${aliases[name] ?? name}}}`;
      })
    ),
  ].sort();
};

// JSON.parse silently keeps the last value when a key appears twice, which is how
// two parallel translation PRs can each "pass" while one translation disappears.
const duplicateKeys = (locale: string): string[] => {
  const text = fs.readFileSync(path.join(LOCALES_DIR, locale, 'translation.json'), 'utf8');
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s{2}"((?:[^"\\]|\\.)*)"\s*:/);
    if (!match) continue;
    if (seen.has(match[1])) duplicates.add(match[1]);
    else seen.add(match[1]);
  }
  return [...duplicates];
};

interface KeyAuditor {
  collectUsedI18nKeys: (options?: { root?: string }) => { keys: string[] };
}
let usedKeys: string[] = [];

beforeAll(async () => {
  const auditor = (await import(
    pathToFileURL(path.join(REPO_ROOT, 'tools/codegen/collect-i18n-keys.mjs')).href
  )) as KeyAuditor;
  usedKeys = auditor.collectUsedI18nKeys({ root: REPO_ROOT }).keys;
});

describe('i18n guard', () => {
  it('has removed the Hebrew, Bengali and Georgian locale directories', () => {
    for (const dead of ['he', 'bn', 'ka_ge']) {
      expect(fs.existsSync(path.join(LOCALES_DIR, dead))).toBe(false);
    }
  });

  it('does not list Hebrew or Bengali as a supported UI language', () => {
    expect(LANGUAGE_CODES).not.toContain('he');
    expect(LANGUAGE_CODES).not.toContain('bn');
  });

  it('ships exactly en + 15 UI locale files, all valid JSON', () => {
    const dirs = fs
      .readdirSync(LOCALES_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    expect(dirs).toEqual(['en', ...UI_LOCALES].sort());
    // valid JSON + non-empty
    for (const d of dirs) expect(Object.keys(load(d)).length).toBeGreaterThan(0);
  });

  it('lingo translation targets match the shipped non-English locale directories', () => {
    // i18n.json drives lingo.dev. A missing target makes a future sync silently skip
    // that catalog, so its strings drift back to English with no CI signal (KAN-330).
    const config = JSON.parse(fs.readFileSync(I18N_CONFIG_PATH, 'utf8')) as {
      locale?: { source?: string; targets?: string[] };
    };
    const targets = config.locale?.targets ?? [];
    const localeDirs = fs
      .readdirSync(LOCALES_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name !== 'en')
      .map((d) => d.name)
      .sort();
    expect(config.locale?.source, 'lingo source locale').toBe('en');
    expect(
      [...targets].sort(),
      `i18n.json locale.targets must list every shipped UI locale (${localeDirs.join(', ')})`
    ).toEqual(localeDirs);
    expect(new Set(targets).size, 'i18n.json has duplicate locale targets').toBe(targets.length);
  });

  it('has no duplicate keys in any catalog', () => {
    for (const locale of ['en', ...UI_LOCALES]) {
      expect(duplicateKeys(locale), `${locale}: duplicate keys silently overwrite each other`).toEqual([]);
    }
  });

  it('every UI locale has full key parity with en and no empty values', () => {
    const en = load('en');
    const enKeys = Object.keys(en);
    for (const locale of UI_LOCALES) {
      const o = load(locale);
      const missingOrEmpty = enKeys.filter((k) => !(k in o) || o[k] === '');
      expect(
        missingOrEmpty,
        `${locale}: ${missingOrEmpty.length} keys missing/empty (e.g. ${missingOrEmpty
          .slice(0, 5)
          .join(', ')})`
      ).toEqual([]);
    }
  });

  it('has every notification category label used by the notification preferences panel', () => {
    const panel = fs.readFileSync(
      path.resolve(
        __dirname,
        '../../../../../apps/frontend/src/components/settings/notifications/notification-preferences.panel.tsx'
      ),
      'utf8'
    );
    const used = [
      ...new Set(
        [...panel.matchAll(/'(notification_cat_[a-z_]+)'/g)].map((match) => match[1])
      ),
    ];
    expect(used.length).toBeGreaterThan(0);

    const en = load('en');
    for (const key of used) {
      expect(en[key], `en ${key}`).toBeTruthy();
      for (const locale of UI_LOCALES) {
        const catalog = load(locale);
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        expect(catalog[key], `${locale} ${key} is translated`).not.toBe(en[key]);
      }
    }
  });

  it('keeps dayjs date-format values made of dayjs tokens, not translated letters', () => {
    // A translator once localized the tokens themselves (JJJJ, AAAA, ГГГГ) and left
    // literal words unescaped ("D de MMMM" — dayjs reads the d as a weekday).
    const en = load('en');
    const formatKeys = Object.keys(en).filter(
      (k) => k.endsWith('_format') && /^[YMDdHhmsA ,:/.-]+$/.test(en[k])
    );
    expect(formatKeys.length).toBeGreaterThan(0);
    const leftover = (v: string) =>
      v
        .replace(/\[[^\]]*\]/g, '')
        .replace(/Y{2,4}|M{1,4}|D{1,2}|d{1,4}|H{1,2}|h{1,2}|m{1,2}|s{1,2}|a|A/g, '');
    for (const locale of UI_LOCALES) {
      const o = load(locale);
      const bad = formatKeys.filter((k) => /[A-Za-zЀ-ӿ]/.test(leftover(o[k])));
      expect(bad.map((k) => `${k}=${o[k]}`), locale).toEqual([]);
    }
  });

  it('every statically-used t() key exists in the en catalog', () => {
    const en = load('en');
    const resolves = (key: string) =>
      key in en || PLURAL_SUFFIXES.some((suffix) => `${key}${suffix}` in en);
    const unresolved = usedKeys.filter((key) => !resolves(key));
    expect(
      unresolved,
      `${unresolved.length} key(s) rendered through t() have no en entry, so they ` +
        `can only ever render the English fallback: ${unresolved.slice(0, 25).join(', ')}`
    ).toEqual([]);
  });

  // KAN-994: AiErrorDisplay picked its key from a map indexed by the error
  // type, so the extractor saw no literal and these three keys were absent
  // from every catalog without CI noticing. The component now calls t() with
  // each literal; keep the extractor covering them.
  it('collects the AI error display keys', () => {
    expect(usedKeys).toEqual(
      expect.arrayContaining([
        'ai_budget_exceeded_message',
        'ai_guardrail_violation_message',
        'ai_capability_not_available_message',
      ])
    );
  });

  it('extracts the keys of [key, fallback] label tables passed to t()', () => {
    // These keys only exist inside label tables (`t(TABLE[id][0], TABLE[id][1])`
    // and `const copy = TABLE[id]` + `t(copy.title[0], copy.title[1])`), so a
    // literal-only extractor cannot see them and their entries drift out of the
    // catalogs unnoticed.
    expect(usedKeys).toEqual(
      expect.arrayContaining([
        'extra_storage',
        'extra_storage_description',
        'extra_video_exports',
        'extra_video_exports_description',
        'extra_channels',
        'extra_channels_description',
        'extra_team_seats',
        'extra_team_seats_description',
        'extra_posts',
        'extra_posts_description',
        'extra_brand_kits',
        'extra_brand_kits_description',
        'extra_webhooks',
        'extra_webhooks_description',
        'extra_competitors',
        'extra_competitors_description',
        'comms_code_instructions_slack',
        'comms_code_instructions_telegram',
        'comms_code_instructions_discord',
        'comms_code_instructions_matrix',
        'comms_code_instructions_line',
        'ai_media_category_image_outpaint',
        'ai_media_category_help_image_outpaint',
      ])
    );
  });

  it('translates the AI error display messages in every UI locale', () => {
    const en = load('en');
    for (const locale of UI_LOCALES) {
      const o = load(locale);
      for (const key of [
        'ai_budget_exceeded_message',
        'ai_guardrail_violation_message',
        'ai_capability_not_available_message',
      ]) {
        expect(o[key], `${locale} ${key}`).toBeTruthy();
        expect(o[key], `${locale} ${key} must not fall back to English`).not.toBe(en[key]);
      }
    }
  });

  it('every UI locale preserves the en placeholders of used keys', () => {
    const en = load('en');
    for (const locale of UI_LOCALES) {
      const o = load(locale);
      const bad = usedKeys
        .filter((key) => key in en && key in o)
        .filter(
          (key) =>
            placeholders(en[key], key).join('|') !== placeholders(o[key], key).join('|')
        );
      expect(
        bad.map(
          (key) =>
            `${key} [${placeholders(en[key], key)}] vs [${placeholders(o[key], key)}]`
        ),
        `${locale}: placeholders must match en so interpolation does not drop values`
      ).toEqual([]);
    }
  });

  it('collects the Content Tools tab label keys', () => {
    expect(usedKeys).toEqual(
      expect.arrayContaining(['ai_tool_repurpose', 'ai_tool_translate', 'ai_tool_ab_variants'])
    );
  });
});
