import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const images = [
  {
    workflow: 'docker.yml',
    name: 'production-image',
    file: 'Dockerfile',
    paths: [
      'Dockerfile',
      'docker/entrypoint.sh',
      'docker/nginx.prod.conf',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
    ],
    smoke: true,
  },
  {
    workflow: 'docker-dev.yml',
    name: 'development-image',
    file: 'docker/Dockerfile.dev',
    paths: [
      'docker/Dockerfile.dev',
      'docker/docker-build.sh',
      'docker/nginx.conf',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
    ],
    smoke: false,
  },
  {
    workflow: 'docker-dev-live.yml',
    name: 'development-live-image',
    file: 'docker/Dockerfile.dev-live',
    paths: ['docker/Dockerfile.dev-live'],
    smoke: false,
  },
  {
    workflow: 'docker-render.yml',
    name: 'render-image',
    file: 'docker/Containerfile.render',
    paths: [
      'docker/Containerfile.render',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
    ],
    smoke: false,
  },
];

test('each Docker image has an independent path-filtered PR build', async () => {
  for (const image of images) {
    const workflow = await readFile(
      new URL(`../.github/workflows/${image.workflow}`, import.meta.url),
      'utf8',
    );

    assert.match(workflow, /pull_request:\n    paths:/, image.workflow);
    assert.ok(workflow.includes(`name: ${image.name}`), image.workflow);
    assert.ok(workflow.includes(`-f ${image.file}`), image.workflow);
    assert.ok(workflow.includes('uses: docker/setup-buildx-action@v4'));
    assert.ok(workflow.includes('--load'), image.workflow);
    assert.doesNotMatch(workflow, /fromJSON|matrix\.|docker push|docker\/login-action/);
    assert.ok(
      workflow.includes(
        'concurrency:\n  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.run_id }}',
      ),
      image.workflow,
    );

    for (const path of [...image.paths, '.dockerignore', `.github/workflows/${image.workflow}`]) {
      assert.ok(workflow.includes(`- '${path}'`), `${image.workflow}: ${path}`);
    }

    if (image.paths.includes('pnpm-lock.yaml')) {
      const policy = workflow.indexOf('uses: ./.github/actions/check-lockfile-policy');
      const build = workflow.indexOf('docker buildx build');
      assert.ok(policy >= 0 && build > policy, image.workflow);
    }
    assert.equal(
      workflow.includes('docker run --rm --entrypoint bash'),
      image.smoke,
      image.workflow,
    );
    if (image.workflow === 'docker-dev.yml') {
      assert.ok(
        workflow.includes('NEXT_PUBLIC_BACKEND_URL: http://localhost:4007/api'),
      );
    }
  }
});

test('development image receives its required backend URL', async () => {
  const dockerfile = await readFile(
    new URL('../docker/Dockerfile.dev', import.meta.url),
    'utf8',
  );
  assert.ok(dockerfile.includes('ARG NEXT_PUBLIC_BACKEND_URL=http://localhost:4007/api'));
  assert.ok(dockerfile.includes('ENV NEXT_PUBLIC_BACKEND_URL=$NEXT_PUBLIC_BACKEND_URL'));

  const workflow = await readFile(
    new URL('../.github/workflows/docker-dev.yml', import.meta.url),
    'utf8',
  );
  assert.ok(workflow.includes('--build-arg NEXT_PUBLIC_BACKEND_URL="$NEXT_PUBLIC_BACKEND_URL"'));

  const createScript = await readFile(
    new URL('../docker/docker-create.sh', import.meta.url),
    'utf8',
  );
  assert.ok(createScript.includes('-p 4007:5000'));

  const buildScript = await readFile(
    new URL('../docker/docker-build.sh', import.meta.url),
    'utf8',
  );
  assert.ok(buildScript.includes('--build-arg NEXT_PUBLIC_BACKEND_URL='));
  assert.ok(buildScript.includes('${NEXT_PUBLIC_BACKEND_URL:-http://localhost:4007/api}'));
});

test('render image uses the repository pnpm version', async () => {
  const dockerfile = await readFile(
    new URL('../docker/Containerfile.render', import.meta.url),
    'utf8',
  );
  assert.ok(dockerfile.includes('pnpm@10.34.4'));
});
