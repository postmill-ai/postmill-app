import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const SHARED_PATHS = new Set([
  '.dockerignore',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.github/workflows/docker.yml',
  'tools/docker-image-plan.mjs',
]);

const IMAGES = [
  {
    name: 'production',
    file: 'Dockerfile',
    smoke: true,
    paths: ['Dockerfile', 'docker/entrypoint.sh', 'docker/nginx.prod.conf'],
  },
  {
    name: 'development',
    file: 'docker/Dockerfile.dev',
    smoke: false,
    paths: ['docker/Dockerfile.dev', 'docker/nginx.conf'],
  },
  {
    name: 'development-live',
    file: 'docker/Dockerfile.dev-live',
    smoke: false,
    paths: ['docker/Dockerfile.dev-live'],
  },
  {
    name: 'render',
    file: 'docker/Containerfile.render',
    smoke: false,
    paths: ['docker/Containerfile.render'],
  },
];

export const imagePlan = (changedFiles) =>
  IMAGES.filter((image) =>
    changedFiles.some(
      (file) => SHARED_PATHS.has(file) || image.paths.includes(file),
    ),
  ).map(({ name, file, smoke }) => ({ name, file, smoke }));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const contents = await readFile(process.argv[2], 'utf8');
  const changedFiles = contents.split('\n').filter(Boolean);
  console.log(JSON.stringify({ include: imagePlan(changedFiles) }));
}
