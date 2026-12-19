# Database

Postmill uses PostgreSQL with Prisma 6.5.0 as the ORM. The schema (`schema.prisma`) is authored in Prisma, and changes are applied through **committed SQL migrations** (`prisma migrate`). `migrations/0_init` is the fixed baseline — the schema as it stood in June 2026, before the first timestamped migration — and every later change ships its own reviewable timestamped migration directory.

---

## Schema location

```
libraries/nestjs-libraries/src/database/prisma/schema.prisma
```

---

## Schema application

Schema changes are applied through **committed migrations**:

```bash
# Author a migration from a schema edit (creates migrations/[timestamp]_[name]/migration.sql)
pnpm run prisma-migrate-dev

# Apply committed migrations to a target DB (CI, boot, production)
pnpm run prisma-migrate-deploy
```

`migrate deploy` is the canonical apply path — it runs the committed `migrations/` in order and is what CI, the container entrypoint (`docker/entrypoint.sh`, before any process serves traffic), and production use. It is **forward-only**; to undo an applied migration you author a new contract/down migration (see [Schema rollback](../operations-guide/schema-rollback.md)).

`prisma db push --accept-data-loss` (`pnpm run prisma-db-push`) is for **local prototyping only** — it diffs the schema straight onto a scratch DB without producing a migration, so it must **never** be the apply path for a shared/production database. `pnpm run prisma-reset` rebuilds a local DB through the committed migrations (`prisma migrate reset --force`), so it leaves a complete `_prisma_migrations` history and a following `prisma-migrate-deploy-safe` is a no-op. It refuses a non-loopback `DATABASE_URL` or `NODE_ENV=production`; `PRISMA_RESET_ALLOW_HOST=<host>` overrides. Anything you intend to ship must still be captured as a migration via `prisma-migrate-dev`.

After editing the schema, always regenerate the Prisma client:

```bash
pnpm run prisma-generate
```

This also runs automatically after `pnpm install` via a `postinstall` script.

### Baselining an existing database

A database that was created **before migrations existed** (an older local dev DB, or the first production DB stood up via `db push`) has all the baseline tables but no `_prisma_migrations` history. A bare `migrate deploy` against it aborts with **P3005 "database schema is not empty"**.

**You normally don't need to do anything** if that database was pushed from the `0_init` baseline schema (the schema as of June 2026): the canonical apply path used by `pm2-run` and CI is `pnpm run prisma-migrate-deploy-safe` (`tools/db/migrate-deploy-safe.mjs`), which detects P3005, auto-baselines `0_init` as already-applied, and re-deploys. It is idempotent and a no-op on a fresh/already-baselined DB. Pass `--no-baseline` to turn P3005 into a hard failure before any `migrate resolve`; the container entrypoint uses it so an unattended boot never guesses.

Baselining records `0_init` as applied without inspecting the database, so it is only safe for that pre-migrations baseline. `0_init` is a fixed baseline, not a snapshot of the current schema — the timestamped migrations after it add every later column and table. A database pushed from an **older** (or otherwise different) schema would be marked baselined while missing those later objects. For a local database, empty it and re-apply the committed migrations with `pnpm dlx prisma@6.5.0 migrate reset --schema ./libraries/nestjs-libraries/src/database/prisma/schema.prisma` (or drop the database and run `pnpm run prisma-migrate-deploy-safe`); for a shared database, restore a backup instead.

To baseline manually (e.g. before switching a long-lived DB over by hand):

```bash
pnpm run prisma-migrate-resolve --applied 0_init   # marks 0_init as already-applied
```

Run this **once** per pre-migrations database that matches `0_init`, then `pnpm run prisma-migrate-deploy` applies only the migrations authored after the baseline. A fresh/empty DB needs no baseline — `migrate deploy` runs `0_init` itself.

---

## Schema-change safety rules

| Rule | Rationale |
|---|---|
| Add columns as **nullable** or with a **default value** | A new required column without a default breaks `migrate deploy` because existing rows have no value. |
| Never rename columns or tables in-place | `migrate deploy` treats a rename as `DROP old + CREATE new` — data is lost. |
| Unused columns/models should be soft-deprecated (comment + ignore), not dropped | Same reason as above; drops are destructive. |
| Renames/drops need an **expand-contract plan** | Deploy the new column, backfill data, switch reads, then remove the old column in a follow-up. |
| Always test `prisma-generate` after edits | Prevents type mismatches between the client and the schema. |

