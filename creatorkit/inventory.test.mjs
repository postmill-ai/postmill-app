import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('..', import.meta.url));
const run = (command, ...args) => execFileSync(command, args, {
  cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
});
const snapshot = () => run('git', 'diff', '--binary', 'HEAD', '--', 'apps', 'libraries', 'tools');
const scan = () => run(process.execPath, 'creatorkit/inventory.mjs');

test('both runs agree and leave tracked application files untouched', () => {
  const before = snapshot();
  const report = scan();
  assert.equal(snapshot(), before);
  assert.equal(scan(), report);
  assert.equal(snapshot(), before);

  for (const token of ['billingEnabled', 'SELF_HOST_PLAN']) {
    const section = report.split('## ' + token + '\n')[1].split('\n## ')[0];
    const refs = run('git', 'grep', '-n', token, '--', '*.ts', '*.tsx', '*.js', '*.jsx')
      .trim().split('\n');
    for (const ref of refs) {
      const [path, line] = ref.split(':');
      const row = section.split('\n').find(r => r.startsWith('- `' + path + '` '));
      assert.ok(row?.split('` ')[1].split(', ').includes(line), path + ':' + line);
    }
  }
  for (const path of ['ai-user.controller.ts', 'rag.service.ts', 'posts.service.ts',
    'analytics-insights.service.ts', 'run.generator.tool.ts', 'media-studio.controller.ts',
    'analytics-collection.ts', 'ai.adapter.ts', 'payments.vars.ts']) {
    assert.ok(report.includes('/' + path + '`'), path);
  }
});
