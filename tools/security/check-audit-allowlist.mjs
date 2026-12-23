#!/usr/bin/env node
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const AUDIT_ALLOWLIST = [
  {
    url: 'https://github.com/advisories/GHSA-mrhx-c7xc-m3w5',
    paths: [
      'apps__backend>@copilotkit/runtime>@copilotkit/channels-intelligence>@copilotkit/channels-teams>@microsoft/agents-activity>zod',
      'apps__backend>@copilotkit/runtime>zod',
    ],
  },
  {
    url: 'https://github.com/advisories/GHSA-xcx6-jx8p-x3h5',
    paths: [
      'apps__backend>@copilotkit/runtime>@copilotkit/channels-intelligence>@copilotkit/channels-teams>@microsoft/agents-hosting>@azure/msal-node',
    ],
  },
  {
    url: 'https://github.com/advisories/GHSA-x8rm-f576-gq67',
    paths: ['apps__backend>@copilotkit/runtime>graphql-scalars'],
  },
  {
    url: 'https://github.com/advisories/GHSA-42h4-gpjh-8xhf',
    paths: [
      'apps__backend>@copilotkit/runtime>@langchain/community>cheerio>domutils',
    ],
  },
  {
    url: 'https://github.com/advisories/GHSA-67qx-9g9r-35qr',
    paths: [
      'apps__backend>@copilotkit/runtime>@langchain/community>cheerio>domutils',
    ],
  },
];

const advisoryPaths = (advisory) => [
  ...new Set(
    (advisory.findings || []).flatMap((finding) => finding.paths || []),
  ),
];

export const findUnreviewedAuditEntries = (audit, allowlist = AUDIT_ALLOWLIST) => {
  const reviewedPaths = new Map(
    allowlist.map((entry) => [entry.url, new Set(entry.paths)]),
  );

  return Object.values(audit.advisories || {}).flatMap((advisory) => {
    const paths = advisoryPaths(advisory);
    const reviewed = reviewedPaths.get(advisory.url);
    const unreviewedPaths = reviewed
      ? paths.filter((path) => !reviewed.has(path))
      : paths;
    if (reviewed && unreviewedPaths.length === 0) return [];
    return [{
      module: advisory.module_name,
      severity: advisory.severity,
      url: advisory.url,
      paths: unreviewedPaths,
    }];
  });
};

const main = async () => {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const result = findUnreviewedAuditEntries(JSON.parse(input));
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
