#!/usr/bin/env node
/**
 * Guards the channel/short-link credential invariants that no unit test can
 * see because they are about *where* code lives.
 *
 * Social adapters used to live in
 * `libraries/nestjs-libraries/src/integrations/social`; that directory is now a
 * set of re-export shims and the implementations live in
 * `libraries/providers/<id>/src`. A grep gate that only looks at the old path
 * checks nothing, so this script scans both surfaces.
 *
 * Checks:
 *   social          — social provider code must not read channel credential env
 *                     vars or use `getEnvOr()`. Credentials come from the org
 *                     config or the platform env app resolved by
 *                     IntegrationManager.
 *   shortlink-env   — short-link adapters must not read `process.env` at all
 *                     (short links have no env fallback).
 *   shortlink-fetch — short-link adapters must use the injected safe fetch,
 *                     never the global `fetch()`.
 *
 * Usage:
 *   node tools/security/check-provider-credentials.mjs --check=social
 *   node tools/security/check-provider-credentials.mjs --check=shortlink-env
 *   node tools/security/check-provider-credentials.mjs --check=shortlink-fetch
 *   node tools/security/check-provider-credentials.mjs --check=all
 *
 * Tests: node --test tools/security/check-provider-credentials.test.mjs
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const SOCIAL_SHIM_DIR = join(
  'libraries',
  'nestjs-libraries',
  'src',
  'integrations',
  'social'
);
const SHORTLINK_SHIM_DIR = join(
  'libraries',
  'nestjs-libraries',
  'src',
  'short-linking',
  'adapters'
);
const PROVIDERS_DIR = join('libraries', 'providers');
const SOCIAL_FAMILIES_DIR = join(
  'libraries',
  'providers',
  'kernel',
  'src',
  'domains',
  'social-families'
);

// Keep in sync with CHANNEL_ENV_MAPPINGS in
// libraries/nestjs-libraries/src/integrations/channel-env-credentials.ts.
// The "covers every CHANNEL_ENV_MAPPINGS variable" unit test enforces this.
const CHANNEL_ENV_VARS = [
  'X_API_KEY',
  'X_API_SECRET',
  'LINKEDIN_CLIENT_ID',
  'LINKEDIN_CLIENT_SECRET',
  'LINKEDIN_PAGE_CLIENT_ID',
  'LINKEDIN_PAGE_CLIENT_SECRET',
  'REDDIT_CLIENT_ID',
  'REDDIT_CLIENT_SECRET',
  'FACEBOOK_APP_ID',
  'FACEBOOK_APP_SECRET',
  'FACEBOOK_CONFIG_ID',
  'INSTAGRAM_APP_ID',
  'INSTAGRAM_APP_SECRET',
  'THREADS_APP_ID',
  'THREADS_APP_SECRET',
  'YOUTUBE_CLIENT_ID',
  'YOUTUBE_CLIENT_SECRET',
  'TIKTOK_CLIENT_ID',
  'TIKTOK_CLIENT_SECRET',
  'PINTEREST_CLIENT_ID',
  'PINTEREST_CLIENT_SECRET',
  'DRIBBBLE_CLIENT_ID',
  'DRIBBBLE_CLIENT_SECRET',
  'DISCORD_CLIENT_ID',
  'DISCORD_CLIENT_SECRET',
  'DISCORD_BOT_TOKEN',
  'SLACK_ID',
  'SLACK_SECRET',
  'MASTODON_CLIENT_ID',
  'MASTODON_CLIENT_SECRET',
  'MASTODON_URL',
  'MEWE_APP_ID',
  'MEWE_API_KEY',
  'MEWE_HOST',
  'KICK_CLIENT_ID',
  'KICK_SECRET',
  'TWITCH_CLIENT_ID',
  'TWITCH_CLIENT_SECRET',
  'VK_ID',
  'WHOP_CLIENT_ID',
  'TUMBLR_CLIENT_ID',
  'TUMBLR_CLIENT_SECRET',
  'TELEGRAM_TOKEN',
  'LINE_CHANNEL_ACCESS_TOKEN',
  'GOOGLE_GMB_CLIENT_ID',
  'GOOGLE_GMB_CLIENT_SECRET',
  'NEYNAR_CLIENT_ID',
  'NEYNAR_SECRET_KEY',
];

// Reviewed identity comparisons are not credential reads: the value is only
// compared with the already-resolved credential and is never sent anywhere or
// stored. Keep this list tiny and delete entries once the call site is reworked.
//   TELEGRAM_TOKEN — #1321 (KAN-865) compares the resolved posting-bot token
//   with the platform token to decide whether a stale webhook belongs to
//   Postmill. Rework via the resolved platform credential when convenient.
const IDENTITY_COMPARISON_ALLOWED = new Map([
  [
    'TELEGRAM_TOKEN',
    'libraries/providers/telegram/src/v1/social.adapter.ts',
  ],
]);

const SOCIAL_ADAPTER = 'social.adapter.ts';
const SHORTLINK_ADAPTER = 'shortlink.adapter.ts';
// Provider packages also contain other domains' adapters. Auth legitimately
// bootstraps from env (platform OAuth apps), and comms bots have their own
// reviewed env exception, so neither is part of the social surface.
const NON_SOCIAL_ADAPTERS = ['/auth.adapter.ts', '/comms.adapter.ts'];
const SPEC_FILE = /\.(spec|test)\.ts$/;

const CHECKS = new Set(['social', 'shortlink-env', 'shortlink-fetch', 'all']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage']);

function walk(dir) {
  if (!existsSync(dir)) return [];
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walk(path));
    } else if (entry.isFile()) {
      files.push(path);
    }
  }
  return files;
}

function filesNamed(root, dir, name) {
  return walk(join(root, dir)).filter((file) => file.endsWith(`/${name}`));
}

function typescriptFiles(root, dir) {
  return walk(join(root, dir)).filter((file) => file.endsWith('.ts'));
}

// Social code: the old shim directory, the shared social base classes, and every
// provider package that ships a social adapter. Scanning the whole package (not
// just <name>.social.adapter.ts) catches helpers and sibling files such as
// `hashnode.tags.ts` or `x/metadata.ts`.
function socialFiles(root) {
  const packages = new Set(
    filesNamed(root, PROVIDERS_DIR, SOCIAL_ADAPTER).map((file) =>
      relative(join(root, PROVIDERS_DIR), file).split(/[\\/]/)[0]
    )
  );
  const packageFiles = [...packages].flatMap((name) =>
    typescriptFiles(root, join(PROVIDERS_DIR, name, 'src')).filter(
      (file) =>
        !SPEC_FILE.test(file) &&
        !NON_SOCIAL_ADAPTERS.some((suffix) => file.endsWith(suffix))
    )
  );
  return [
    ...typescriptFiles(root, SOCIAL_SHIM_DIR),
    ...typescriptFiles(root, SOCIAL_FAMILIES_DIR).filter(
      (file) => !SPEC_FILE.test(file)
    ),
    ...packageFiles,
  ];
}

// Short-link adapters: every provider's short-link adapter, plus the old shim
// directory if someone restores it.
function shortlinkFiles(root) {
  return [
    ...typescriptFiles(root, SHORTLINK_SHIM_DIR),
    ...filesNamed(root, PROVIDERS_DIR, SHORTLINK_ADAPTER),
  ];
}

function readLines(file) {
  return readFileSync(file, 'utf8').split(/\r?\n/);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isAllowedIdentityComparison(root, file, variable, line) {
  const expectedPath = IDENTITY_COMPARISON_ALLOWED.get(variable);
  if (!expectedPath) return false;
  const relativePath = relative(root, file).split('\\').join('/');
  if (!relativePath.endsWith(expectedPath)) return false;
  const read = `process\\.env\\.${escapeRegExp(variable)}(?![A-Za-z0-9_])`;
  const compared = new RegExp(`(?:===|!==)\\s*${read}|${read}\\s*(?:===|!==)`, 'g');
  if (!compared.test(line)) return false;
  // Every occurrence on the line must be one side of a comparison. A read left
  // over after removing the compared ones is being used as a credential.
  return !new RegExp(read).test(line.replace(compared, ''));
}

function findSocialViolations(root) {
  const violations = [];
  for (const file of socialFiles(root)) {
    readLines(file).forEach((line, index) => {
      if (line.includes('getEnvOr(')) {
        violations.push({
          file,
          line: index + 1,
          kind: 'getEnvOr()',
          text: line.trim(),
          message:
            'getEnvOr() must not be used in social providers. Use getOrgCredential or clientInformation instead.',
        });
      }
      for (const variable of CHANNEL_ENV_VARS) {
        const read = new RegExp(`process\\.env\\.${escapeRegExp(variable)}(?![A-Za-z0-9_])`);
        if (!read.test(line) || isAllowedIdentityComparison(root, file, variable, line)) {
          continue;
        }
        violations.push({
          file,
          line: index + 1,
          kind: `process.env.${variable}`,
          text: line.trim(),
          message: `process.env.${variable} must not be read in social providers. Use DB-backed config instead.`,
        });
      }
    });
  }
  return violations;
}

function findShortlinkEnvViolations(root) {
  const violations = [];
  for (const file of shortlinkFiles(root)) {
    readLines(file).forEach((line, index) => {
      if (!/process\.env\b/.test(line)) return;
      violations.push({
        file,
        line: index + 1,
        kind: 'process.env',
        text: line.trim(),
        message:
          'Short-link adapters must not read process.env for credentials',
      });
    });
  }
  return violations;
}

// A bare fetch() is one whose callee is not a member/property access and is not
// the injected safe-fetch helper (`_fetch`, `safeFetch`, `this.fetch`, ...).
const BARE_FETCH = /(?<![A-Za-z0-9_$."'`])fetch\s*\(/;

function findShortlinkFetchViolations(root) {
  const violations = [];
  for (const file of shortlinkFiles(root)) {
    readLines(file).forEach((line, index) => {
      if (!BARE_FETCH.test(line) && !/(?:globalThis|window|self)\.fetch\s*\(/.test(line)) {
        return;
      }
      violations.push({
        file,
        line: index + 1,
        kind: 'fetch()',
        text: line.trim(),
        message: 'Short-link adapters must use safeFetch, not bare fetch()',
      });
    });
  }
  return violations;
}

function report(root, violations, okMessage) {
  if (violations.length === 0) {
    console.log(`OK: ${okMessage}`);
    return 0;
  }
  for (const violation of violations) {
    console.error(`${relative(root, violation.file)}:${violation.line}: ${violation.text}`);
  }
  for (const message of new Set(violations.map((violation) => violation.message))) {
    console.error(`ERROR: ${message}`);
  }
  return 1;
}

function runCheck(root, check) {
  switch (check) {
    case 'social':
      return report(
        root,
        findSocialViolations(root),
        'No channel credential env reads in social providers'
      );
    case 'shortlink-env':
      return report(
        root,
        findShortlinkEnvViolations(root),
        'No process.env reads in short-link adapters'
      );
    case 'shortlink-fetch':
      return report(
        root,
        findShortlinkFetchViolations(root),
        'No bare fetch() in short-link adapters'
      );
    case 'all': {
      const violations = [
        ...findSocialViolations(root),
        ...findShortlinkEnvViolations(root),
        ...findShortlinkFetchViolations(root),
      ];
      return report(root, violations, 'No provider credential gate violations');
    }
    default:
      return 2;
  }
}

function parseArgs(argv) {
  let check = 'all';
  let root = REPO_ROOT;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node tools/security/check-provider-credentials.mjs ' +
          '[--check=social|shortlink-env|shortlink-fetch|all] [--root <dir>]'
      );
      process.exit(0);
    }
    if (arg === '--check') {
      check = argv[index + 1];
      index += 1;
    } else if (arg.startsWith('--check=')) {
      check = arg.slice('--check='.length);
    } else if (arg === '--root') {
      root = resolve(argv[index + 1]);
      index += 1;
    } else if (arg.startsWith('--root=')) {
      root = resolve(arg.slice('--root='.length));
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }

  if (!CHECKS.has(check) || !root) {
    console.error(`Invalid --check value: ${check}`);
    process.exit(2);
  }
  return { check, root };
}

const { check, root } = parseArgs(process.argv.slice(2));
if (!statSync(root).isDirectory()) {
  console.error(`Not a directory: ${root}`);
  process.exit(2);
}
process.exit(runCheck(root, check));
