#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const NESTJS_LIBRARY_ROUTES = [
  '@postmill-ai/nestjs-libraries',
  '@postmill-ai/provider-generic>@postmill-ai/nestjs-libraries',
  '@postmill-ai/provider-github>@postmill-ai/nestjs-libraries',
  'postmill-backend>@postmill-ai/nestjs-libraries',
  'postmill-backend>@postmill-ai/provider-generic>@postmill-ai/nestjs-libraries',
  'postmill-backend>@postmill-ai/provider-github>@postmill-ai/nestjs-libraries',
  'postmill-command>@postmill-ai/nestjs-libraries',
];
const throughNestjsLibraries = (suffix) =>
  NESTJS_LIBRARY_ROUTES.map((route) => `${route}>${suffix}`);
const COPILOTKIT_TEAMS_ROUTE =
  '@copilotkit/runtime>@copilotkit/channels-intelligence>@copilotkit/channels-teams>@microsoft/agents-hosting';
const ZOD_SUFFIX_PACKAGES = [
  '@a2ui/web_core',
  '@ag-ui/a2ui-middleware',
  '@ag-ui/client',
  '@ag-ui/core',
  '@ag-ui/encoder',
  '@ag-ui/langgraph',
  '@ag-ui/mcp-apps-middleware',
  '@ag-ui/mcp-middleware',
  '@ag-ui/proto',
  '@ai-sdk/anthropic',
  '@ai-sdk/gateway',
  '@ai-sdk/google',
  '@ai-sdk/google-vertex',
  '@ai-sdk/mcp',
  '@ai-sdk/openai',
  '@ai-sdk/openai-compatible',
  '@ai-sdk/provider-utils',
  '@ai-sdk/ui-utils',
  '@atproto/common-web',
  '@atproto/lexicon',
  '@atproto/xrpc',
  '@copilotkit/a2ui-renderer',
  '@copilotkit/channels-core',
  '@copilotkit/channels-intelligence',
  '@copilotkit/channels-slack',
  '@copilotkit/channels-teams',
  '@copilotkit/channels-ui',
  '@copilotkit/core',
  '@copilotkit/runtime',
  '@copilotkit/runtime-client-gql',
  '@copilotkit/shared',
  '@copilotkit/web-inspector',
  '@farcaster/miniapp-core',
  '@farcaster/miniapp-sdk',
  '@farcaster/quick-auth',
  '@langchain/community',
  '@mastra/client-js',
  '@mastra/core',
  '@mastra/schema-compat',
  '@microsoft/agents-activity',
  '@microsoft/agents-hosting',
  '@microsoft/agents-telemetry',
  '@modelcontextprotocol/sdk',
  'abitype',
  'ai',
  'chromium-bidi',
  'ox',
  'puppeteer',
  'puppeteer-core',
  'zod',
  'zod-from-json-schema',
  'zod-to-json-schema',
];
const DOMUTILS_SUFFIX_PACKAGES = [
  '@langchain/classic',
  'cheerio',
  'cheerio-select',
  'css-select',
  'domutils',
  'html-to-text',
  'htmlparser2',
];
const DOMUTILS_ROUTE_PREFIXES = [
  ...throughNestjsLibraries(
    '@ag-ui/mastra>@copilotkit/runtime>@langchain/community',
  ),
  ...throughNestjsLibraries('@langchain/community'),
  ...throughNestjsLibraries('@reaatech/hybrid-rag-ingestion'),
  ...throughNestjsLibraries(
    '@reaatech/hybrid-rag-retrieval>@reaatech/hybrid-rag-ingestion',
  ),
  ...throughNestjsLibraries('resend>@react-email/render>html-to-text'),
  'postmill-backend>@copilotkit/runtime>@langchain/community',
  '@postmill-ai/provider-resend>resend>@react-email/render>html-to-text',
  'postmill-backend>@postmill-ai/provider-resend>resend>@react-email/render>html-to-text',
  'postmill-extension>@crxjs/vite-plugin>node-html-parser',
  'postmill-frontend>@svgr/webpack>@svgr/plugin-svgo>svgo',
];

