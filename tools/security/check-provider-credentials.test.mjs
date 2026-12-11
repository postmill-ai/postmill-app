/**
 * Unit tests for check-provider-credentials.mjs.
 *
 * Run with: node --test tools/security/check-provider-credentials.test.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const guard = join(
  dirname(fileURLToPath(import.meta.url)),
  'check-provider-credentials.mjs'
);

const SOCIAL_ADAPTER =
  'libraries/providers/x/src/v1/social.adapter.ts';
const TELEGRAM_ADAPTER =
  'libraries/providers/telegram/src/v1/social.adapter.ts';
const SHIM_ADAPTER =
  'libraries/nestjs-libraries/src/integrations/social/x.provider.ts';
const SHORTLINK_ADAPTER =
  'libraries/providers/dub/src/v1/shortlink.adapter.ts';
const AUTH_ADAPTER =
  'libraries/providers/linkedin/src/v1/auth.adapter.ts';
const SOCIAL_HELPER =
  'libraries/providers/x/src/v1/x.helpers.ts';
const SOCIAL_FAMILY_BASE =
  'libraries/providers/kernel/src/domains/social-families/linkedin-base.ts';

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'postmill-provider-gate-'));
  for (const [file, content] of Object.entries(files)) {
    const absolute = join(root, file);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  }
  return root;
}

function run(root, check = 'all') {
  return spawnSync(
    process.execPath,
    [guard, `--check=${check}`, '--root', root],
    { encoding: 'utf8' }
  );
}

function withFixture(files, callback) {
  const root = fixture(files);
  try {
    return callback(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('passes when provider adapters use resolved credentials', () => {
  withFixture(
    {
      [SOCIAL_ADAPTER]:
        "const key = clientInformation?.client_id || '';\n" +
        "const frontend = process.env.FRONTEND_URL;\n",
      [SHORTLINK_ADAPTER]:
        "const response = await this._fetch('https://api.example.com', {});\n",
    },
    (root) => {
      const result = run(root);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /No provider credential gate violations/);
    }
  );
});

test('fails on a probe channel env read in a provider social adapter', () => {
  withFixture(
    {
      [SOCIAL_ADAPTER]: "const key = process.env.X_API_KEY;\n",
    },
    (root) => {
      const result = run(root, 'social');
      assert.equal(result.status, 1);
      assert.match(result.stderr, /social\.adapter\.ts:1:/);
      assert.match(result.stderr, /process\.env\.X_API_KEY must not be read/);
    }
  );
});

test('fails on a probe channel env read in the old shim directory', () => {
  withFixture(
    {
      [SHIM_ADAPTER]: "const secret = process.env.X_API_SECRET;\n",
    },
    (root) => {
      const result = run(root, 'social');
      assert.equal(result.status, 1);
      assert.match(result.stderr, /x\.provider\.ts:1:/);
    }
  );
});

test('fails on a probe channel env read in a provider helper file', () => {
  withFixture(
    {
      [SOCIAL_ADAPTER]: "const key = clientInformation?.client_id || '';\n",
      [SOCIAL_HELPER]: 'const key = process.env.X_API_KEY;\n',
    },
    (root) => {
      const result = run(root, 'social');
      assert.equal(result.status, 1);
      assert.match(result.stderr, /x\.helpers\.ts:1:/);
      assert.match(result.stderr, /process\.env\.X_API_KEY must not be read/);
    }
  );
});

test('fails on a probe channel env read in a shared social base class', () => {
  withFixture(
    {
      [SOCIAL_FAMILY_BASE]: "const id = process.env.LINKEDIN_CLIENT_ID || '';\n",
    },
    (root) => {
      const result = run(root, 'social');
      assert.equal(result.status, 1);
      assert.match(result.stderr, /linkedin-base\.ts:1:/);
      assert.match(result.stderr, /process\.env\.LINKEDIN_CLIENT_ID must not be read/);
    }
  );
});

test('fails on getEnvOr() in a provider social adapter', () => {
  withFixture(
    {
      [SOCIAL_ADAPTER]: "const key = getEnvOr('X_API_KEY');\n",
    },
    (root) => {
      const result = run(root, 'social');
      assert.equal(result.status, 1);
      assert.match(result.stderr, /getEnvOr\(\) must not be used/);
    }
  );
});

test('does not flag the auth-domain env bootstrap', () => {
  withFixture(
    {
      [AUTH_ADAPTER]: "const clientId = process.env.LINKEDIN_CLIENT_ID || '';\n",
    },
    (root) => {
      const result = run(root, 'social');
      assert.equal(result.status, 0, result.stderr);
    }
  );
});

test('allows a reviewed Telegram identity comparison (KAN-865 / #1321)', () => {
  withFixture(
    {
      [TELEGRAM_ADAPTER]:
        'if (token !== process.env.TELEGRAM_TOKEN) {\n' +
        '  throw new Error("not the platform posting bot");\n' +
        '}\n',
    },
    (root) => {
      const result = run(root, 'social');
      assert.equal(result.status, 0, result.stderr);
    }
  );
});

test('does not allow the identity comparison in another provider', () => {
  withFixture(
    {
      [SOCIAL_ADAPTER]: 'if (token !== process.env.TELEGRAM_TOKEN) {}\n',
    },
    (root) => {
      const result = run(root, 'social');
      assert.equal(result.status, 1);
      assert.match(result.stderr, /process\.env\.TELEGRAM_TOKEN must not be read/);
    }
  );
});

test('still fails when Telegram reads the token as a credential', () => {
  withFixture(
    {
      [TELEGRAM_ADAPTER]: "const bot = createBot(process.env.TELEGRAM_TOKEN);\n",
    },
    (root) => {
      const result = run(root, 'social');
      assert.equal(result.status, 1);
      assert.match(result.stderr, /process\.env\.TELEGRAM_TOKEN must not be read/);
    }
  );
});

test('fails when an exempted token read is also used as a credential on the same line', () => {
  withFixture(
    {
      [TELEGRAM_ADAPTER]:
        'const t = token === process.env.TELEGRAM_TOKEN ? process.env.TELEGRAM_TOKEN : token;\n',
    },
    (root) => {
      const result = run(root, 'social');
      assert.equal(result.status, 1);
      assert.match(result.stderr, /process\.env\.TELEGRAM_TOKEN must not be read/);
    }
  );
});

test('fails on any process.env read in a short-link adapter', () => {
  withFixture(
    {
      [SHORTLINK_ADAPTER]: "const key = process.env.DUB_API_KEY;\n",
    },
    (root) => {
      const result = run(root, 'shortlink-env');
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Short-link adapters must not read process\.env/);
    }
  );
});

test('fails on a bare fetch() in a short-link adapter', () => {
  withFixture(
    {
      [SHORTLINK_ADAPTER]:
        "const response = await fetch('https://api.example.com');\n",
    },
    (root) => {
      const result = run(root, 'shortlink-fetch');
      assert.equal(result.status, 1);
      assert.match(result.stderr, /must use safeFetch, not bare fetch/);
    }
  );
});

test('allows the injected _fetch and safeFetch helpers', () => {
  withFixture(
    {
      [SHORTLINK_ADAPTER]:
        "const a = await this._fetch('https://api.example.com');\n" +
        "const b = await safeFetch('https://api.example.com');\n",
    },
    (root) => {
      const result = run(root, 'shortlink-fetch');
      assert.equal(result.status, 0, result.stderr);
    }
  );
});

test('ignores dependency and build directories', () => {
  withFixture(
    {
      'libraries/providers/x/node_modules/pkg/social.adapter.ts':
        'const key = process.env.X_API_KEY;\n',
      'libraries/providers/x/dist/social.adapter.ts':
        'const key = process.env.X_API_KEY;\n',
    },
    (root) => {
      const result = run(root, 'social');
      assert.equal(result.status, 0, result.stderr);
    }
  );
});

test('rejects an unknown --check value', () => {
  withFixture({}, (root) => {
    const result = run(root, 'bogus');
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Invalid --check value/);
  });
});
