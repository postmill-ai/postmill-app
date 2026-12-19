import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const entrypoint = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'entrypoint.sh'),
  'utf8',
);
const substitution = entrypoint
  .split('\n# --- Apply committed migrations')[0]
  .replace('NEXT_DIR=/app/apps/frontend/.next', 'NEXT_DIR="$TEST_NEXT_DIR"');
const placeholderUrl = 'https://backend-url-not-set.postmill.invalid/api';
const placeholderOrigin = 'https://backend-url-not-set.postmill.invalid';

function fixture(t) {
  const nextDir = mkdtempSync(join(tmpdir(), 'postmill-entrypoint-'));
  t.after(() => rmSync(nextDir, { recursive: true, force: true }));
  const chunk = join(nextDir, 'chunk.js');
  const manifest = join(nextDir, 'routes-manifest.json');
  writeFileSync(chunk, `const api = "${placeholderUrl}"; const value = null;\n`);
  writeFileSync(manifest, `{"csp":"connect-src 'self' ${placeholderOrigin}"}\n`);
  return { nextDir, chunk, manifest };
}

function run(nextDir, backendUrl) {
  return spawnSync('bash', ['-c', substitution], {
    encoding: 'utf8',
    env: {
      ...process.env,
      NEXT_PUBLIC_BACKEND_URL: backendUrl,
      TEST_NEXT_DIR: nextDir,
      PATH: `${dirname(process.execPath)}:${process.env.PATH}`,
    },
  });
}

test('rejects invalid backend URLs before changing chunks or state', (t) => {
  for (const backendUrl of ['localhost:4007/api', 'not a url', 'ftp://localhost:4007/api']) {
    const { nextDir, chunk } = fixture(t);
    const before = readFileSync(chunk, 'utf8');
    const result = run(nextDir, backendUrl);

    assert.equal(result.status, 1, backendUrl);
    assert.match(result.stderr, /valid absolute HTTP\(S\) URL/);
    assert.equal(readFileSync(chunk, 'utf8'), before, backendUrl);
    assert.deepEqual(readdirSync(nextDir), ['chunk.js', 'routes-manifest.json'], backendUrl);
  }
});

test('substitutes valid URLs on first boot and changed-URL restart without touching null literals', (t) => {
  const { nextDir, chunk } = fixture(t);
  const first = run(nextDir, 'http://localhost:4007/api');
  assert.equal(first.status, 0, first.stderr);

  let contents = readFileSync(chunk, 'utf8');
  assert.match(contents, /http:\/\/localhost:4007\/api/);
  assert.match(contents, /const value = null/);

  const second = run(nextDir, 'https://api.example.com/v1/api');
  assert.equal(second.status, 0, second.stderr);
  contents = readFileSync(chunk, 'utf8');
  assert.match(contents, /https:\/\/api\.example\.com\/v1\/api/);
  assert.match(contents, /https:\/\/api\.example\.com/);
  assert.doesNotMatch(contents, /localhost:4007/);
  assert.match(contents, /const value = null/);
  assert.equal(
    readFileSync(join(nextDir, '.backend-url-state'), 'utf8'),
    'https://api.example.com/v1/api\nhttps://api.example.com\n',
  );

  const unchanged = run(nextDir, 'https://api.example.com/v1/api');
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.equal(readFileSync(chunk, 'utf8'), contents);
});

test('changed-URL restarts keep API paths out of CSP for pathless and IPv6 backends', async (t) => {
  for (const previousUrl of [
    'http://localhost:3000',
    'https://api.example.com',
    'http://[::1]:4007',
  ]) {
    await t.test(previousUrl, (t) => {
      const { nextDir, chunk, manifest } = fixture(t);
      const first = run(nextDir, previousUrl);
      assert.equal(first.status, 0, first.stderr);

      const second = run(nextDir, 'https://backend.example.com/api');
      assert.equal(second.status, 0, second.stderr);
      assert.equal(
        readFileSync(chunk, 'utf8'),
        'const api = "https://backend.example.com/api"; const value = null;\n',
      );
      assert.equal(
        readFileSync(manifest, 'utf8'),
        '{"csp":"connect-src \'self\' https://backend.example.com"}\n',
      );
    });
  }
});

test('changed-URL restarts do not rewrite the new API URL a second time', async (t) => {
  for (const [previousUrl, nextUrl] of [
    ['http://192.168.1.5/api', 'http://192.168.1.50/api'],
    ['https://api.example.com/api', 'https://api.example.com:8443/api'],
    ['http://localhost', 'http://localhost:4007/api'],
  ]) {
    await t.test(`${previousUrl} -> ${nextUrl}`, (t) => {
      const { nextDir, chunk, manifest } = fixture(t);
      const first = run(nextDir, previousUrl);
      assert.equal(first.status, 0, first.stderr);

      const second = run(nextDir, nextUrl);
      assert.equal(second.status, 0, second.stderr);
      assert.equal(
        readFileSync(chunk, 'utf8'),
        `const api = "${nextUrl}"; const value = null;\n`,
      );
      assert.equal(
        readFileSync(manifest, 'utf8'),
        `{"csp":"connect-src 'self' ${new URL(nextUrl).origin}"}\n`,
      );
    });
  }
});

test('hostname dots in saved URLs do not match lookalike origins', (t) => {
  const { nextDir, chunk } = fixture(t);
  const first = run(nextDir, 'https://api.example.com');
  assert.equal(first.status, 0, first.stderr);
  writeFileSync(chunk, 'const unrelated = "https://apiXexample.com";\n', { flag: 'a' });

  const second = run(nextDir, 'https://backend.example.com/api');
  assert.equal(second.status, 0, second.stderr);
  assert.match(readFileSync(chunk, 'utf8'), /https:\/\/apiXexample\.com/);
});

test('refuses invalid saved origins instead of replacing every null literal', (t) => {
  for (const previousOrigin of ['null', '']) {
    const { nextDir, chunk } = fixture(t);
    writeFileSync(
      join(nextDir, '.backend-url-state'),
      `localhost:4007/api\n${previousOrigin}\n`,
    );
    const before = readFileSync(chunk, 'utf8');
    const result = run(nextDir, 'http://localhost:4007/api');

    assert.equal(result.status, 1, previousOrigin);
    assert.match(result.stderr, /recreate the all-in-one container/);
    assert.equal(readFileSync(chunk, 'utf8'), before, previousOrigin);
  }
});