> **Operator runbook.** The step-by-step backup, expand-contract, rollback, and drift-check procedure for applying schema changes to a live database lives in [Upgrading → Clean upgrade path](../operations-guide/upgrading.md#clean-upgrade-path) and [Upgrading → Rollback](../operations-guide/upgrading.md#rollback).

---

## Schema-change workflow

Every schema edit is captured as a **committed migration** and run through a **reviewable diff + destructive guard**:

```bash
# 1. Edit the schema
$EDITOR libraries/nestjs-libraries/src/database/prisma/schema.prisma

# 2. Author the migration. Creates migrations/[timestamp]_[name]/migration.sql, applies it to
#    your local DB, and regenerates the client. Commit the new migration directory.
pnpm run prisma-migrate-dev

# 3. (Review aid) Generate the exact forward SQL for the destructive guard, and commit it.
#    (Requires DATABASE_URL pointing at a DB that reflects the current/pre-change state.)
pnpm run prisma-schema-diff > dev/schema-changes/[short-description].sql

# 4. Guard the diff — blocks DROP TABLE / DROP COLUMN / DROP CONSTRAINT,
#    RENAME COLUMN / RENAME CONSTRAINT / RENAME TO (table),
#    ADD COLUMN ... NOT NULL without DEFAULT, and ALTER COLUMN ... SET NOT NULL
#    (the COLUMN keyword is optional, so DROP "y"/ADD "y"/ALTER "y"/RENAME "y" are covered too).
node tools/db/schema-destructive-guard.mjs --file dev/schema-changes/[short-description].sql

# 5. Apply on shared/production DBs via the committed migrations.
pnpm run prisma-migrate-deploy
```

- **`prisma-migrate-dev`** authors and applies the migration locally; the committed migration is the source of truth for what every other environment applies via `prisma-migrate-deploy`.
- **`prisma-schema-diff`** = `prisma migrate diff --from-url $DATABASE_URL --to-schema-datamodel [schema] --script` — the forward SQL only (no rollback); used to feed the destructive guard.
- **`prisma-schema-check`** (`tools/db/schema-check.sh`) pipes the live `prisma-schema-diff` output into `tools/db/schema-destructive-guard.mjs` (Node, no deps); `pnpm run prisma-schema-check -- --file [path]` guards a saved diff instead, without touching the database. The guard reads SQL from `--file [path]` (or stdin) and **exits 1** if it finds `DROP TABLE`/`DROP COLUMN`/`DROP CONSTRAINT`, an in-place rename (`RENAME COLUMN`/`RENAME CONSTRAINT`/`RENAME TO`), `ADD COLUMN ... NOT NULL` without a `DEFAULT`, or `ALTER COLUMN ... SET NOT NULL` (a nullable-to-required change that fails on existing `NULL` rows). PostgreSQL makes the `COLUMN` keyword optional, so `DROP "y"`, `ADD "y" ...`, `ALTER "y" ...`, and `RENAME "y" TO "z"` are covered as well without misreading `DROP NOT NULL`, `ADD CONSTRAINT`, `ALTER TABLE`, `ALTER INDEX ... RENAME TO`, or `ALTER TYPE ... RENAME VALUE`. The `NOT NULL` checks run per clause, so an unrelated `DROP NOT NULL`/`SET NOT NULL` in the same combined Prisma `ALTER TABLE` neither trips a nullable `ADD COLUMN` nor masks its own finding. Prisma's diff spells a rename as `DROP` + `ADD`, so the rename checks only matter for hand-written migration SQL.
- **Destructive changes** (drops, in-place renames, a new required column, or making an existing column required) must follow an **expand/contract** plan — add the new shape, backfill, switch reads/writes, then drop the old shape in a follow-up migration — and the guard must be explicitly overridden with `ALLOW_DESTRUCTIVE_SCHEMA=true` to acknowledge the data-loss risk:

  ```bash
  ALLOW_DESTRUCTIVE_SCHEMA=true node tools/db/schema-destructive-guard.mjs --file dev/schema-changes/[drop].sql
  ```

  The full forward-only [Schema rollback](../operations-guide/schema-rollback.md) playbook covers the expand → migrate → contract sequence and how to recover a half-applied migration.

### CI enforcement

`.github/workflows/test.yml` enforces two gates on every PR:

1. **Migration drift check** — runs `tools/db/migration-timestamp-guard.mjs` to reject duplicate 14-digit migration timestamp prefixes (apart from the two intentional release/v1.7.0 name pairs), applies the committed migrations to an empty CI Postgres with `prisma-migrate-deploy`, then runs `prisma migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel [schema] --exit-code`. It exits 0 only when the deployed migrations fully represent the schema; a schema edit committed **without** a matching migration makes it exit 2 and fails the job.
2. **Destructive schema guard** — runs the guard's own unit tests (`node --test tools/db/schema-destructive-guard.test.mjs`), then diffs the PR schema against `origin/main`'s schema and runs `schema-destructive-guard.mjs --file` on the result, so a destructive change cannot merge without the `ALLOW_DESTRUCTIVE_SCHEMA` override.

> **Destructive pushes are exceptional** — they require the expand-contract procedure plus a DB snapshot taken immediately before the push.

---

## Repository-only Prisma access

**Only repositories** may call Prisma directly. Repositories live under:

```
libraries/nestjs-libraries/src/database/prisma/[domain]/
```

Each domain has its own repository directory. Repositories extend `PrismaRepository`:

```ts
@Injectable()
export class PostsRepository extends PrismaRepository<'post'> {
  // ...
}
```

`PrismaRepository` is exported from `libraries/nestjs-libraries/src/database/prisma/prisma.service.ts`.

The layering rule is strict:

```
Controller → Service/Manager → Repository → Prisma
```

Controllers and services must **never** import `PrismaClient` or call Prisma methods directly. When one service needs data from another domain, it must call that domain's **service**, not its repository.

See [Backend Conventions](./backend-conventions.md) for the full layering rules and sanctioned exceptions.

### Available repository directories

| Directory | Repository |
|---|---|
| `ai-designer/` | AI Designer sessions and messages (`AiDesignerSession`, `AiDesignerMessage`) |
| `ai-rag/` | RAG index operations (raw SQL for vector side table) |
| `ai-settings/` | AI provider config, spend logs |
| `analytics/` | Snapshot queries and rollup |
| `announcements/` | System announcements |
| `api-keys/` | Per-user hashed API keys |
| `audit/` | Audit log writes |
| `auth-providers/` | Platform login provider config (`AuthProviderConfig`) |
| `autopost/` | AutoPost CRUD |
| `brands/` | Brand profiles (`AIBrandProfile`, many-per-org) and their hashtag sets (`BrandHashtagSet`) |
| `campaigns/` | Campaign CRUD + post association |
| `content-packs/` | Per-org content-pack config (`ContentPackConfig`) |
| `design/` | Designer designs, batches, version history, recent opens, sharing, templates and folders (`Design`, `DesignBatch`, `DesignVersion`, `DesignerRecentOpen`, `DesignShare`, `DesignShareComment`, `DesignTemplate`, `DesignTemplateFolder`) |
| `emails/` | Email send-log lifecycle |
| `featured-providers/` | Curated featured-provider list |
| `federation/` | Postmill ID signing key and grants (`InstanceIdentity`, `FederationGrant`) |
| `file/` | Media file CRUD, folder operations and usage tracking (`FileUsageEvent`) |
| `health/` | Database ping for the `/health/ready` readiness probe |
| `inngest-runs/` | Latest Inngest cron run per function (`InngestFunctionRun`) |
| `integrations/` | Integration/plug/webhook management |
| `media/` | Multipart uploads |
| `media-providers/` | Per-org media provider config (`MediaProviderConfig`) |
| `migration-ledger/` | Internal migration bookkeeping (`MigrationLedger`) |
| `notifications/` | Notification delivery |
| `oauth/` | OAuth app and authorization management |
| `org-portability/` | Organization export (owner-only) / import (owner or admin) jobs (`OrgPortabilityJob`), archive writer/reader, cross-domain import transaction |
| `organizations/` | Organization and user-org relationship |
| `posts/` | Post CRUD, state transitions, recursive queries, client calendar shares (`CalendarShare`) |
| `provider-configs/` | `OrgProviderConfiguration` |
| `retention/` | Retention-bound pruning queries for the `retention-purge` cron |
| `roles/` | RBAC roles and permissions (`AppRole`/`Permission`) |
| `sets/` | Content set management |
| `short-links/` | Per-org short-link provider config |
| `signatures/` | Signature management |
| `social-comments/` | Social comment sync, read-state tracking, inbox saved replies (`InboxSavedReply`) |
| `storage/` | Storage provider config (S3, R2, B2, etc.) |
| `subscriptions/` | Billing subscriptions, payment-webhook ledger (`PaymentEvent`), cancellation feedback (`SubscriptionCancellationFeedback`) |
| `template-store/` | Template store registration, per-org pairing and sell submissions (`TemplateStoreRegistration`, `TemplateStorePairing`, `TemplateStoreSubmission`) |
| `users/` | User CRUD, profiles (`UserProfile`), sessions |
| `vpn/` | Per-org VPN/proxy provider config (`OrgVpnConfig`) |
| `watchlist/` | Competitor account and metric tracking |
| `webhooks/` | Webhook CRUD + integration-webhook linking |

---

## Encryption at rest

Secrets stored in the database (OAuth tokens, API keys, credentials) are encrypted with AES-256-GCM via `EncryptionService`. Encrypted values use a `v2:` prefix. The service uses a `ENCRYPTION_KEY` env var or falls back to deriving from `JWT_SECRET`.

**Single-key model.** Encryption uses **one deployment-wide key** — `ENCRYPTION_KEY` if set, otherwise `sha256(JWT_SECRET)` (see `getEncryptionKey()` in `libraries/helpers/src/auth/auth.service.ts`). There is **no per-organization crypto key**. An `organizationId` column scopes where a ciphertext is *stored*, not how it is encrypted; cross-org isolation is enforced by **query scoping**, not cryptography. Every encrypted row in the deployment decrypts with the same key.

`EncryptionService` (used for per-org domain rows) is a thin wrapper over `AuthService.fixedEncryption`/`fixedDecryption` (used for global rows). The split is an **implementation detail** — both paths derive the identical key and produce the identical `v2:` GCM envelope. Use the route that matches how a given row was written; never mix the two for the same row.

Models with encrypted fields:
- `Integration` — `token`, `refreshToken`
- `OrgProviderConfiguration` — `clientId`, `clientSecret`, `additionalConfig`
- `AIOrgProviderConfig` — `credentials`
- `StorageProviderConfig` — `credentials`
- `OrgShortLinkConfig` — `credentials`
- `MediaProviderConfig` — `credentials`
- `CommsProviderConfig`, `OrgVpnConfig`, `ContentPackConfig` — `credentials`
- `OrgPortabilityJob` — `archiveKeyCiphertext` (the temporary per-archive key; cleared on completion, failure or expiry)
- `AuthProviderConfig` — `clientId`, `clientSecret`
- `OAuthApp` — `clientSecret`
- `OAuthAuthorization` — `accessToken`, `refreshToken`
- `InstanceIdentity` — `privateKeyEnc` (the Postmill ID signing key)
- `TemplateStoreRegistration` — `clientSecretEnc`, `registrationTokenEnc`
- `TemplateStorePairing` — `accessTokenEnc`, `refreshTokenEnc`

Refresh tokens for login sessions are **hashed**, not encrypted — `Session.tokenHash` stores `sha256(refreshToken)`; the token itself is never persisted.

---

## PrismaService

`PrismaService` extends `PrismaClient` and implements `OnModuleInit` / `OnModuleDestroy` for lifecycle management. It emits query-level log events for debugging.

`PrismaRepository<T>` is a generic base class that provides typed access to a single Prisma model. `PrismaTransaction` wraps `$transaction` for multi-repository transactional workflows.

---

## Connection-pool tuning

`PrismaService` optionally tunes the Prisma client's connection pool from environment variables. When **either** is set, the corresponding query parameter is appended to `DATABASE_URL` before it is handed to `PrismaClient`; when **both are unset** the datasource URL — and therefore the default pool behaviour — is **byte-for-byte unchanged**.

| Env var | Prisma param | Effect |
|---|---|---|
| `DATABASE_CONNECTION_LIMIT` | `connection_limit` | Max connections this process opens to Postgres |
| `DATABASE_POOL_TIMEOUT` | `pool_timeout` | Seconds a query waits for a free pool connection before erroring |

**Recommended starting values.** Prisma defaults `connection_limit` to `num_physical_cpus * 2 + 1` per process. Size the pool against Postgres's own `max_connections` and **remember the separate Inngest worker shares the same database** — every backend replica *and* the worker each open their own pool, so the aggregate must stay under `max_connections` (leaving headroom for admin/migration connections):

```
total_connections ≈ (backend_replicas + inngest_workers) × DATABASE_CONNECTION_LIMIT
```

A reasonable start for a small/medium deployment: `DATABASE_CONNECTION_LIMIT=10`, `DATABASE_POOL_TIMEOUT=20`. Raise the limit only after confirming Postgres `max_connections` (or the pgBouncer pool) has room across **all** backend replicas plus the Inngest worker. When fronted by pgBouncer in transaction mode, set a low per-process limit and let the bouncer pool.

> Verified against v2.0.0
