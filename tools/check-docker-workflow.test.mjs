import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { imagePlan } from './docker-image-plan.mjs';

test('Docker workflow builds selected images without publishing them', async () => {
  const workflow = await readFile(
    new URL('../.github/workflows/docker.yml', import.meta.url),
    'utf8',
  );

  for (const path of [
    'Dockerfile',
    '.dockerignore',
    'docker/**',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    '.github/workflows/docker.yml',
    'tools/docker-image-plan.mjs',
  ]) {
    assert.ok(workflow.includes(`- '${path}'`), `missing path filter: ${path}`);
  }
  assert.match(workflow, /pull_request:\n    paths:/);
  assert.ok(workflow.includes('include: ${{ fromJSON(needs.plan.outputs.images) }}'));
  assert.ok(workflow.includes('PLAN="$(node tools/docker-image-plan.mjs'));
  assert.ok(workflow.includes('echo "images=$PLAN" >> "$GITHUB_OUTPUT"'));
  assert.ok(workflow.includes('uses: docker/setup-buildx-action@v4'));
  assert.ok(workflow.includes('docker buildx build --platform linux/amd64'));
  assert.ok(workflow.includes('--load'));
  assert.ok(workflow.includes('if: matrix.smoke'));
  assert.ok(workflow.includes('docker run --rm --entrypoint bash'));
  assert.doesNotMatch(workflow, /docker push|docker\/login-action/);

  const policy = workflow.indexOf('uses: ./.github/actions/check-lockfile-policy');
  const build = workflow.indexOf('docker buildx build');
  const smoke = workflow.indexOf('docker run --rm');
  assert.ok(policy >= 0 && build > policy && smoke > build);
  assert.ok(
    workflow.includes(
      'concurrency:\n  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.run_id }}',
    ),
  );
});

test('image plan selects only each changed image', () => {
  for (const [file, name] of [
    ['docker/Dockerfile.dev', 'development'],
    ['docker/Dockerfile.dev-live', 'development-live'],
    ['docker/Containerfile.render', 'render'],
    ['docker/entrypoint.sh', 'production'],
    ['docker/nginx.prod.conf', 'production'],
  ]) {
    assert.deepEqual(imagePlan([file]).map((image) => image.name), [name]);
  }
  assert.deepEqual(imagePlan(['docs/index.md']), []);
});

test('shared build inputs select every image with production smoke coverage', () => {
  const plan = imagePlan(['pnpm-lock.yaml']);
  assert.deepEqual(
    plan.map((image) => image.name),
    ['production', 'development', 'development-live', 'render'],
  );
  assert.deepEqual(plan.map((image) => image.smoke), [true, false, false, false]);
});
