#!/usr/bin/env node
/**
 * KAN-807: read-only audit runner for legacy lifetime AGENCY organizations.
 *
 * Executes tools/db/audit-legacy-agency-orgs.sql verbatim. The SQL opens a
 * READ ONLY transaction and ends with ROLLBACK; this runner additionally verifies
 * `transaction_read_only = on` before writing any output.
 *
 * Usage:
 *   DATABASE_URL=postgresql://... node tools/db/audit-legacy-agency-orgs.mjs \
 *     --output ./legacy-agency-audit.json
 *
 *   # JSON to stdout (summary goes to stderr)
 *   DATABASE_URL=... node tools/db/audit-legacy-agency-orgs.mjs
 *
 * Options:
 *   --database-url <url>  Override DATABASE_URL
 *   --output <path>       Write the evidence JSON to <path> (mode 0600)
 *   --force               Allow overwriting an existing --output file
 *   --help                Show this help
 *
 * The output contains user emails and IDs. Treat it as restricted evidence;
 * store it in an access-controlled location and do not paste it into tickets.
 */

import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';

const HERE = dirname(fileURLToPath(import.meta.url));
export const SQL_PATH = join(HERE, 'audit-legacy-agency-orgs.sql');

export const REPORT_LABELS = Object.freeze({
  audit_context: 'context',
  legacy_lifetime_agency_candidates: 'candidates',
  email_pattern_distribution: 'emailPatterns',
  soft_deleted_lifetime_agency: 'softDeleted',
});

export function validateReadOnlySql(sql) {
  if (!/\bBEGIN\s+TRANSACTION\s+READ\s+ONLY\s*;/i.test(sql)) {
    throw new Error(
      'Refusing to run: the audit SQL must open a READ ONLY transaction.',
    );
  }
  if (!/\bROLLBACK\s*;\s*$/i.test(sql.trim())) {
    throw new Error('Refusing to run: the audit SQL must end with ROLLBACK.');
  }
}

function assertReadOnlyContext(context) {
  if (!context) {
    throw new Error(
      'Refusing to trust results: audit_context report is missing.',
    );
  }
  if (context.transaction_read_only !== 'on') {
    throw new Error(
      `Refusing to trust results: transaction_read_only is "${context.transaction_read_only}", expected "on".`,
    );
  }
}

export function collectReports(results) {
  const reports = {
    context: null,
    candidates: [],
    emailPatterns: [],
    softDeleted: [],
  };

  for (const result of results ?? []) {
    if (!result?.fields?.length || !result?.rows?.length) continue;
    const first = result.rows[0];
    const report = first?.report;
    const key = REPORT_LABELS[report];
    if (!key) continue;
    reports[key] = key === 'context' ? first : result.rows;
  }

  return reports;
}

export function summarizeReports({ candidates, emailPatterns, softDeleted }) {
  const byRiskLevel = {};
  const byRiskFlag = {};
  let candidateUsers = 0;

  for (const row of candidates) {
    byRiskLevel[row.risk_level] = (byRiskLevel[row.risk_level] ?? 0) + 1;
    candidateUsers += Number(row.user_count ?? 0);
    for (const flag of row.risk_flags ?? []) {
      byRiskFlag[flag] = (byRiskFlag[flag] ?? 0) + 1;
    }
  }

  return {
    candidateOrganizations: candidates.length,
    candidateUsers,
    byRiskLevel,
    byRiskFlag,
    emailPatterns: emailPatterns.length,
    undefinedEmailPatterns: emailPatterns.filter(
      (row) => row.includes_undefined === true,
    ).length,
    softDeletedOrganizations: softDeleted.length,
  };
}

export function buildEvidence(results) {
  const reports = collectReports(results);
  assertReadOnlyContext(reports.context);

  return {
    audit: 'KAN-807',
    description:
      'Read-only audit of legacy enterprise-provisioned lifetime AGENCY organizations',
    command: 'tools/db/audit-legacy-agency-orgs.mjs',
    generatedAt: new Date().toISOString(),
    readOnly: true,
    database: reports.context.database,
    databaseUser: reports.context.database_user,
    serverVersion: reports.context.server_version,
    auditedAt: reports.context.audited_at,
    transactionReadOnly: reports.context.transaction_read_only,
    summary: summarizeReports(reports),
    reports: {
      candidates: reports.candidates,
      emailPatterns: reports.emailPatterns,
      softDeleted: reports.softDeleted,
    },
  };
}

export async function runAudit({ databaseUrl }) {
  const sql = readFileSync(SQL_PATH, 'utf8');
  validateReadOnlySql(sql);

  const client = new pg.Client({
    connectionString: databaseUrl,
    application_name: 'postmill-kan-807-audit',
  });

  await client.connect();
  try {
    const results = await client.query(sql);
    return buildEvidence(results);
  } finally {
    await client.end();
  }
}

function parseArgs(argv) {
  const options = {
    databaseUrl: process.env.DATABASE_URL,
    output: null,
    force: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--database-url') {
      const value = argv[++i];
      if (!value) throw new Error('--database-url requires a value');
      options.databaseUrl = value;
    } else if (arg.startsWith('--database-url=')) {
      options.databaseUrl = arg.slice('--database-url='.length);
    } else if (arg === '--output') {
      const value = argv[++i];
      if (!value) throw new Error('--output requires a path');
      options.output = value;
    } else if (arg.startsWith('--output=')) {
      options.output = arg.slice('--output='.length);
    } else if (arg === '--force') {
      options.force = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function printHelp() {
  console.log(`KAN-807 read-only legacy AGENCY audit

Usage:
  DATABASE_URL=... node tools/db/audit-legacy-agency-orgs.mjs [options]

Options:
  --database-url <url>  Override DATABASE_URL
  --output <path>       Write evidence JSON to <path> (mode 0600)
  --force               Allow overwriting an existing --output file
  --help                Show this help

The audit never writes to the database. Output contains PII; handle as
restricted evidence and never paste it into a ticket.`);
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    printHelp();
    return;
  }
  if (!options.databaseUrl) {
    throw new Error('DATABASE_URL or --database-url is required.');
  }

  const evidence = await runAudit({ databaseUrl: options.databaseUrl });
  const json = `${JSON.stringify(evidence, null, 2)}\n`;
  const summary = JSON.stringify(evidence.summary);

  if (options.output) {
    const outputPath = resolve(options.output);
    try {
      writeFileSync(outputPath, json, {
        mode: 0o600,
        flag: options.force ? 'w' : 'wx',
      });
      // `mode` only applies on creation; force-restrict an existing evidence file too.
      chmodSync(outputPath, 0o600);
    } catch (error) {
      if (error?.code === 'EEXIST') {
        throw new Error(
          `Evidence file already exists: ${outputPath}. Choose another path or pass --force.`,
        );
      }
      throw error;
    }
    console.error(`Evidence written to ${outputPath} (mode 0600).`);
    console.error(`Summary: ${summary}`);
  } else {
    process.stdout.write(json);
    console.error(`Summary: ${summary}`);
  }
}

const invokedDirectly =
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  main().catch((error) => {
    console.error(`audit-legacy-agency-orgs: ${error.message}`);
    process.exitCode = 1;
  });
}
