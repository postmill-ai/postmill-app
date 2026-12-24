import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const FILES = [
  'tools/check-lockfile-policy.mjs',
  'tools/lockfile-yaml.mjs',
  'tools/check-vendored-lockfile-sync.mjs',
];
const REPOSITORIES = ['postmill-ai/postmill-app', 'postmill-ai/postmill-templates'];

export async function checkVendoredLockfileSync({
  upstreamRepository,
  requestedRef = process.env.VENDORED_LOCKFILE_SYNC_REF || process.env.GITHUB_HEAD_REF,
  execFile = execFileSync,
  readLocalFile = readFile,
  log = console.log,
  error = console.error,
}) {
  if (!REPOSITORIES.includes(upstreamRepository)) {
    throw new Error(
      'Usage: node tools/check-vendored-lockfile-sync.mjs postmill-ai/postmill-app|postmill-ai/postmill-templates',
    );
  }

  const refs = [...new Set([requestedRef, 'main'].filter(Boolean))];
  const missingByRef = new Map();

  const readUpstreamRepository = () => {
    try {
      execFile('gh', ['api', `repos/${upstreamRepository}`], {
        encoding: 'buffer',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      const status = error.stderr?.toString().match(/HTTP (\d{3})/)?.[1];
      if (status === '404') {
        throw new Error(
          `Cannot access ${upstreamRepository}: HTTP 404. Check that GH_TOKEN / VENDORED_LOCKFILE_SYNC_TOKEN can read the repository.`,
        );
      }
      throw new Error(
        `Failed to access ${upstreamRepository}${status ? `: HTTP ${status}` : ''}`,
      );
    }
  };

  readUpstreamRepository();

  const readUpstreamFiles = async (ref) => {
    const files = FILES.map((file) => {
      try {
        return execFile(
          'gh',
          [
            'api',
            `repos/${upstreamRepository}/contents/${file}?ref=${encodeURIComponent(ref)}`,
            '-H',
            'Accept: application/vnd.github.raw+json',
          ],
          { encoding: 'buffer', stdio: ['ignore', 'pipe', 'pipe'] },
        );
      } catch (error) {
        const stderr = error.stderr?.toString() || '';
        if (stderr.includes('HTTP 404')) return null;
        const status = stderr.match(/HTTP (\d{3})/)?.[1];
        throw new Error(
          `Failed to read ${upstreamRepository}/${ref}/${file}${status ? `: HTTP ${status}` : ''}`,
        );
      }
    });
    const missing = FILES.filter((_, index) => !files[index]);
    if (missing.length) missingByRef.set(ref, missing);
    return files.every(Boolean) ? files : null;
  };

  let upstreamRef;
  let upstreamFiles;
  for (const ref of refs) {
    const candidate = await readUpstreamFiles(ref);
    if (candidate) {
      upstreamRef = ref;
      upstreamFiles = candidate;
      break;
    }
  }

  if (!upstreamFiles) {
    const missing = refs
      .map((ref) => {
        const missingFiles = missingByRef.get(ref) ?? [];
        const detail = missingFiles.length === FILES.length
          ? 'ref not found or has none of the files'
          : missingFiles.join(', ') || 'none';
        return `${ref}: ${detail}`;
      })
      .join('; ');
    throw new Error(
      `Could not find the vendored lockfile tools in ${upstreamRepository}; missing by ref: ${missing}`,
    );
  }

  let matched = true;
  for (const [index, file] of FILES.entries()) {
    const local = await readLocalFile(file);
    if (!local.equals(upstreamFiles[index])) {
      error(
        `${file} differs from ${upstreamRepository}/${upstreamRef}. Port every change to both repositories and open both pull requests on the same branch name.`,
      );
      matched = false;
      continue;
    }
    log(`${file} matches ${upstreamRepository}/${upstreamRef}`);
  }
  return matched;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const matched = await checkVendoredLockfileSync({ upstreamRepository: process.argv[2] });
  if (!matched) process.exitCode = 1;
}
