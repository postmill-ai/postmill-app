import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AUDIT_ALLOWLIST,
  findUnreviewedAuditEntries,
} from './check-audit-allowlist.mjs';

const fixture = {
  advisories: Object.fromEntries(
    AUDIT_ALLOWLIST.map((entry, index) => [
      String(index + 1),
      {
        module_name: entry.url.split('/').at(-1),
        severity: 'high',
        url: entry.url,
        findings: entry.paths.map((path) => ({ paths: [path] })),
      },
    ]),
  ),
};

describe('findUnreviewedAuditEntries', () => {
  it('accepts the currently reviewed dependency paths', () => {
    assert.deepEqual(findUnreviewedAuditEntries(fixture), []);
  });

  it('reports a new dependency path for an allowlisted advisory', () => {
    const newPath = 'apps__backend>new-consumer>cheerio>domutils';
    const audit = structuredClone(fixture);
    const advisory = Object.values(audit.advisories).find(
      (entry) => entry.url === 'https://github.com/advisories/GHSA-42h4-gpjh-8xhf',
    );
    advisory.findings.push({ paths: [newPath] });

    assert.deepEqual(findUnreviewedAuditEntries(audit), [
      {
        module: advisory.module_name,
        severity: 'high',
        url: advisory.url,
        paths: [newPath],
      },
    ]);
  });

  it('keeps every path for an advisory that is not allowlisted', () => {
    const advisory = {
      module_name: 'new-package',
      severity: 'critical',
      url: 'https://github.com/advisories/GHSA-new',
      findings: [{ paths: ['apps__backend>new-package'] }],
    };

    assert.deepEqual(
      findUnreviewedAuditEntries({ advisories: { '1': advisory } }),
      [
        {
          module: 'new-package',
          severity: 'critical',
          url: advisory.url,
          paths: ['apps__backend>new-package'],
        },
      ],
    );
  });
});
