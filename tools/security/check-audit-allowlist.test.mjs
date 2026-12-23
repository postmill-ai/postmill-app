import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { findUnreviewedAuditEntries } from './check-audit-allowlist.mjs';

const url = 'https://github.com/advisories/GHSA-42h4-gpjh-8xhf';
const allowlist = [
  {
    url,
    entryPoints: {
      '@langchain/community': ['@copilotkit/runtime'],
      '@langchain/classic': ['@langchain/community'],
      '@reaatech/hybrid-rag-ingestion': ['@postmill-ai/nestjs-libraries'],
      'html-to-text': ['@react-email/render'],
      'node-html-parser': ['@crxjs/vite-plugin'],
      svgo: ['@svgr/plugin-svgo'],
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

describe('findUnreviewedAuditEntries', () => {
  it('accepts every current route through a reviewed entry package', async () => {
    assert.deepEqual(
      await findUnreviewedAuditEntries(audit(), allowlist, whyLoader),
      [],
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
