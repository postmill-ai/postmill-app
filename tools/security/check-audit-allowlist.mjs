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
const withSuffixPackages = (prefixes, suffixPackages) =>
  Object.fromEntries(prefixes.map((prefix) => [prefix, suffixPackages]));
const COPILOTKIT_TEAMS_ROUTE =
  '@copilotkit/runtime>@copilotkit/channels-intelligence>@copilotkit/channels-teams>@microsoft/agents-hosting';
const MASTRA_ZOD_SUFFIX_PACKAGES = [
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
  '@copilotkit/channels-core',
  '@copilotkit/channels-intelligence',
  '@copilotkit/channels-slack',
  '@copilotkit/channels-teams',
  '@copilotkit/channels-ui',
  '@copilotkit/core',
  '@copilotkit/runtime',
  '@copilotkit/shared',
  '@langchain/community',
  '@mastra/client-js',
  '@mastra/core',
  '@mastra/schema-compat',
  '@microsoft/agents-activity',
  '@microsoft/agents-hosting',
  '@microsoft/agents-telemetry',
  '@modelcontextprotocol/sdk',
  'ai',
  'chromium-bidi',
  'puppeteer',
  'puppeteer-core',
  'zod',
  'zod-from-json-schema',
  'zod-to-json-schema',
];
const ATPROTO_ZOD_SUFFIX_PACKAGES = [
  '@atproto/common-web',
  '@atproto/lexicon',
  '@atproto/xrpc',
  'zod',
];
const PUPPETEER_ZOD_SUFFIX_PACKAGES = [
  'chromium-bidi',
  'puppeteer-core',
  'zod',
];
const BACKEND_COPILOTKIT_ZOD_SUFFIX_PACKAGES = [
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
  '@copilotkit/channels-core',
  '@copilotkit/channels-intelligence',
  '@copilotkit/channels-slack',
  '@copilotkit/channels-teams',
  '@copilotkit/channels-ui',
  '@copilotkit/core',
  '@copilotkit/shared',
  '@langchain/community',
  '@microsoft/agents-activity',
  '@microsoft/agents-hosting',
  '@microsoft/agents-telemetry',
  '@modelcontextprotocol/sdk',
  'ai',
  'chromium-bidi',
  'puppeteer',
  'puppeteer-core',
  'zod',
  'zod-to-json-schema',
];
const FRONTEND_COPILOTKIT_CORE_ZOD_SUFFIX_PACKAGES = [
  '@a2ui/web_core',
  '@ag-ui/client',
  '@ag-ui/core',
  '@ag-ui/encoder',
  '@ag-ui/proto',
  '@copilotkit/a2ui-renderer',
  '@copilotkit/core',
  '@copilotkit/runtime-client-gql',
  '@copilotkit/shared',
  '@copilotkit/web-inspector',
  'zod',
  'zod-to-json-schema',
];
const COPILOTKIT_SHARED_ZOD_SUFFIX_PACKAGES = [
  '@ag-ui/client',
  '@ag-ui/core',
  '@ag-ui/encoder',
  '@ag-ui/proto',
  'zod',
  'zod-to-json-schema',
];
const NEYNAR_ZOD_SUFFIX_PACKAGES = [
  '@farcaster/miniapp-core',
  '@farcaster/miniapp-sdk',
  '@farcaster/quick-auth',
  'abitype',
  'ox',
  'zod',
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
const LANGCHAIN_DOMUTILS_PREFIXES = [
  ...throughNestjsLibraries(
    '@ag-ui/mastra>@copilotkit/runtime>@langchain/community',
  ),
  ...throughNestjsLibraries('@langchain/community'),
  'postmill-backend>@copilotkit/runtime>@langchain/community',
];
const RAG_DOMUTILS_PREFIXES = [
  ...throughNestjsLibraries('@reaatech/hybrid-rag-ingestion'),
  ...throughNestjsLibraries(
    '@reaatech/hybrid-rag-retrieval>@reaatech/hybrid-rag-ingestion',
  ),
];
const EMAIL_DOMUTILS_PREFIXES = [
  ...throughNestjsLibraries('resend>@react-email/render>html-to-text'),
  '@postmill-ai/provider-resend>resend>@react-email/render>html-to-text',
  'postmill-backend>@postmill-ai/provider-resend>resend>@react-email/render>html-to-text',
];
const DOMUTILS_ROUTE_SUFFIXES = {
  ...withSuffixPackages(
    LANGCHAIN_DOMUTILS_PREFIXES,
    DOMUTILS_SUFFIX_PACKAGES,
  ),
  ...withSuffixPackages(RAG_DOMUTILS_PREFIXES, [
    'cheerio',
    'cheerio-select',
    'css-select',
    'domutils',
    'htmlparser2',
  ]),
  ...withSuffixPackages(EMAIL_DOMUTILS_PREFIXES, [
    'domutils',
    'htmlparser2',
  ]),
  'postmill-extension>@crxjs/vite-plugin>node-html-parser': [
    'css-select',
    'domutils',
  ],
  'postmill-frontend>@svgr/webpack>@svgr/plugin-svgo>svgo': [
    'css-select',
    'domutils',
  ],
};

export const AUDIT_ALLOWLIST = [
  {
    url: 'https://github.com/advisories/GHSA-mrhx-c7xc-m3w5',
    routeSuffixes: {
      ...withSuffixPackages(
        throughNestjsLibraries('@ag-ui/mastra'),
        MASTRA_ZOD_SUFFIX_PACKAGES,
      ),
      ...withSuffixPackages(
        throughNestjsLibraries('@atproto/api'),
        ATPROTO_ZOD_SUFFIX_PACKAGES,
      ),
      ...withSuffixPackages(
        [
          ...throughNestjsLibraries('@langchain/community>puppeteer'),
          ...throughNestjsLibraries('puppeteer'),
        ],
        PUPPETEER_ZOD_SUFFIX_PACKAGES,
      ),
      'postmill-backend>@copilotkit/runtime':
        BACKEND_COPILOTKIT_ZOD_SUFFIX_PACKAGES,
      ...withSuffixPackages(
        [
          'postmill-frontend>@copilotkit/react-core',
          'postmill-frontend>@copilotkit/react-textarea>@copilotkit/react-core',
          'postmill-frontend>@copilotkit/react-ui>@copilotkit/react-core',
        ],
        FRONTEND_COPILOTKIT_CORE_ZOD_SUFFIX_PACKAGES,
      ),
      ...withSuffixPackages(
        [
          'postmill-frontend>@copilotkit/react-textarea>@copilotkit/runtime-client-gql>@copilotkit/shared',
          'postmill-frontend>@copilotkit/react-textarea>@copilotkit/shared',
          'postmill-frontend>@copilotkit/react-ui>@copilotkit/runtime-client-gql>@copilotkit/shared',
          'postmill-frontend>@copilotkit/react-ui>@copilotkit/shared',
        ],
        COPILOTKIT_SHARED_ZOD_SUFFIX_PACKAGES,
      ),
      'postmill-frontend>@neynar/react': NEYNAR_ZOD_SUFFIX_PACKAGES,
    },
  },
  {
    url: 'https://github.com/advisories/GHSA-xcx6-jx8p-x3h5',
    routeSuffixes: withSuffixPackages(
      [
        ...throughNestjsLibraries(`@ag-ui/mastra>${COPILOTKIT_TEAMS_ROUTE}`),
        `postmill-backend>${COPILOTKIT_TEAMS_ROUTE}`,
      ],
      ['@azure/msal-node'],
    ),
  },
  {
    url: 'https://github.com/advisories/GHSA-x8rm-f576-gq67',
    routeSuffixes: withSuffixPackages(
      [
        ...throughNestjsLibraries('@ag-ui/mastra>@copilotkit/runtime'),
        'postmill-backend>@copilotkit/runtime',
      ],
      ['graphql-scalars', 'type-graphql'],
    ),
  },
  {
    url: 'https://github.com/advisories/GHSA-42h4-gpjh-8xhf',
    routeSuffixes: DOMUTILS_ROUTE_SUFFIXES,
  },
  {
    url: 'https://github.com/advisories/GHSA-67qx-9g9r-35qr',
    routeSuffixes: DOMUTILS_ROUTE_SUFFIXES,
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
  // A nested prefix has its own more specific reviewed suffix family.
  const prefix = [...reviewed.keys()]
    .filter(
      (candidate) => route === candidate || route.startsWith(`${candidate}>`),
    )
    .sort((left, right) => right.length - left.length)[0];
  if (!prefix || route === prefix) return false;
  const suffixPackages = reviewed.get(prefix);
  return route
    .slice(prefix.length + 1)
    .split('>')
    .every((part) => suffixPackages.has(part));
};

export const findUnreviewedAuditEntries = async (
  audit,
  allowlist = AUDIT_ALLOWLIST,
  whyLoader = loadPnpmWhy,
) => {
  const reviewedPaths = new Map(
    allowlist.map((entry) => [
      entry.url,
      new Map(
        Object.entries(entry.routeSuffixes).map(([prefix, packages]) => [
          prefix,
          new Set(packages),
        ]),
      ),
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
