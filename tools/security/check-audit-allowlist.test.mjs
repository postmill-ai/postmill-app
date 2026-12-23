import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import {
  AUDIT_ALLOWLIST,
  findUnreviewedAuditEntries,
} from './check-audit-allowlist.mjs';

const url = 'https://github.com/advisories/GHSA-42h4-gpjh-8xhf';
const allowlist = [
  {
    url,
    routeEdges: {
      'postmill-backend>@copilotkit/runtime>@langchain/community': {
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
      },
      'postmill-backend>@react-email/render>html-to-text': {
        'html-to-text': ['htmlparser2'],
        htmlparser2: ['domutils'],
      },
      'postmill-extension>@crxjs/vite-plugin>node-html-parser': {
        'css-select': ['domutils'],
        'node-html-parser': ['css-select'],
      },
      'postmill-frontend>@svgr/webpack>@svgr/plugin-svgo>svgo': {
        'css-select': ['domutils'],
        svgo: ['css-select'],
      },
    },
  },
];
const advisory = {
  module_name: 'domutils',
  severity: 'high',
  url,
  findings: [
    {
      version: '3.2.2',
      paths: ['apps__backend>@copilotkit/runtime>@langchain/community>cheerio>domutils'],
    },
  ],
};
const whyFixture = [
  {
    name: 'domutils',
    version: '3.2.2',
    dependents: [
      {
        name: 'cheerio',
        version: '1.2.0',
        dependents: [
          {
            name: '@langchain/community',
            version: '1.1.29',
            peersSuffixHash: 'peer-hash',
            dependents: [
              {
                name: '@copilotkit/runtime',
                version: '1.23.0',
                dependents: [
                  {
                    name: 'postmill-backend',
                    version: '1.0.0',
                    depField: 'dependencies',
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        name: 'htmlparser2',
        version: '8.0.2',
        dependents: [
          {
            name: 'html-to-text',
            version: '9.0.5',
            dependents: [
              {
                name: '@react-email/render',
                version: '2.0.0',
                dependents: [{ name: 'postmill-backend', version: '1.0.0' }],
              },
            ],
          },
        ],
      },
      {
        name: 'css-select',
        version: '5.2.2',
        dependents: [
          {
            name: 'node-html-parser',
            version: '7.1.0',
            dependents: [
              {
                name: '@crxjs/vite-plugin',
                version: '2.0.0',
                dependents: [{ name: 'postmill-extension', version: '1.0.0' }],
              },
            ],
          },
        ],
      },
    ],
  },
  {
    name: 'domutils',
    version: '4.1.0',
    dependents: [{ name: 'unreviewed-new-parent', version: '1.0.0' }],
  },
];
const audit = () => ({ advisories: { '1': structuredClone(advisory) } });
const whyLoader = async () => structuredClone(whyFixture);
const whyForRoute = (route, version) => {
  const parts = route.split('>');
  const root = { name: parts.at(-1), version, dependents: [] };
  let node = root;
  for (const name of parts.slice(0, -1).reverse()) {
    const dependent = { name, version: '1.0.0', dependents: [] };
    node.dependents.push(dependent);
    node = dependent;
  }
  return [root];
};

describe('findUnreviewedAuditEntries', () => {
  it('accepts every current route through a reviewed entry package', async () => {
    assert.deepEqual(
      await findUnreviewedAuditEntries(audit(), allowlist, whyLoader),
      [],
    );
  });

  it('rejects a LangChain suffix package under the svgo entry family', async () => {
    const route =
      'postmill-frontend>@svgr/webpack>@svgr/plugin-svgo>svgo>cheerio>cheerio-select>css-select>domutils';

    assert.deepEqual(
      await findUnreviewedAuditEntries(
        audit(),
        AUDIT_ALLOWLIST,
        async () => whyForRoute(route, '3.2.2'),
      ),
      [
        {
          module: 'domutils',
          severity: 'high',
          url,
          paths: [route],
        },
      ],
    );
  });

  it('uses the longest matching prefix for nested reviewed families', async () => {
    const route =
      'postmill-backend>@copilotkit/runtime>@langchain/community>cheerio>domutils';
    const nestedAllowlist = [
      {
        url,
        routeEdges: {
          'postmill-backend>@copilotkit/runtime': {
            '@copilotkit/runtime': ['@langchain/community'],
            '@langchain/community': ['cheerio'],
            cheerio: ['domutils'],
          },
          'postmill-backend>@copilotkit/runtime>@langchain/community': {
            '@langchain/community': ['domutils'],
          },
        },
      },
    ];

    assert.deepEqual(
      await findUnreviewedAuditEntries(
        audit(),
        nestedAllowlist,
        async () => whyForRoute(route, '3.2.2'),
      ),
      [
        {
          module: 'domutils',
          severity: 'high',
          url,
          paths: [route],
        },
      ],
    );
  });

  it('rejects a new importer before a reviewed LangChain parent chain', async () => {
    const why = [
      {
        name: 'domutils',
        version: '3.2.2',
        dependents: [
          {
            name: 'cheerio',
            version: '1.2.0',
            dependents: [
              {
                name: '@langchain/classic',
                version: '1.0.0',
                dependents: [
                  {
                    name: '@langchain/community',
                    version: '1.1.29',
                    dependents: [
                      {
                        name: 'new-scraper',
                        version: '1.0.0',
                        dependents: [
                          { name: 'postmill-backend', version: '1.0.0' },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ];

    assert.deepEqual(
      await findUnreviewedAuditEntries(audit(), allowlist, async () => why),
      [
        {
          module: 'domutils',
          severity: 'high',
          url,
          paths: [
            'postmill-backend>new-scraper>@langchain/community>@langchain/classic>cheerio>domutils',
          ],
        },
      ],
    );
  });

  it('rejects a new package below a reviewed entry on the vulnerable route', async () => {
    const route =
      'postmill-backend>@copilotkit/runtime>@langchain/community>new-feed-loader>htmlparser2>domutils';

    assert.deepEqual(
      await findUnreviewedAuditEntries(
        audit(),
        allowlist,
        async () => whyForRoute(route, '3.2.2'),
      ),
      [
        {
          module: 'domutils',
          severity: 'high',
          url,
          paths: [route],
        },
      ],
    );
  });

  it('reports a new direct cheerio route in real pnpm why-shaped data', async () => {
    const why = structuredClone(whyFixture);
    why[0].dependents.push({
      name: 'cheerio',
      version: '1.2.0',
      dependents: [{ name: 'postmill-backend', version: '1.0.0' }],
    });

    assert.deepEqual(
      await findUnreviewedAuditEntries(audit(), allowlist, async () => why),
      [
        {
          module: 'domutils',
          severity: 'high',
          url,
          paths: ['postmill-backend>cheerio>domutils'],
        },
      ],
    );
  });

  it('rejects a new package above a reviewed parent in the zod route', async () => {
    const zodUrl = 'https://github.com/advisories/GHSA-mrhx-c7xc-m3w5';
    const route =
      'postmill-backend>new-scraper>@langchain/community>puppeteer>chromium-bidi>zod';
    const input = {
      advisories: {
        '1': {
          module_name: 'zod',
          severity: 'high',
          url: zodUrl,
          findings: [{ version: '3.25.76', paths: [route] }],
        },
      },
    };

    assert.deepEqual(
      await findUnreviewedAuditEntries(
        input,
        AUDIT_ALLOWLIST,
        async () => whyForRoute(route, '3.25.76'),
      ),
      [
        {
          module: 'zod',
          severity: 'high',
          url: zodUrl,
          paths: [route],
        },
      ],
    );
  });

  it('rejects a CopilotKit suffix package under the Neynar entry family', async () => {
    const zodUrl = 'https://github.com/advisories/GHSA-mrhx-c7xc-m3w5';
    const route =
      'postmill-frontend>@neynar/react>@modelcontextprotocol/sdk>zod';
    const input = {
      advisories: {
        '1': {
          module_name: 'zod',
          severity: 'high',
          url: zodUrl,
          findings: [{ version: '3.25.76', paths: [route] }],
        },
      },
    };

    assert.deepEqual(
      await findUnreviewedAuditEntries(
        input,
        AUDIT_ALLOWLIST,
        async () => whyForRoute(route, '3.25.76'),
      ),
      [
        {
          module: 'zod',
          severity: 'high',
          url: zodUrl,
          paths: [route],
        },
      ],
    );
  });

  for (const route of [
    '@postmill-ai/nestjs-libraries>puppeteer>@copilotkit/runtime>zod',
    '@postmill-ai/nestjs-libraries>@atproto/api>@mastra/core>@ai-sdk/openai>zod',
    'postmill-frontend>@copilotkit/react-core>puppeteer>chromium-bidi>zod',
    'postmill-frontend>@copilotkit/react-core>@farcaster/miniapp-sdk>zod',
    '@postmill-ai/nestjs-libraries>@ag-ui/mastra>@mastra/core>puppeteer>chromium-bidi>zod',
  ]) {
    it(`rejects an unreviewed zod dependency edge: ${route}`, async () => {
      const zodUrl = 'https://github.com/advisories/GHSA-mrhx-c7xc-m3w5';
      const input = {
        advisories: {
          '1': {
            module_name: 'zod',
            severity: 'high',
            url: zodUrl,
            findings: [{ version: '3.25.76', paths: [route] }],
          },
        },
      };

      assert.deepEqual(
        await findUnreviewedAuditEntries(
          input,
          AUDIT_ALLOWLIST,
          async () => whyForRoute(route, '3.25.76'),
        ),
        [
          {
            module: 'zod',
            severity: 'high',
            url: zodUrl,
            paths: [route],
          },
        ],
      );
    });
  }

  for (const route of [
    'postmill-command>@react-email/render>html-to-text>htmlparser2>domutils',
    'postmill-backend>new-scraper>@react-email/render>html-to-text>htmlparser2>domutils',
  ]) {
    it(`rejects a new package above the reviewed email parent: ${route}`, async () => {
      assert.deepEqual(
        await findUnreviewedAuditEntries(
          audit(),
          allowlist,
          async () => whyForRoute(route, '3.2.2'),
        ),
        [
          {
            module: 'domutils',
            severity: 'high',
            url,
            paths: [route],
          },
        ],
      );
    });
  }

  it('checks an unreviewed route that requires walking through a dependency cycle', async () => {
    const root = { name: 'domutils', version: '3.2.2', dependents: [] };
    const cycleEntry = { name: 'cycle-entry', version: '1.0.0', dependents: [] };
    const cycleLink = { name: 'cycle-link', version: '1.0.0', dependents: [] };
    const laterPath = { name: 'later-path', version: '1.0.0', dependents: [] };
    const reviewedParent = {
      name: 'cheerio',
      version: '1.2.0',
      dependents: [{ name: 'postmill-backend', version: '1.0.0' }],
    };
    root.dependents.push(cycleEntry, laterPath);
    cycleEntry.dependents.push(cycleLink, reviewedParent);
    cycleLink.dependents.push(cycleEntry);
    laterPath.dependents.push(cycleLink);
    const reviewedPrefix = 'postmill-backend>cheerio';
    const cyclicRoute =
      'postmill-backend>cheerio>cycle-entry>cycle-link>later-path>domutils';

    assert.deepEqual(
      await findUnreviewedAuditEntries(
        audit(),
        [
          {
            url,
            routeEdges: {
              [reviewedPrefix]: {
                cheerio: ['cycle-entry'],
                'cycle-entry': ['cycle-link', 'domutils'],
                'cycle-link': ['later-path'],
              },
            },
          },
        ],
        async () => [root],
      ),
      [
        {
          module: 'domutils',
          severity: 'high',
          url,
          paths: [cyclicRoute],
        },
      ],
    );
  });

  it('expands a deduped node through its twin and reports an unreviewed route', async () => {
    const why = [
      {
        name: 'domutils',
        version: '3.2.2',
        dependents: [
          {
            name: 'css-select',
            version: '5.2.2',
            dependents: [
              {
                name: 'svgo',
                version: '3.3.5',
                dependents: [
                  {
                    name: '@svgr/plugin-svgo',
                    version: '8.1.0',
                    dependents: [
                      {
                        name: '@svgr/webpack',
                        version: '8.1.0',
                        peersSuffixHash: 'hash-1',
                        dependents: [
                          { name: 'postmill-frontend', version: '1.0.0' },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
          {
            name: 'cheerio',
            version: '1.2.0',
            dependents: [
              {
                name: '@svgr/webpack',
                version: '8.1.0',
                peersSuffixHash: 'hash-1',
                deduped: true,
              },
            ],
          },
        ],
      },
    ];

    assert.deepEqual(
      await findUnreviewedAuditEntries(audit(), allowlist, async () => why),
      [
        {
          module: 'domutils',
          severity: 'high',
          url,
          paths: ['postmill-frontend>@svgr/webpack>cheerio>domutils'],
        },
      ],
    );
  });

  it('fails closed when an allowlisted advisory has no findings', async () => {
    const input = audit();
    input.advisories['1'].findings = [];
    const [result] = await findUnreviewedAuditEntries(
      input,
      allowlist,
      whyLoader,
    );
    assert.match(result.paths[0], /^NO_AUDIT_FINDINGS:/);
  });

  it('fails closed when no vulnerable lockfile routes resolve', async () => {
    const [result] = await findUnreviewedAuditEntries(
      audit(),
      allowlist,
      async () => [],
    );
    assert.match(result.paths[0], /^NO_LOCKFILE_PATHS:/);
  });

  it('reports each flagged version with no resolved routes', async () => {
    const input = audit();
    input.advisories['1'].findings.push({ version: '3.2.1', paths: [] });
    const result = await findUnreviewedAuditEntries(
      input,
      allowlist,
      whyLoader,
    );
    assert.equal(result.length, 1);
    assert.match(result[0].paths[0], /domutils@3\.2\.1/);
  });

  it('keeps every audit path for an advisory that is not allowlisted', async () => {
    const other = {
      module_name: 'new-package',
      severity: 'critical',
      url: 'https://github.com/advisories/GHSA-new',
      findings: [{ paths: ['apps__backend>new-package'] }],
    };

    assert.deepEqual(
      await findUnreviewedAuditEntries({ advisories: { '1': other } }),
      [
        {
          module: 'new-package',
          severity: 'critical',
          url: other.url,
          paths: ['apps__backend>new-package'],
        },
      ],
    );
  });
});

describe('audit CLI input', () => {
  it('rejects input without an advisories object', () => {
    const result = spawnSync(
      process.execPath,
      ['tools/security/check-audit-allowlist.mjs'],
      { input: '{}', encoding: 'utf8' },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /missing an advisories object/);
  });
});
