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
const withRouteEdges = (prefixes, routeEdges) =>
  Object.fromEntries(prefixes.map((prefix) => [prefix, routeEdges]));
const COPILOTKIT_TEAMS_ROUTE =
  '@copilotkit/runtime>@copilotkit/channels-intelligence>@copilotkit/channels-teams>@microsoft/agents-hosting';
const COPILOTKIT_ZOD_EDGES = {
  '@ag-ui/a2ui-middleware': ['@ag-ui/client'],
  '@ag-ui/client': ['@ag-ui/core', '@ag-ui/encoder', '@ag-ui/proto', 'zod'],
  '@ag-ui/core': ['zod'],
  '@ag-ui/encoder': ['@ag-ui/core', '@ag-ui/proto'],
  '@ag-ui/langgraph': ['@ag-ui/client', '@ag-ui/core'],
  '@ag-ui/mcp-apps-middleware': ['@ag-ui/client', '@modelcontextprotocol/sdk'],
  '@ag-ui/mcp-middleware': ['@ag-ui/client', '@modelcontextprotocol/sdk'],
  '@ag-ui/proto': ['@ag-ui/core'],
  '@ai-sdk/anthropic': ['@ai-sdk/provider-utils', 'zod'],
  '@ai-sdk/gateway': ['@ai-sdk/provider-utils', 'zod'],
  '@ai-sdk/google': ['@ai-sdk/provider-utils', 'zod'],
  '@ai-sdk/google-vertex': [
    '@ai-sdk/anthropic',
    '@ai-sdk/google',
    '@ai-sdk/openai-compatible',
    '@ai-sdk/provider-utils',
    'zod',
  ],
  '@ai-sdk/mcp': ['@ai-sdk/provider-utils', 'zod'],
  '@ai-sdk/openai': ['@ai-sdk/provider-utils', 'zod'],
  '@ai-sdk/openai-compatible': ['@ai-sdk/provider-utils', 'zod'],
  '@ai-sdk/provider-utils': ['zod'],
  '@copilotkit/channels-core': [
    '@ag-ui/client',
    '@ag-ui/core',
    '@copilotkit/channels-ui',
    '@copilotkit/core',
    '@copilotkit/shared',
    'zod-to-json-schema',
  ],
  '@copilotkit/channels-intelligence': [
    '@ag-ui/client',
    '@copilotkit/channels-core',
    '@copilotkit/channels-slack',
    '@copilotkit/channels-teams',
    '@copilotkit/channels-ui',
  ],
  '@copilotkit/channels-slack': [
    '@ag-ui/client',
    '@ag-ui/core',
    '@copilotkit/channels-core',
    '@copilotkit/channels-ui',
    '@copilotkit/core',
    '@copilotkit/shared',
    'zod',
    'zod-to-json-schema',
  ],
  '@copilotkit/channels-teams': [
    '@ag-ui/client',
    '@ag-ui/core',
    '@copilotkit/channels-core',
    '@copilotkit/channels-ui',
    '@copilotkit/core',
    '@copilotkit/shared',
    '@microsoft/agents-activity',
    '@microsoft/agents-hosting',
    'zod',
    'zod-to-json-schema',
  ],
  '@copilotkit/channels-ui': ['@copilotkit/shared'],
  '@copilotkit/core': [
    '@ag-ui/client',
    '@copilotkit/shared',
    'zod-to-json-schema',
  ],
  '@copilotkit/runtime': [
    '@ag-ui/a2ui-middleware',
    '@ag-ui/client',
    '@ag-ui/core',
    '@ag-ui/encoder',
    '@ag-ui/langgraph',
    '@ag-ui/mcp-apps-middleware',
    '@ag-ui/mcp-middleware',
    '@ai-sdk/anthropic',
    '@ai-sdk/google',
    '@ai-sdk/google-vertex',
    '@ai-sdk/mcp',
    '@ai-sdk/openai',
    '@copilotkit/channels-core',
    '@copilotkit/channels-intelligence',
    '@copilotkit/shared',
    '@langchain/community',
    '@modelcontextprotocol/sdk',
    'ai',
    'zod',
  ],
  '@copilotkit/shared': [
    '@ag-ui/client',
    '@ag-ui/core',
    'zod',
    'zod-to-json-schema',
  ],
  '@langchain/community': ['puppeteer'],
  '@microsoft/agents-activity': ['zod'],
  '@microsoft/agents-hosting': [
    '@microsoft/agents-activity',
    '@microsoft/agents-telemetry',
    'zod',
  ],
  '@microsoft/agents-telemetry': ['@microsoft/agents-activity'],
  '@modelcontextprotocol/sdk': ['zod', 'zod-to-json-schema'],
  ai: ['@ai-sdk/gateway', '@ai-sdk/provider-utils', 'zod'],
  'chromium-bidi': ['zod'],
  puppeteer: ['chromium-bidi', 'puppeteer-core'],
  'puppeteer-core': ['chromium-bidi'],
  'zod-to-json-schema': ['zod'],
};
const MASTRA_ZOD_EDGES = {
  ...COPILOTKIT_ZOD_EDGES,
  '@ag-ui/mastra': [
    '@ag-ui/client',
    '@ag-ui/core',
    '@ai-sdk/ui-utils',
    '@copilotkit/runtime',
    '@mastra/client-js',
    'zod',
  ],
  '@ai-sdk/ui-utils': [
    '@ai-sdk/provider-utils',
    'zod',
    'zod-to-json-schema',
  ],
  '@mastra/client-js': ['@mastra/core', '@mastra/schema-compat'],
  '@mastra/core': ['@mastra/schema-compat'],
  '@mastra/schema-compat': ['zod-from-json-schema'],
  'zod-from-json-schema': ['zod'],
};
const ATPROTO_ZOD_EDGES = {
  '@atproto/api': [
    '@atproto/common-web',
    '@atproto/lexicon',
    '@atproto/xrpc',
    'zod',
  ],
  '@atproto/common-web': ['zod'],
  '@atproto/lexicon': ['@atproto/common-web', 'zod'],
  '@atproto/xrpc': ['@atproto/lexicon', 'zod'],
};
const PUPPETEER_ZOD_EDGES = {
  'chromium-bidi': ['zod'],
  puppeteer: ['chromium-bidi', 'puppeteer-core'],
  'puppeteer-core': ['chromium-bidi'],
};
const FRONTEND_COPILOTKIT_CORE_ZOD_EDGES = {
  '@a2ui/web_core': ['zod', 'zod-to-json-schema'],
  '@ag-ui/client': ['@ag-ui/core', '@ag-ui/encoder', '@ag-ui/proto', 'zod'],
  '@ag-ui/core': ['zod'],
  '@ag-ui/encoder': ['@ag-ui/core', '@ag-ui/proto'],
  '@ag-ui/proto': ['@ag-ui/core'],
  '@copilotkit/a2ui-renderer': [
    '@a2ui/web_core',
    'zod',
    'zod-to-json-schema',
  ],
  '@copilotkit/core': ['@ag-ui/client', '@copilotkit/shared'],
  '@copilotkit/react-core': [
    '@ag-ui/client',
    '@ag-ui/core',
    '@copilotkit/a2ui-renderer',
    '@copilotkit/core',
    '@copilotkit/runtime-client-gql',
    '@copilotkit/shared',
    '@copilotkit/web-inspector',
  ],
  '@copilotkit/runtime-client-gql': ['@copilotkit/shared'],
  '@copilotkit/shared': [
    '@ag-ui/client',
    '@ag-ui/core',
    'zod',
    'zod-to-json-schema',
  ],
  '@copilotkit/web-inspector': [
    '@ag-ui/client',
    '@copilotkit/core',
    '@copilotkit/shared',
  ],
  'zod-to-json-schema': ['zod'],
};
const COPILOTKIT_SHARED_ZOD_EDGES = {
  '@ag-ui/client': ['@ag-ui/core', '@ag-ui/encoder', '@ag-ui/proto', 'zod'],
  '@ag-ui/core': ['zod'],
  '@ag-ui/encoder': ['@ag-ui/core', '@ag-ui/proto'],
  '@ag-ui/proto': ['@ag-ui/core'],
  '@copilotkit/shared': [
    '@ag-ui/client',
    '@ag-ui/core',
    'zod',
    'zod-to-json-schema',
  ],
  'zod-to-json-schema': ['zod'],
};
const NEYNAR_ZOD_EDGES = {
  '@farcaster/miniapp-core': ['ox', 'zod'],
  '@farcaster/miniapp-sdk': [
    '@farcaster/miniapp-core',
    '@farcaster/quick-auth',
  ],
  '@farcaster/quick-auth': ['zod'],
  '@neynar/react': ['@farcaster/miniapp-sdk'],
  abitype: ['zod'],
  ox: ['abitype'],
};
const LANGCHAIN_DOMUTILS_EDGES = {
  '@langchain/classic': ['cheerio'],
  '@langchain/community': [
    '@langchain/classic',
    'cheerio',
    'html-to-text',
  ],
  cheerio: ['cheerio-select', 'domutils', 'htmlparser2'],
  'cheerio-select': ['css-select', 'domutils'],
  'css-select': ['domutils'],
  'html-to-text': ['htmlparser2'],
  htmlparser2: ['domutils'],
};
const RAG_DOMUTILS_EDGES = {
  '@reaatech/hybrid-rag-ingestion': ['cheerio'],
  cheerio: ['cheerio-select', 'domutils', 'htmlparser2'],
  'cheerio-select': ['css-select', 'domutils'],
  'css-select': ['domutils'],
  htmlparser2: ['domutils'],
};
const EMAIL_DOMUTILS_EDGES = {
  'html-to-text': ['htmlparser2'],
  htmlparser2: ['domutils'],
};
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
const DOMUTILS_ROUTE_EDGES = {
  ...withRouteEdges(LANGCHAIN_DOMUTILS_PREFIXES, LANGCHAIN_DOMUTILS_EDGES),
  ...withRouteEdges(RAG_DOMUTILS_PREFIXES, RAG_DOMUTILS_EDGES),
  ...withRouteEdges(EMAIL_DOMUTILS_PREFIXES, EMAIL_DOMUTILS_EDGES),
  'postmill-extension>@crxjs/vite-plugin>node-html-parser': {
    'css-select': ['domutils'],
    'node-html-parser': ['css-select'],
  },
  'postmill-frontend>@svgr/webpack>@svgr/plugin-svgo>svgo': {
    'css-select': ['domutils'],
    svgo: ['css-select'],
  },
};

