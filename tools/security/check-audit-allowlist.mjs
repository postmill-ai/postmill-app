#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

export const AUDIT_ALLOWLIST = [
  {
    url: 'https://github.com/advisories/GHSA-mrhx-c7xc-m3w5',
    paths: [
      '@copilotkit/runtime',
      '@copilotkit/react-core',
      '@atproto/api',
      'puppeteer',
      '@neynar/react',
    ],
  },
  {
    url: 'https://github.com/advisories/GHSA-xcx6-jx8p-x3h5',
    paths: ['@microsoft/agents-hosting'],
  },
  {
    url: 'https://github.com/advisories/GHSA-x8rm-f576-gq67',
    paths: ['@copilotkit/runtime'],
  },
  {
    url: 'https://github.com/advisories/GHSA-42h4-gpjh-8xhf',
    paths: [
      '@langchain/community',
      '@langchain/classic',
      '@reaatech/hybrid-rag-ingestion',
      'html-to-text',
      'node-html-parser',
      'svgo',
    ],
  },
  {
    url: 'https://github.com/advisories/GHSA-67qx-9g9r-35qr',
    paths: [
      '@langchain/community',
      '@langchain/classic',
      '@reaatech/hybrid-rag-ingestion',
      'html-to-text',
      'node-html-parser',
      'svgo',
    ],
  },
];

const auditPaths = (advisory) => [
  ...new Set(
    (advisory.findings || []).flatMap((finding) => finding.paths || []),
  ),
];

const loadPnpmWhy = async (module) => {
  const { stdout } = await execFileAsync(
    'pnpm',
    ['why', '-r', module, '--json'],
    { cwd: REPO_ROOT, maxBuffer: 32 * 1024 * 1024 },
  );
  return JSON.parse(stdout);
};

export const dependencyRoutes = (why, module, versions) => {
  const routes = new Set();
  const visit = (node, parents, seen) => {
    if (!node || typeof node.name !== 'string' || seen.has(node)) return;
    const chain = [...parents, node.name];
    const dependents = Array.isArray(node.dependents) ? node.dependents : [];
    if (dependents.length === 0) {
      if (!node.deduped) routes.add(chain.reverse().join('>'));
      return;
    }
    const nextSeen = new Set(seen).add(node);
    for (const dependent of dependents) {
      visit(dependent, chain, nextSeen);
    }
  };

  for (const root of Array.isArray(why) ? why : []) {
    if (root?.name === module && versions.has(root.version)) {
      visit(root, [], new Set());
    }
  }
  return [...routes].sort();
};

const failure = (advisory, paths) => ({
  module: advisory.module_name,
  severity: advisory.severity,
  url: advisory.url,
  paths,
});

export const findUnreviewedAuditEntries = async (
  audit,
  allowlist = AUDIT_ALLOWLIST,
  whyLoader = loadPnpmWhy,
) => {
  const reviewedPaths = new Map(
    allowlist.map((entry) => [entry.url, new Set(entry.paths)]),
  );
  const whyCache = new Map();
  const results = [];

  for (const advisory of Object.values(audit.advisories || {})) {
    const reviewed = reviewedPaths.get(advisory.url);
    if (!reviewed) {
      results.push(failure(advisory, auditPaths(advisory)));
      continue;
    }

    const versions = new Set(
      (advisory.findings || []).map((finding) => finding.version).filter(Boolean),
    );
    if (versions.size === 0) {
      results.push(
        failure(advisory, [
          `NO_AUDIT_FINDINGS: cannot resolve reviewed paths for ${advisory.module_name}`,
        ]),
      );
      continue;
    }

    let why;
    try {
      if (!whyCache.has(advisory.module_name)) {
        whyCache.set(advisory.module_name, await whyLoader(advisory.module_name));
      }
      why = whyCache.get(advisory.module_name);
    } catch (error) {
      results.push(
        failure(advisory, [
          `PNPM_WHY_FAILED: ${advisory.module_name}: ${error.message}`,
        ]),
      );
      continue;
    }

    const routes = dependencyRoutes(why, advisory.module_name, versions);
    if (routes.length === 0) {
      results.push(
        failure(advisory, [
          `NO_LOCKFILE_PATHS: pnpm why found no routes to ${advisory.module_name}@${[...versions].join(',')}`,
        ]),
      );
      continue;
    }
    const unreviewed = routes.filter(
      (route) => !route.split('>').some((part) => reviewed.has(part)),
    );
    if (unreviewed.length) results.push(failure(advisory, unreviewed));
  }
  return results;
};

const main = async () => {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const result = await findUnreviewedAuditEntries(JSON.parse(input));
  if (result.length) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write('[]\n');
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