export const AUDIT_ALLOWLIST = [
  {
    url: 'https://github.com/advisories/GHSA-mrhx-c7xc-m3w5',
    suffixPackages: ZOD_SUFFIX_PACKAGES,
    routePrefixes: [
      ...throughNestjsLibraries('@ag-ui/mastra'),
      ...throughNestjsLibraries('@atproto/api'),
      ...throughNestjsLibraries('@langchain/community>puppeteer'),
      ...throughNestjsLibraries('puppeteer'),
      'postmill-backend>@copilotkit/runtime',
      'postmill-frontend>@copilotkit/react-core',
      'postmill-frontend>@copilotkit/react-textarea>@copilotkit/react-core',
      'postmill-frontend>@copilotkit/react-textarea>@copilotkit/runtime-client-gql>@copilotkit/shared',
      'postmill-frontend>@copilotkit/react-textarea>@copilotkit/shared',
      'postmill-frontend>@copilotkit/react-ui>@copilotkit/react-core',
      'postmill-frontend>@copilotkit/react-ui>@copilotkit/runtime-client-gql>@copilotkit/shared',
      'postmill-frontend>@copilotkit/react-ui>@copilotkit/shared',
      'postmill-frontend>@neynar/react',
    ],
  },
  {
    url: 'https://github.com/advisories/GHSA-xcx6-jx8p-x3h5',
    suffixPackages: ['@azure/msal-node'],
    routePrefixes: [
      ...throughNestjsLibraries(`@ag-ui/mastra>${COPILOTKIT_TEAMS_ROUTE}`),
      `postmill-backend>${COPILOTKIT_TEAMS_ROUTE}`,
    ],
  },
  {
    url: 'https://github.com/advisories/GHSA-x8rm-f576-gq67',
    suffixPackages: ['graphql-scalars', 'type-graphql'],
    routePrefixes: [
      ...throughNestjsLibraries('@ag-ui/mastra>@copilotkit/runtime'),
      'postmill-backend>@copilotkit/runtime',
    ],
  },
  {
    url: 'https://github.com/advisories/GHSA-42h4-gpjh-8xhf',
    suffixPackages: DOMUTILS_SUFFIX_PACKAGES,
    routePrefixes: DOMUTILS_ROUTE_PREFIXES,
  },
  {
    url: 'https://github.com/advisories/GHSA-67qx-9g9r-35qr',
    suffixPackages: DOMUTILS_SUFFIX_PACKAGES,
    routePrefixes: DOMUTILS_ROUTE_PREFIXES,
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
    if (!node || typeof node.name !== 'string') {
      return { routes: [], cycleCut: false };
    }
    const key = nodeKey(node);
    if (seen.has(key)) return { routes: [], cycleCut: true };
    if (node.deduped) {
      const twin = expanded.get(key);
      if (!twin || twin === node) {
        return {
          routes: [[node.name, UNRESOLVED_DEDUPED]],
          cycleCut: false,
        };
      }
      return visit(twin, seen);
    }
    if (memo.has(node)) {
      return { routes: memo.get(node), cycleCut: false };
    }
    const nextSeen = new Set(seen).add(key);
    const dependents = Array.isArray(node.dependents) ? node.dependents : [];
    let cycleCut = false;
    const routes = dependents.length
      ? dependents.flatMap((dependent) => {
          const result = visit(dependent, nextSeen);
          cycleCut ||= result.cycleCut;
          return result.routes.map((route) => [node.name, ...route]);
        })
      : [[node.name]];
    // Cycle-cut results depend on the current ancestry, so cache only complete walks.
    if (!cycleCut) memo.set(node, routes);
    return { routes, cycleCut };
  };
  return visit(root, new Set()).routes;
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

const isReviewedRoute = (route, reviewed) => {
  const prefix = reviewed.routePrefixes.find(
    (candidate) => route === candidate || route.startsWith(`${candidate}>`),
  );
  if (!prefix || route === prefix) return false;
  return route
    .slice(prefix.length + 1)
    .split('>')
    .every((part) => reviewed.suffixPackages.has(part));
};

export const findUnreviewedAuditEntries = async (
  audit,
  allowlist = AUDIT_ALLOWLIST,
  whyLoader = loadPnpmWhy,
) => {
  const reviewedPaths = new Map(
    allowlist.map((entry) => [
      entry.url,
      {
        routePrefixes: entry.routePrefixes,
        suffixPackages: new Set(entry.suffixPackages),
      },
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
