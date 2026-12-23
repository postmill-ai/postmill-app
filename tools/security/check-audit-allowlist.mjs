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
    entryPoints: {
      '@copilotkit/runtime': ['postmill-backend', '@ag-ui/mastra'],
      '@copilotkit/react-core': [
        'postmill-frontend',
        '@copilotkit/react-textarea',
        '@copilotkit/react-ui',
      ],
      '@copilotkit/shared': [
        '@copilotkit/channels-core',
        '@copilotkit/channels-slack',
        '@copilotkit/channels-teams',
        '@copilotkit/channels-ui',
        '@copilotkit/core',
        '@copilotkit/react-core',
        '@copilotkit/react-textarea',
        '@copilotkit/react-ui',
        '@copilotkit/runtime-client-gql',
        '@copilotkit/runtime',
        '@copilotkit/web-inspector',
      ],
      '@ag-ui/mastra': ['@postmill-ai/nestjs-libraries'],
      '@atproto/api': ['@postmill-ai/nestjs-libraries'],
      puppeteer: ['@postmill-ai/nestjs-libraries', '@langchain/community'],
      '@neynar/react': ['postmill-frontend'],
    },
  },
  {
    url: 'https://github.com/advisories/GHSA-xcx6-jx8p-x3h5',
    entryPoints: {
      '@microsoft/agents-hosting': ['@copilotkit/channels-teams'],
    },
  },
  {
    url: 'https://github.com/advisories/GHSA-x8rm-f576-gq67',
    entryPoints: {
      '@copilotkit/runtime': ['postmill-backend', '@ag-ui/mastra'],
    },
  },
  {
    url: 'https://github.com/advisories/GHSA-42h4-gpjh-8xhf',
    entryPoints: {
      '@langchain/community': [
        '@copilotkit/runtime',
        '@postmill-ai/nestjs-libraries',
      ],
      '@langchain/classic': ['@langchain/community'],
      '@reaatech/hybrid-rag-ingestion': [
        '@postmill-ai/nestjs-libraries',
        '@reaatech/hybrid-rag-retrieval',
      ],
      'html-to-text': ['@langchain/community', '@react-email/render'],
      'node-html-parser': ['@crxjs/vite-plugin'],
      svgo: ['@svgr/plugin-svgo'],
    },
  },
  {
    url: 'https://github.com/advisories/GHSA-67qx-9g9r-35qr',
    entryPoints: {
      '@langchain/community': [
        '@copilotkit/runtime',
        '@postmill-ai/nestjs-libraries',
      ],
      '@langchain/classic': ['@langchain/community'],
      '@reaatech/hybrid-rag-ingestion': [
        '@postmill-ai/nestjs-libraries',
        '@reaatech/hybrid-rag-retrieval',
      ],
      'html-to-text': ['@langchain/community', '@react-email/render'],
      'node-html-parser': ['@crxjs/vite-plugin'],
      svgo: ['@svgr/plugin-svgo'],
    },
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

const UNRESOLVED_DEDUPED = '__UNRESOLVED_DEDUPED__';
const nodeKey = (node) =>
  JSON.stringify([node.name, node.version, node.peersSuffixHash || '']);

const routesForRoot = (root) => {
  const expanded = new Map();
  const indexed = new Set();
  const index = (node) => {
    if (!node || indexed.has(node)) return;
    indexed.add(node);
    const key = nodeKey(node);
    if (!expanded.has(key) && !node.deduped && node.dependents?.length) {
      expanded.set(key, node);
    }
    for (const dependent of node.dependents || []) index(dependent);
  };
  index(root);

  const memo = new Map();
  const visit = (node, seen) => {
    if (!node || typeof node.name !== 'string') return [];
    const key = nodeKey(node);
    if (seen.has(key)) return [];
    if (node.deduped) {
      const twin = expanded.get(key);
      if (!twin || twin === node) return [[node.name, UNRESOLVED_DEDUPED]];
      return visit(twin, seen);
    }
    if (memo.has(node)) return memo.get(node);
    const nextSeen = new Set(seen).add(key);
    const dependents = Array.isArray(node.dependents) ? node.dependents : [];
    const routes = dependents.length
      ? dependents.flatMap((dependent) =>
          visit(dependent, nextSeen).map((route) => [node.name, ...route]),
        )
      : [[node.name]];
    memo.set(node, routes);
    return routes;
  };
  return visit(root, new Set());
};

export const dependencyRoutes = (why, module, versions) => {
  const routes = new Set();
  for (const root of Array.isArray(why) ? why : []) {
    if (root?.name !== module || !versions.has(root.version)) continue;
    for (const route of routesForRoot(root)) {
      routes.add(route.reverse().join('>'));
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

const isReviewedRoute = (route, entryPoints) => {
  const parts = route.split('>');
  const entryIndex = parts.findIndex((part) => entryPoints.has(part));
  return (
    entryIndex > 0 &&
    entryPoints.get(parts[entryIndex]).includes(parts[entryIndex - 1])
  );
};

export const findUnreviewedAuditEntries = async (
  audit,
  allowlist = AUDIT_ALLOWLIST,
  whyLoader = loadPnpmWhy,
) => {
  const reviewedPaths = new Map(
    allowlist.map((entry) => [
      entry.url,
      new Map(Object.entries(entry.entryPoints)),
    ]),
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

    for (const version of versions) {
      const routes = dependencyRoutes(
        why,
        advisory.module_name,
        new Set([version]),
      );
      if (routes.length === 0) {
        results.push(
          failure(advisory, [
            `NO_LOCKFILE_PATHS: pnpm why found no routes to ${advisory.module_name}@${version}`,
          ]),
        );
        continue;
      }
      const unreviewed = routes.filter(
        (route) =>
          route.includes(UNRESOLVED_DEDUPED) ||
          !isReviewedRoute(route, reviewed),
      );
      if (unreviewed.length) results.push(failure(advisory, unreviewed));
    }
  }
  return results;
};

const main = async () => {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const audit = JSON.parse(input);
  if (
    !audit ||
    typeof audit.advisories !== 'object' ||
    Array.isArray(audit.advisories)
  ) {
    throw new Error('pnpm audit output is missing an advisories object');
  }
  const result = await findUnreviewedAuditEntries(audit);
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
