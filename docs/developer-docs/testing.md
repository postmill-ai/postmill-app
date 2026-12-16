# Testing

Postmill uses **Vitest** for all tests. The old root `jest.config.ts` has been deleted — do not add Jest-style configuration.

> Verified against v1.7.0

---

## Running Tests

### All packages

```bash
pnpm run test
```

This runs packages sequentially:

```
libraries/helpers
libraries/providers
libraries/nestjs-libraries
apps/backend
apps/frontend
apps/commands
apps/sdk
apps/extension
```

### With coverage

```bash
pnpm run test:coverage
```

### Single package

```bash
vitest run --root apps/backend
vitest run --root libraries/nestjs-libraries
vitest run --root apps/frontend
vitest run --root libraries/providers
```

### Single file or pattern

```bash
vitest run --root apps/backend src/api/routes/some-file.spec.ts
```

### Integration tests (real Postgres)

Repository/data-layer tests that need a real database live in `*.int-spec.ts` files and run against an isolated, per-run Postgres database created on the dev container:

```bash
pnpm run test:int
```

Requires the dev Postgres to be up (`docker compose -f ./docker/docker-compose.dev.yaml up -d`). The harness reads `TEST_DATABASE_ADMIN_URL` (see `.env.example`; defaults to the dev container's `postgres` admin DB) and creates/drops a throwaway `postmill_test_<pid>` database per run, pushing the current schema into it via `pnpm exec prisma db push`. The `*.int-spec.ts` suffix is not matched by the normal unit run; `test:int` uses `libraries/nestjs-libraries/vitest-integration.config.ts`.

---

## Vitest Configuration

Spec files are co-located next to their source files and use the `*.spec.ts` or `*.spec.tsx` extension.

### Backend (`apps/backend/vitest.config.ts`)

```ts
{
  include: ['src/**/*.spec.ts', 'src/**/*.test.ts'],
  pool: 'threads',
  maxWorkers: 1,
  isolate: true,
  environment: 'node',
  globals: true,
}
```

Coverage is measured per controller file with **ratchet floors** at measured levels rather than a single aspirational gate:

| File | Statements | Branches | Functions | Lines |
|---|---|---|---|---|
| `public.analytics.v1.controller.ts` | 90 | 90 | 75 | 90 |
| `ai-settings.controller.ts` | 45 | 40 | 45 | 50 |
| `ai-user.controller.ts` | 70 | 50 | 75 | 70 |
| `ai-moderate.controller.ts` | 85 | 70 | 65 | 88 |
| `copilot.controller.ts` | 55 | 45 | 50 | 55 |
| `auth.controller.ts` | 35 | 15 | 20 | 35 |
| `stripe.controller.ts` | 90 | 80 | 90 | 90 |
| `payments.webhooks.controller.ts` | 90 | 80 | 90 | 90 |

### NestJS Libraries (`libraries/nestjs-libraries/vitest.config.ts`)

```ts
{
  include: ['src/**/*.spec.ts', 'src/**/*.eval.ts'],
  pool: 'threads',
  maxWorkers: 1,
  isolate: true,
  environment: 'node',
  globals: true,
}
```

Coverage is measured across integrations, analytics, AI, RAG, governance, and agent surfaces with aggregate ratchet floors:

| Metric | Floor |
|---|---|
| Statements | 72 |
| Branches | 62.5 |
| Functions | 72 |
| Lines | 73 |

### Frontend (`apps/frontend/vitest.config.ts`)

```ts
{
  include: [
    'src/components/analytics/**/*.spec.{ts,tsx}',
    'src/components/dashboard/**/*.spec.{ts,tsx}',
    'src/components/settings/ai/**/*.spec.{ts,tsx}',
    'src/components/media-tools/designer/*.spec.{ts,tsx}',
    // … ~115 explicit entries in total
    'src/app/**/*.spec.{ts,tsx}',
  ],
  environment: 'jsdom',
  globals: true,
  setupFiles: ['./vitest.setup.ts'],
  server: { deps: { fallbackCJS: true, inline: [/@mui\//, /@copilotkit\/react-textarea/] } },
  plugins: [react()],
}
```

`vitest.setup.ts` stubs what jsdom lacks (`scrollTo`, `matchMedia`) and installs an in-memory
`localStorage` / `sessionStorage` when the runtime's storage is missing or unusable (Node 22+
exposes a non-functional global), so specs do not need per-file storage stubs. MUI (loaded by
CopilotKit's textarea) is inlined because its ESM directory imports fail under Node's native
loader. `jsdom` is a declared `apps/frontend` devDependency.

The frontend `include` is an **explicit whitelist** of directories and individual spec files, not a
catch-all glob. A spec in a directory that is not listed never runs — add its path to
`apps/frontend/vitest.config.ts` when you create one.

Coverage is measured on `src/components/analytics/**/*.{ts,tsx}` (charts excluded) with ratchet floors:

| Metric | Floor |
|---|---|
| Statements | 69 |
| Branches | 62 |
| Functions | 58 |
| Lines | 69 |

---

## End-to-End (Playwright)

The Playwright suite lives in `e2e/`, outside the pnpm workspace scripts. Install it standalone and run it from that directory:

```bash
cd e2e
pnpm install --ignore-workspace
pnpm test            # playwright.config.ts → e2e/tests/
pnpm run test:audit  # playwright.audit.config.ts (axe a11y audit)
```

The default config targets a live deployment (`https://app.postmill.ai` unless `E2E_BASE` is set), so it exercises the real app rather than booting one locally. A full run can exceed the default `API_LIMIT` throttle (600 requests/hour/IP).

### Opt-in live Designer acceptance

Two additional configs run paid, data-modifying acceptance checks against a deployment you choose. Their specs live outside `e2e/tests/`, so the default run never loads them, and CI never runs them. Each runs on one worker with zero retries:

| Config | Spec | Required opt-ins |
|---|---|---|
| `playwright.designer-live.config.ts` | `live-designer/designer-live.spec.ts` | `E2E_LIVE_DESIGNER=1` plus one `E2E_LIVE_CASE` (`background-removal`, `magic-grab`, `outpaint`, `bulk-create`, `bulk-create-invalid`, `qr-code`, `sharing`, `preflight`, `pdesign`) and `E2E_LIVE_DESIGN_ID`; `E2E_LIVE_GENERATION=1` for the paid cases (`background-removal`, `magic-grab`, `outpaint`) |
| `playwright.ai-designer-live.config.ts` | `live-ai-designer/ai-designer-live.spec.ts` | `E2E_LIVE_AI_DESIGNER=1` and `E2E_LIVE_GENERATION=1`; `E2E_LIVE_AI_CASE` is `logo` (default) or `subject` |

Both require `E2E_BASE` (there is no default target) and read the storage state from `E2E_AUTH_STATE` (default `.auth/admin.json`). Targeting `app.postmill.ai` additionally requires `E2E_LIVE_PRODUCTION=1`. Use disposable QA fixtures only, because these cases modify data:

```bash
E2E_LIVE_DESIGNER=1 E2E_LIVE_CASE=qr-code \
E2E_LIVE_DESIGN_ID=<disposable-design-id> \
E2E_BASE=https://qa-deployment.example.com \
pnpm exec playwright test --config playwright.designer-live.config.ts
```

---

## Single-Threaded Execution

The backend and nestjs-libraries configs set `maxWorkers: 1` (and `isolate: true`). This is intentional — tests that interact with the database, Redis, or shared state must run serially. Do not increase `maxWorkers` without verifying that all shared-state tests are properly isolated.

---

## Provider HTTP Mocking

Integration tests for channel providers mock outbound HTTP calls. The established pattern is to mock the `safeFetch` wrapper or the provider's `fetch` method rather than mocking `undici` directly.

AI adapter tests mock the underlying SDK package (e.g. `@ai-sdk/openai`, `@langchain/openai`) rather than making real API calls. Each adapter's specs live in its provider package (`libraries/providers/<id>/src/v1/__tests__/`).

---

## CI

### Security Audit

`.github/workflows/security-audit.yml` runs on PRs and weekly (Sunday midnight):

```bash
pnpm audit --audit-level=high
```

The check fails if any high or critical advisory is found, with two documented exceptions in the workflow: a small allowlist of advisories that have **no patched release** and are unreachable in practice (listed by GHSA id in the step comment — drop an entry as soon as a fix ships), and the npm quick-audit endpoint outage (`ERR_PNPM_AUDIT_BAD_RESPONSE`), which is tolerated as a warning. Any non-allowlisted high/critical advisory still fails the job.

The same workflow runs `tools/security/check-provider-credentials.mjs` to block reintroduced channel-credential env reads in social provider code (the `libraries/nestjs-libraries` shims, the shared `social-families` base classes, and every social provider package's full `src/**/*.ts`, helper files included), any `process.env` read in short-link adapters, and bare `fetch()` in short-link adapters. Its tests run in the test workflow (`node --test tools/security/check-provider-credentials.test.mjs`).

### Lint

Linting runs from the **repo root only** via the flat `eslint.config.mjs` config. There is no per-package `lint` script. The config uses eslint 9 with `eslint-config-next`.

To run lint:

```bash
pnpm exec eslint .
```

---

## Test Utilities

Common test patterns:

- **Backend unit tests:** Use NestJS `Test.createTestingModule` with mocked providers.
- **Repository tests:** Use `*.int-spec.ts` against the throwaway real-Postgres database (`pnpm run test:int`, see above).
- **AI governance tests:** Unit-test each governance service in isolation with mocked dependencies.
- **Frontend component tests:** Use `@testing-library/react` with the `jsdom` environment.