export const AUDIT_ALLOWLIST = [
  {
    url: 'https://github.com/advisories/GHSA-mrhx-c7xc-m3w5',
    routeEdges: {
      ...withRouteEdges(
        throughNestjsLibraries('@ag-ui/mastra'),
        MASTRA_ZOD_EDGES,
      ),
      ...withRouteEdges(
        throughNestjsLibraries('@atproto/api'),
        ATPROTO_ZOD_EDGES,
      ),
      ...withRouteEdges(
        [
          ...throughNestjsLibraries('@langchain/community>puppeteer'),
          ...throughNestjsLibraries('puppeteer'),
        ],
        PUPPETEER_ZOD_EDGES,
      ),
      'postmill-backend>@copilotkit/runtime':
        COPILOTKIT_ZOD_EDGES,
      ...withRouteEdges(
        [
          'postmill-frontend>@copilotkit/react-core',
          'postmill-frontend>@copilotkit/react-textarea>@copilotkit/react-core',
          'postmill-frontend>@copilotkit/react-ui>@copilotkit/react-core',
        ],
        FRONTEND_COPILOTKIT_CORE_ZOD_EDGES,
      ),
      ...withRouteEdges(
        [
          'postmill-frontend>@copilotkit/react-textarea>@copilotkit/runtime-client-gql>@copilotkit/shared',
          'postmill-frontend>@copilotkit/react-textarea>@copilotkit/shared',
          'postmill-frontend>@copilotkit/react-ui>@copilotkit/runtime-client-gql>@copilotkit/shared',
          'postmill-frontend>@copilotkit/react-ui>@copilotkit/shared',
        ],
        COPILOTKIT_SHARED_ZOD_EDGES,
      ),
      'postmill-frontend>@neynar/react': NEYNAR_ZOD_EDGES,
    },
  },
  {
    url: 'https://github.com/advisories/GHSA-xcx6-jx8p-x3h5',
    routeEdges: withRouteEdges(
      [
        ...throughNestjsLibraries(`@ag-ui/mastra>${COPILOTKIT_TEAMS_ROUTE}`),
        `postmill-backend>${COPILOTKIT_TEAMS_ROUTE}`,
      ],
      { '@microsoft/agents-hosting': ['@azure/msal-node'] },
    ),
  },
  {
    url: 'https://github.com/advisories/GHSA-x8rm-f576-gq67',
    routeEdges: withRouteEdges(
      [
        ...throughNestjsLibraries('@ag-ui/mastra>@copilotkit/runtime'),
        'postmill-backend>@copilotkit/runtime',
      ],
      {
        '@copilotkit/runtime': ['graphql-scalars', 'type-graphql'],
        'type-graphql': ['graphql-scalars'],
      },
    ),
  },
  {
    url: 'https://github.com/advisories/GHSA-42h4-gpjh-8xhf',
    routeEdges: DOMUTILS_ROUTE_EDGES,
  },
  {
    url: 'https://github.com/advisories/GHSA-67qx-9g9r-35qr',
    routeEdges: DOMUTILS_ROUTE_EDGES,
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
  const edges = reviewed.get(prefix);
  let parent = prefix.split('>').at(-1);
  for (const child of route.slice(prefix.length + 1).split('>')) {
    if (!edges.get(parent)?.has(child)) return false;
    parent = child;
  }
  return true;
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
        Object.entries(entry.routeEdges).map(([prefix, edges]) => [
          prefix,
          new Map(
            Object.entries(edges).map(([parent, children]) => [
              parent,
              new Set(children),
            ]),
          ),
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
