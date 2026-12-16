import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { brand, brandCopy } from '../libraries/helpers/src/brand.ts';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const release = env => spawnSync(process.execPath, ['tools/check-brand.mjs'], {
  cwd: new URL('../', import.meta.url), env, encoding: 'utf8',
});

test('registration and signed-out surfaces expose operator destinations', () => {
  const signup = read('apps/frontend/src/components/auth/register.tsx');
  assert.match(signup, /href=\{brand.terms\}/);
  assert.match(signup, /href=\{brand.privacy\}/);
  for (const area of ['share', '(provider)', '(app)', '(extension)']) {
    const layout = read('apps/frontend/src/app/' + area + '/layout.tsx');
    assert.match(layout, /<BrandLinks \/>/);
    assert.match(layout, /brand.icon/);
    assert.doesNotMatch(layout, /['"]postmill\.ai['"]/);
  }
  assert.match(read('apps/frontend/src/app/brand-links.tsx'), /href=\{brand.source\}/);
});

test('welcome email uses configured guide and mailbox', () => {
  const auth = read('apps/backend/src/services/auth/auth.service.ts');
  assert.match(auth, /\$\{brand.docs\}\/user-guide/);
  assert.match(auth, /mailto:\$\{brand.support\}/);
  assert.doesNotMatch(auth, /https:\/\/docs\.postmill\.ai|support@postmill\.ai/);
});

test('public settings are allowlisted and exclude secrets', () => {
  assert.deepEqual(Object.keys(brand).sort(), [
    'accent','api','company','docs','extension','icon','marketplace','name','origin',
    'privacy','source','support','terms',
  ]);
  const source = read('libraries/helpers/src/brand.ts');
  assert.doesNotMatch(source, /process\.env(?!\.NEXT_PUBLIC_BRAND_)/);
});

test('all locale catalogs resolve the configured product and support address', () => {
  const root = 'libraries/react-shared-libraries/src/translation/locales/';
  const locales = readdirSync(new URL('../' + root, import.meta.url), {withFileTypes:true});
  for (const dir of locales.filter(d => d.isDirectory())) {
    const catalog = JSON.parse(read(root + dir.name + '/translation.json'));
    for (const text of Object.values(catalog)) {
      if (typeof text === 'string' && text.includes('support@postmill.ai')) {
        assert.ok(brandCopy(text).includes(brand.support), dir.name);
      }
    }
  }
  assert.equal(brandCopy('Welcome to Postmill'), 'Welcome to ' + brand.name);
});

test('release rejects missing, unsafe and placeholder links', () => {
  const env = {
    NEXT_PUBLIC_BRAND_ORIGIN:'https://app.operator.dev',
    NEXT_PUBLIC_BRAND_API:'https://api.operator.dev',
    NEXT_PUBLIC_BRAND_SUPPORT:'help@operator.dev',
    NEXT_PUBLIC_BRAND_SOURCE:'https://operator.dev/releases/42',
  };
  assert.equal(release({}).status, 1);
  assert.equal(release(env).status, 0);
  for (const value of ['javascript:alert(1)', 'https://example.invalid', 'https://user:pass@operator.dev']) {
    assert.equal(release({...env, NEXT_PUBLIC_BRAND_TERMS:value}).status, 1);
  }
});

test('checkout labels and extension are fork-specific', () => {
  const pricing = read('libraries/nestjs-libraries/src/database/prisma/subscriptions/pricing.ts');
  assert.equal(pricing.match(/productName: .\$\{brand.name\} Extra/g)?.length, 8);
  const manifest = JSON.parse(read('apps/extension/manifest.json'));
  assert.deepEqual(manifest.externally_connectable.matches, ['https://example.invalid/*']);
  assert.equal(manifest.name, 'CreatorKit');
});
