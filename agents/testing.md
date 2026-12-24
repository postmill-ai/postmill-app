# Testing & lint

Vitest per package (vitest 4, `@vitest/ui ^4.1.0` at root). Specs are **co-located** with
source: `*.spec.ts` / `*.test.ts` (unit) and `*.int-spec.ts` (integration). There is **no
root `vitest.config.ts`** — each package has its own. The old root `jest.config.ts` has been
deleted; do not resurrect it or add jest-style configuration.

## Root scripts (`package.json`)

| Script | What it runs |
|---|---|
| `pnpm run test` | `vitest run --root` over **8 packages, in order**: `libraries/helpers` → `libraries/providers` → `libraries/nestjs-libraries` → `apps/backend` → `apps/frontend` → `apps/commands` → `apps/sdk` → `apps/extension`. **No `--coverage`** — thresholds are not enforced by this script. |
| `pnpm run test:coverage` | Same roots minus sdk/extension, each with `--coverage` (enforces the per-config thresholds). |
| `pnpm run test:int` | `vitest run --root libraries/nestjs-libraries --config vitest-integration.config.ts` — DB integration specs against real Postgres. |
| `pnpm run typecheck:providers` | `tsc --noEmit` for every `libraries/providers/<pkg>` that has a `tsconfig.json` (specs included); CI's `lint` job runs this and fails on any error. |
| `pnpm run typecheck:frontend-specs` | `tsc --noEmit` with `apps/frontend/tsconfig.spec.json`; CI's `lint` job gates every frontend spec/test file with no exclusions. New specs are included by default. |

Run one package: `vitest run --root <pkg>` (e.g. `vitest run --root apps/backend`).

## Per-package config conventions

| Package | Config | Key settings |
|---|---|---|
| `libraries/helpers` | `vitest.config.ts` | node env; include `src/**/*.spec.ts`, `src/**/*.test.ts`. |
| `libraries/providers` | `vitest.config.ts` | Aliases redirect every `@postmill-ai/provider-*` package to its `src` (tests run current source, not stale `node_modules`). Include `*/src/**/*.{spec,test,int-spec}.ts`. Coverage: v8, `all: false` (only instrument files tests actually load — otherwise 70+ untested adapters report 0% and sink the floor); include = `kernel/src/**` + the 8 B4 media adapters; thresholds **statements 75 / lines 70**. HTML report output under `libraries/providers/coverage/`. |
| `libraries/nestjs-libraries` | `vitest.config.ts` | `pool: 'threads'`, **`maxWorkers: 1`**, `isolate: true`, `setupFiles: ['./vitest.setup.ts']`. Include `src/**/*.spec.ts` + `src/**/*.eval.ts`. Coverage ratchet floors over the AI/integrations/analytics surface: **statements 72 / branches 62.5 / functions 72 / lines 73** — floors at *measured* coverage so regressions fail CI, not aspirational targets. |
| `libraries/nestjs-libraries` (integration) | `vitest-integration.config.ts` | Include `src/**/*.int-spec.ts` (does not match the unit globs, so unit runs skip these). `globalSetup: ['./vitest-integration.global.ts']`, **`maxWorkers: 1`**, **no setupFiles** — integration specs hit a real DB and must not load the unit mocks. |
| `apps/backend` | `vitest.config.ts` | **`maxWorkers: 1`**, `isolate: true` — each spec gets a fresh module registry so conflicting `vi.mock(...)` stubs (redis, Stripe) can't leak across files (order-independence). Coverage is **per-file thresholds** on individual controllers (e.g. `public.analytics.v1.controller.ts` 90/90/75/90; `auth.controller.ts` 35/15/20/35) because vitest 4 applies aggregate global thresholds to every included file. |
| `apps/frontend` | `vitest.config.ts` | jsdom + `@vitejs/plugin-react`; include is an explicit allowlist of component dirs (`analytics`, `launches`, `dashboard`, `settings/**`, `campaigns`, `composer`, `media-tools`, `app/**`, …) — a spec outside the allowlist silently never runs. Coverage scoped to `src/components/analytics/**` only: **69/62/58/69**. |
| `apps/frontend` (spec type gate) | `tsconfig.spec.json` | Includes every `src/**/*.spec.ts(x)` and `src/**/*.test.ts(x)` plus `src/**/*.d.ts`, Vitest globals, and `dom.iterable`. Every frontend spec/test file is gated with no exclusions. |
| `apps/commands`, `apps/sdk`, `apps/extension` | `vitest.config.ts` each | Same co-located spec pattern. |

**Single-thread rule**: backend and nestjs-libraries run `maxWorkers: 1`. For the
integration config the reason is the DB harness: `globalSetup` creates exactly one
throwaway Postgres database per run (named `postmill_test_${process.pid}`) and hands its
URL to workers via vitest `provide`/`inject` — parallel workers would share/collide on it.
Keep `maxWorkers: 1` when adding specs that touch the DB harness or process-wide mocks.

## DB test harness — `libraries/nestjs-libraries/src/testing/test-db.ts`

- `createTestDatabase(suffix?, options?)` → `{ url, drop }`. Connects with an admin client
  (`TEST_DATABASE_ADMIN_URL`, default `postgresql://postmill-local:postmill-local-pwd@localhost:5432/postgres`),
  `DROP DATABASE IF EXISTS ... WITH (FORCE)` then `CREATE DATABASE postmill_test_${pid}${suffix}`,
  and pushes the full schema in with `pnpm exec prisma db push --skip-generate`. The optional suffix
  creates independent databases for cross-deployment tests. Pass `{ pushSchema: false }` as the second
  argument to leave the database empty for migration-deploy specs. The default global setup creates one
  database and exposes its URL as `inject('dbUrl')`; every database is dropped on teardown.
- `getTestPrisma(url)` → a `PrismaClient` pointed at that test DB.
- CI provides Postgres via the service container in `.github/workflows/test.yml`
  (`TEST_DATABASE_ADMIN_URL` / `DATABASE_URL` env on the `Run integration tests` step).

## Provider testing (`libraries/providers/`)

Every provider package is gated by kernel-level specs in
`libraries/providers/kernel/src/__tests__/`:

1. **Conformance** — `all-providers.conformance.spec.ts` iterates `providerModules` from
   `@postmill-ai/backend/providers.generated` and calls `runDomainConformance(domain, module, …)`
   from `kernel/src/testing/conformance.ts`. It throws (not skips) on: invalid manifest,
   domain mismatch, non-function `create()`, **network I/O during `create()`** (a throwing
   stub fetch is installed — `create()` must be pure), and missing required capability
   methods (`REQUIRED_METHODS` per domain, verified against `kernel/src/domains/<domain>.ts`).
   It also locks the base-class consolidation: migrated media adapters must extend the
   shared bearer base, migrated shortlink adapters the shared shortlink base (asserted via
   the adapter's own prototype chain, not a cross-realm `instanceof`).
2. **Metadata** — `kernel.metadata.spec.ts` registers all modules in a real `ProviderKernel`
   and checks `getMetadata` per provider, model-category completeness, and language codes.
3. **OAuth state grep-guard** — `oauth-state.guard.spec.ts` walks every
   `*/src/**/social.adapter.ts` plus `kernel/src/domains/social-families/*-base.ts` and
   enforces that the OAuth `state`/OIDC `nonce` derives from `makeOauthState()` (128-bit)
   or legacy `makeId(>=32)` — it exists because pre-fix code shipped brute-forceable
   `makeId(6)` = 24-bit states. Do not hand-roll state generation.

**Int-spec fixture convention** (`*.int-spec.ts` in provider packages): recorded fixtures,
no network. Build a stub runtime context with `makeCtx(handler)` and canned responses with
`res(body, ok, status)` from `kernel/src/testing/media-int-helpers.ts` — `ctx.fetch` records
each request (`{url, method, headers, body}`) and returns what your handler supplies; assert
on both the recorded request and the parsed result. Where a response shape is taken from
vendor docs rather than a real API key, mark it at the top of the spec with a
`// UNVERIFIED vs live key: …` comment (precedent: `vecteezy`, `envato`, `adobe-stock`,
`suno` int-specs). See `agents/providers/overview.md`.

## Frontend testing

- **SWR isolation**: component specs that render hooks/components using SWR wrap the tree in
  `<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>` — fresh cache per
  test, no cross-test dedup (precedent: `apps/frontend/src/components/settings/shortlinks/shortlinks.tab.spec.tsx:110`).
- **Dashboard hooks**: each hook in `apps/frontend/src/components/dashboard/hooks/` has a
  sibling `.spec.ts` (`useDashboardSummary.spec.ts`, `useDashboardPrefs.spec.ts`, …). Hook
  specs `vi.mock` both `@postmill-ai/helpers/utils/custom.fetch` (`useFetch`) and `swr`
  rather than rendering. New dashboard hooks must follow the same pattern (see
  `agents/backend.md` for the `/dashboard/*` endpoints they consume).
- Never disable `react-hooks/rules-of-hooks` to make a test pass; each SWR call must be its
  own hook.

### Timezone-dependent specs

**Don't rely on `process.env.TZ` in `apps/backend` or `libraries/nestjs-libraries`
specs.** Those packages run Vitest with `pool: 'threads'`, and assigning `TZ` in a worker
thread does not move its time zone, so the test passes in every zone and guards nothing.
Packages on Vitest's default `forks` pool, `apps/frontend` among them, can switch
`process.env.TZ` inside a test; restore it in `afterEach`. Simulate the host zone instead
with `createHostDate(timeZone)` from `libraries/helpers/src/testing/host-timezone.ts`:

```ts
import { createHostDate } from '@postmill-ai/helpers/testing/host-timezone';

beforeEach(() => {
  vi.stubGlobal('Date', createHostDate('America/Los_Angeles'));
});

afterEach(() => {
  vi.unstubAllGlobals();
});
```

The stub keeps real instants and UTC methods, but makes the multi-argument `Date`
constructor, zone-less string parsing (including `Date.parse`) and local getters/setters
behave as if the host ran in that zone. `toString()`, `toLocaleString()` without a
`timeZone`, and `Intl`'s default zone still report the real zone. Only use it where
host-zone behaviour is the thing under test; otherwise compare explicit UTC instants
numerically. A conversion should fail when the production code is made deliberately
TZ-naive and run under `TZ=UTC`.

## E2E (`e2e/`)

Playwright (`@playwright/test 1.58.2`, separate `e2e/package.json` outside the pnpm
workspace scripts — install it standalone with `pnpm install`;
`@axe-core/playwright` for the a11y audit config). `playwright.config.ts`:
`testDir: ./tests`, `workers: 1`, `retries: 1`, `baseURL: https://app.postmill.ai`
(live deployment — E2E specs exercise the real app, not a local boot), a `setup` project
(`**/auth.setup.ts`) writing one storage state per persona (`.auth/admin.json` /
`member.json` / `free.json`); the main project is named `admin` and consumes
`.auth/admin.json` (persona-aware specs read `test.info().project.name`). The composer
entry is the header "Create new" icon-button → "New Post" menuitem → `/posts/post` —
specs open it via `tests/lib/composer.ts` (`openComposer`), not by looking for a
"Create Post" text button. A full run exceeds the default API throttle (600 req/h/IP) —
raise `API_LIMIT` for the run window and restart the backend, or expect 429-cascade
failures. Run: `cd e2e && pnpm test` (aliases: `test:headed`, `test:audit` with
`playwright.audit.config.ts`, `report`). Never run `e2e/seed-test-data.js` against the
prod deployment — it deletes the Organization row of every org `test@test.com` belongs
to; the auth setup defaults to the `seed:demo` fixtures (Solstice cast; `member` signs in
as `demo-sam@solstice.demo` and `free` as `demo-priya@solstice.demo`), with
`E2E_MEMBER_EMAIL` / `E2E_FREE_EMAIL` still available as overrides. Add an E2E spec only
for cross-page user flows that unit/integration tests can't cover (auth flows, composer
end-to-end, settings CRUD round-trips); keep component-level behavior in vitest.

`36-ui-post-detail.spec.ts` and `playwright.post-detail.config.ts` are the loopback-only,
network-mocked post-detail acceptance path. The spec skips the default live-deployment project;
the dedicated config injects a mock-only auth cookie and refuses a non-loopback `E2E_BASE`. Set
`E2E_BASE` to an already-running local frontend and run `pnpm exec playwright test --config
playwright.post-detail.config.ts` from `e2e/`. `PLAYWRIGHT_CHROMIUM_EXECUTABLE` may point to an
existing Chromium binary. The fixtures cover draft request suppression, best-time/date updates,
scheduling, campaign approval/rejection, mobile light-theme action hierarchy, and published
analytics/replies without a backend or production mutations.

`97-provider-video-workflows.spec.ts` and `playwright.provider-video.config.ts` are the
network-stubbed provider workflow suite. For a local run whose routes also mock identity and
organization data, set `E2E_SKIP_AUTH_SETUP=1` to bypass the real login setup and `E2E_BASE`
to the local frontend (default `http://localhost:4201`). The skip flag is only for these mocked
routes; never use it to bypass authentication for unmocked or live-provider tests.

For Designer specs 96 and 97 and Brand Studio spec 98, optional `E2E_FRONTEND_ORIGIN` proxies only
document/static requests from `E2E_BASE` to a loopback HTTP worktree server while the saved auth
origin and mocked API behavior stay unchanged. It must be `http://localhost`, `127.0.0.1`, or `::1`;
API/provider calls are never proxied by this setting. `E2E_BACKEND_ORIGIN` remains the separate
opt-in loopback API proxy.
Spec 96's animated-sticker cases use only `fixtures/motion.mp4` and a mocked stock response: they check
both Insert picker and Elements drag insertion, video-track routing, source-capped geometry, real playback/seek, save/reopen, and zero generation calls. Its Elements cases also cover provider search/filter requests, static click insertion, aspect-correct drag geometry, duplicate-import prevention, and image-mode guards that reject video/audio and insert animated-sticker thumbnails without replacing existing content.
The essentials case also covers real trim-edge pointer hit-testing, visible Split/transition controls,
and text gradient/outline persistence with v14 stamping. These are non-paid acceptance paths; do not
replace their local media with provider generation.

The `Designer video acceptance` workflow runs the Elements and animated-stock cases on GitHub-hosted runners through
`playwright.designer-ci.config.ts` after a production frontend build; the config refuses to load outside
GitHub Actions. A sibling job installs Chromium and FFmpeg and runs `video-render.integration.spec.ts`
with `RUN_RENDER_INTEGRATION=1` for real gradient/outline/sticker, poster, converted-scene and MP4 acceptance. The Edit as Video integration case uses the real preservation mapper and captures both sides of a scene boundary, including z-order and hidden-track exclusion. The same
flag enables an explicitly authorized local run against an existing Puppeteer Chrome; no browser download
is required. Do not start these listeners, browsers, or render jobs on a production host for verification.

`playwright.designer-ci.config.ts` and `.github/workflows/designer-browser.yml` are the production-build
Designer browser path. The workflow builds the frontend before Playwright starts `next start` on a
GitHub-hosted runner; the config refuses to load anywhere else. The export spec stubs identity, API,
render, upload, and media traffic and fails unexpected mutations, so it needs no backend, credentials,
or paid providers. It skips outside the `chromium-production` project so broader legacy configs do
not run it against another origin. The workflow runs PRs and `main` pushes only; its path filters mean
it must never become a required check. Add later Designer specs to this config only after making them
equally self-contained. Never run this config, its `webServer`, or `next start` on a production host.

`playwright.brand-studio-ci.config.ts` and the `production-brand-studio` job in that workflow provide
the same GitHub-hosted production-build path for `98-brand-studio.spec.ts`. Its storage state contains
only a mock loopback auth cookie; the spec stubs identity, org-scoped paged templates, assignments,
and provider traffic. The config refuses to load outside GitHub Actions. Never run it, its `webServer`,
or Playwright on the production host.
`98-brand-studio.spec.ts` and `playwright.brand-studio-ci.config.ts` use the same GitHub-only
production-build model in the `production-brand-studio` job. The suite mocks identity, Brand Kit,
Knowledge, font, file, template, and Designer traffic; it covers visual card creation/logo/default/delete
actions, narrow layouts, section deep links, mobile overflow navigation, unsaved-state retention,
legacy/custom fonts, and visual-role save/reload. Its config also
refuses to load outside GitHub Actions. Do not run its server or Playwright on the production host.

`96-designer-editing-ux.spec.ts` also has `playwright.designer-editing.config.ts` for its
network-mocked canvas interaction cases, alongside `98-designer-sharing.spec.ts` for team/public share
flows. Only with `E2E_SKIP_AUTH_SETUP=1` do these specs install a
mock-only auth cookie; real-session configs keep their saved session. They mock identity, organization,
design, render, and upload routes and start no `webServer`. Set `E2E_BASE` to an already-running
loopback worktree frontend and run `pnpm exec playwright test --config
playwright.designer-editing.config.ts` from `e2e/`. The `production-editing` job in
`.github/workflows/designer-browser.yml` builds the frontend, starts that production bundle only on
the GitHub runner, and executes this config with the skip flag and mocked routes. Its Edit as Video case
uses separate source/video design ids to verify the conversion summary, source immutability, timed
save/reopen, and resized video variants without a backend. Never use the mock cookie or
skip flag for unmocked/live tests, and never start the server or Playwright on the production host.
Its gallery cases cover full-library search/sort/pagination, S/M/L density, recent open/apply ordering,
keyboard/touch-safe actions, and preview fallbacks against the production frontend build with mocked APIs.

### Opt-in live provider playback (never default CI)

`99-provider-live-media.spec.ts` and `playwright.provider-live.config.ts` are a separate,
one-worker/zero-retry suite for non-billing playback against an existing QA deployment.
They require **both** `E2E_LIVE_MEDIA=1` and one explicit `E2E_LIVE_CASE`; without either,
every case skips. The config has no auth-setup or seed dependency: pass an existing QA
storage state with `E2E_AUTH_STATE` (default `.auth/admin.json`) and set `E2E_BASE` when
not using `https://app.postmill.ai`. Do not put provider keys in the environment and never
run the destructive seed. The suite blocks generation POSTs and only reuses existing
artifacts; it does not submit paid generations. Logs are limited to provider, model, job
status, sanitized errors, and decoded artifact metadata (never artifact URLs or secrets).

Run from `e2e/` after `pnpm install`. To exercise an existing completed
video job, its queue preview, and the Designer handoff:

```bash
E2E_LIVE_MEDIA=1 \
E2E_LIVE_CASE=studio-completed-video \
E2E_LIVE_PROVIDER=reelfarm \
E2E_LIVE_JOB_ID=<completed-qa-job-id> \
E2E_AUTH_STATE=.auth/admin.json \
E2E_BASE=https://app.postmill.ai \
pnpm exec playwright test --config playwright.provider-live.config.ts
```

To exercise playback and seeking in an existing saved Designer containing a video:

```bash
E2E_LIVE_MEDIA=1 \
E2E_LIVE_CASE=designer-saved-video \
E2E_LIVE_DESIGN_ID=<saved-qa-design-id> \
E2E_AUTH_STATE=.auth/admin.json \
E2E_BASE=https://app.postmill.ai \
pnpm exec playwright test --config playwright.provider-live.config.ts
```

The job/design IDs must belong to the authenticated QA organization. Select one case per
invocation; the other case skips. This config is not referenced by CI or the default
Playwright projects, and the live suite must not be run as part of ordinary mocked E2E
validation.

### Opt-in live Designer acceptance (never default CI)

`live-designer/designer-live.spec.ts` and `playwright.designer-live.config.ts` are a separate,
one-worker/zero-retry acceptance suite. The specs live outside `tests/`, so default Playwright
discovery and the existing non-billing provider-live config never load them. Every case requires
`E2E_LIVE_DESIGNER=1` and one explicit `E2E_LIVE_CASE`; background removal, Magic Grab, and outpaint
also require `E2E_LIVE_GENERATION=1`. A route guard blocks known generation POSTs without that second
opt-in. `E2E_BASE` is mandatory and has no production default. Use an existing deployment and storage
state (`E2E_AUTH_STATE`, default `.auth/admin.json`); do not add provider keys, run seeds or
migrations, or start services for this suite.

Production acceptance requires a third explicit opt-in: when `E2E_BASE` is
`https://app.postmill.ai`, also set `E2E_LIVE_PRODUCTION=1`. Use only the disposable QA organization
and fixtures, even when the deployment is production. Paid operations still need their separate
generation opt-in. Never include this config in ordinary mocked/non-billing E2E validation.

Every design ID must belong to the authenticated organization. Background removal, Magic Grab,
outpaint, Bulk Create, QR insertion, and `.pdesign` reimport modify data, so use **disposable**
fixtures. Implemented cases and their fixture contracts are:

- `background-removal`: an unmasked static image on the first output, optionally selected with
  `E2E_LIVE_ELEMENT_ID`. Verifies Apply, explicit save/reopen, export, and download.
- `magic-grab`: a static source image with a distinct subject. Verifies original-RGB subject pixels,
  reconstructed background, independent movement, save/reopen, export, and exactly one background
  removal plus one Magic Grab request. `E2E_LIVE_PREPARE_RESIZED=1` first uploads the current source
  as `magic-grab-chair-source.jpg`; `E2E_LIVE_PREPARE_RESIZED=reuse` selects an existing library file
  with that name. These branches provision the fixture and are not themselves acceptance evidence.
- `outpaint`: set `E2E_LIVE_OUTPAINT_SCOPE=image` for directional expansion or `page` for whole-page
  expansion. Both check composition, Apply, Undo/Redo, save/reopen, export, and internal-asset
  filtering. For a fresh directional fixture, `E2E_LIVE_PREPARE_FIXTURE=1` imports a modified copy
  using the library's `magic-grab-chair-source.jpg` and requires `E2E_API_ORIGIN` for that lookup;
  this is fixture provisioning, not acceptance. Other API origins come from responses observed by
  the browser, never a hardcoded deployment host.
- `bulk-create`: one static output/page with a named text slot and a named image slot whose existing
  source is an HTTP(S) image and whose fit is unset (so replacement defaults to `cover`). The test
  discovers both slot names from the document. Requires five
  editable designs, five decodable PNGs, five self-contained `.pdesign` archives, and a matching ZIP
  manifest; no row may be dropped or hidden as a partial success. It reimports every archive and
  checks independent text and remapped image references, then reimports `source/template.pdesign`
  and reruns the quoted `source/data.csv` successfully. Mixed-aspect sources must retain real natural
  dimensions and aspect-preserving fit rather than stretching.
- `bulk-create-invalid`: the same fixture. Row five uses a schema-valid but missing image and must
  fail the entire batch with `Row 5` and the transformed `src` schema path. No completed status, ZIP,
  editable design IDs, editable archive IDs, or rendered file IDs are acceptable. Whole-batch
  atomicity is the settled product behavior; do not weaken this gate into row-isolation semantics.
- `qr-code`: a disposable static design with no existing QR code, so decoding identifies the inserted
  code unambiguously. Inserts a QR with independent foreground/background colors, verifies both
  through save/reopen, then checks the 1x exported PNG's decoded value and RGB colors. No generation
  flag is required.
- `sharing`: any saved design. The share input must contain exactly `/media/designer` and the selected
  `designId`, with no other query parameter.
- `preflight`: a low-contrast text element on the second page of a non-initial output; set
  `E2E_LIVE_ELEMENT_ID` to that element. The finding must switch output/page and select the same
  element without the test clicking the layer itself.
- `pdesign`: a saved design containing an editable QR element. Downloads the archive, validates its
  manifest and document, reimports it under a new ID and URL, and confirms the QR remains editable
  after reopening. No generation flag is required.

Multi-output export performance acceptance must run against a production build with browser
screencast recording active. Export every output at 1× and 3×, assert the page remains responsive
and the formats/dimensions/transparency are correct, and cold-reopen a shadow-heavy design to check
both time-to-stable-frame and zero position drift. Static raster previews/exports use the server
renderer sequentially; do not reintroduce full-resolution off-screen Konva stages for this flow.
Reliability acceptance additionally covers a network-throw-then-success render, no blind 4xx/5xx
retry, JPEG 3× without unnecessary reduction, >50 MiB fallback, and upload failure. Completed
output/pages must survive a partial failure; per-output retry must not rerender or duplicate them,
and an upload retry must reuse its cached blob. Diagnostics are limited to stage/output/page/format/
scale/status/kind. Automatic retry is limited to one transient static-render attempt — never upload,
paid video, or provider retries.

Run from `e2e/` after `pnpm install`, supplying the appropriate deployment and
design ID. Example for one authorized background-removal operation on a QA deployment:

```bash
E2E_LIVE_DESIGNER=1 \
E2E_LIVE_CASE=background-removal \
E2E_LIVE_GENERATION=1 \
E2E_LIVE_DESIGN_ID=<disposable-qa-design-id> \
E2E_AUTH_STATE=.auth/admin.json \
E2E_BASE=https://qa-deployment.example.com \
pnpm exec playwright test --config playwright.designer-live.config.ts
```

For non-generation cases, substitute the case and fixture and omit `E2E_LIVE_GENERATION`. For an
explicit production acceptance run, add `E2E_LIVE_PRODUCTION=1`.

### Opt-in live AI Designer acceptance (never default CI)

`live-ai-designer/ai-designer-live.spec.ts` and `playwright.ai-designer-live.config.ts` run one paid
case per invocation. The default `E2E_LIVE_AI_CASE=logo` verifies an original logo and palette, then
requires a text-only revision to preserve every saved media reference. `E2E_LIVE_AI_CASE=subject`
uses a screenshot-guided laptop mockup and captures the delivered design at
`/tmp/qa-ai-subject-laptop.png` for subject/content review. Both need `E2E_LIVE_AI_DESIGNER=1`,
`E2E_LIVE_GENERATION=1`, and `E2E_BASE`; production also needs `E2E_LIVE_PRODUCTION=1`. Use the
disposable QA organization and no paid retries. `E2E_LIVE_BRAND_HEX` optionally overrides `#ff0000`.

Attachment acceptance does not require paid generation: upload an image, a small PDF and CSV content
through the prompt, intake, awaiting-plan and delivered composers, verify the chips and planner/intake
payloads, and prove a second org cannot use those file IDs on start, message, or revise. Component and
gateway/conductor specs must cover accepted-echo chip clearing, rejection/disconnect/timeout restoration,
pre-create invalid start, busy nonce recovery without attachment writes on intake and both revise branches,
reference chips, soft-deleted files, trashed-file restore/permanent delete, repository org filtering, cached
and truncated extraction, legacy-intake recovery, Brand Knowledge without document attachments, and sanitized typed provider recovery (quota/billing, auth,
rate limit, circuit breaker, timeout and outage) with sentinel upstream details absent from chat and logs.
Exercise malformed PDFs, unsupported types, size/count caps, storage failures, and malformed document text
through unit tests. Paid AI acceptance is never needed for upload, extraction, authorization, recovery
mapping or planner-payload verification.

Brand Studio acceptance uses two distinct kits in a disposable QA org: editor management and reload,
org-scoped Knowledge enablement/add/search, General vs Brand Mode persistence, logo save-vs-canvas,
deterministic per-brand/General fonts and server-paginated template/format priority, and AI Designer
selection in the delivered document. Include unassigned legacy/org-wide Knowledge list/delete, the
operator off-switch, disabled-brand cleanup, native external-vector brand filters, bounded by-ID asset
loading, on-demand org-only template pages, and Starter/at-cap font reads. Members/viewers are read-only
and foreign brand/file ids are rejected. Run the complete
non-paid workflow before any optional single-variant paid visual acceptance; paid runs require separate
explicit authorization and no automatic retries.

## Lint

- **One flat config at the repo root only**: `eslint.config.mjs` — **ESLint 9**
  with **eslint-config-next 16** native flat configs spread directly (no
  FlatCompat); exact versions are in the root `package.json`. There are **no per-package `lint` scripts**; run from the root:
  `pnpm exec eslint . --report-unused-disable-directives` (what CI runs).
- Notable rule state: `react/display-name: error`; `@typescript-eslint/no-explicit-any`,
  `no-unused-vars`, `ban-ts-comment` are `off` (tracked mass-refactor debt — do not
  "helpfully" re-enable); `react-hooks/preserve-manual-memoization: warn`.
- **jsx-a11y**: recommended ruleset scoped to `apps/frontend/src/**/*.{js,jsx,ts,tsx}`;
  seven high-volume rules are `warn` (visible, non-blocking): `no-static-element-interactions`,
  `click-events-have-key-events`, `media-has-caption`, `no-autofocus`,
  `label-has-associated-control`, `no-noninteractive-element-interactions`,
  `no-noninteractive-tabindex`. New code should not add to these warning counts.
- **i18next/no-literal-string**: opt-in — `off` by default, `warn` when `I18N_LINT=1`
  (e.g. `I18N_LINT=1 pnpm exec eslint apps/frontend/src`). Off by default because warn-level
  output would flood the SARIF code-scanning gate (~13k alerts).
- **Lockfile release policy**: `.github/actions/check-lockfile-policy` must run before every CI `pnpm install` that permits lifecycle scripts. It checks the root, `e2e`, and `docs` lockfiles, each against its own `pnpm-workspace.yaml`; exclusions for an e2e-only or docs-only bump belong in that project's `pnpm-workspace.yaml`. Any new pnpm project installed in CI with scripts needs its own checker line in the action. The checker uses the vendored `tools/lockfile-yaml.mjs` parser, so it needs no dependencies from the lockfile under review. `tools/check-lockfile-policy.mjs`, `tools/lockfile-yaml.mjs`, and `tools/check-vendored-lockfile-sync.mjs` must remain byte-identical with postmill-templates: port every change to both repositories in the same change set and run `node --test tools/check-lockfile-policy.test.mjs tools/check-vendored-lockfile-sync.test.mjs` in each. CI runs `node tools/check-vendored-lockfile-sync.mjs postmill-ai/postmill-templates`. Pull requests compare against a same-named branch in the other repository when present, otherwise `main`; pushes and merge-queue runs compare against the other `main`. Open both PRs on the same branch name, merge postmill-templates first, merge postmill-app, then rerun the postmill-templates `main` workflow, which compares against the old app `main` until the app lands. After the second merge, rerun other affected PRs' sync checks in both repositories because they can also fail during the merge window. Because postmill-templates is private, configure `VENDORED_LOCKFILE_SYNC_TOKEN` with contents read access to both repositories as both an Actions and Dependabot secret. On app pull requests without the token, CI skips with a warning only when none of the three synchronized files changed; tokenless changes to those files and all push and merge-queue runs fail closed. Policy exclusions are exact `name@version` selectors only. Push runs use `event.before` only on the default branch; other pushes compare against the default branch so follow-up commits cannot skip an earlier branch change.
- **CI**: tests + lint live in `.github/workflows/test.yml` (workflow `Test`; job `lint`
  runs plain eslint, `pnpm run typecheck:providers`, and `pnpm run typecheck:frontend-specs`;
  the frontend spec gate covers every frontend spec/test file with no exclusions; the `unit` matrix runs
  each Vitest root once on its own runner, the six covered roots with `--coverage` only and
  sdk + extension plain; job `db` runs `test:int`, the migration gates and the tooling tests; job
  `test` is the required check and passes only when `unit` and `db` both succeed). Test, Build
  and Boot Guard run on pull requests, the merge queue and pushes to `main`/`release/**` only.
  The Docs workflow runs the lockfile policy check, frozen docs install, and VitePress build for
  docs-affecting pull requests and landing-branch pushes. A newer commit on a PR cancels its
  in-flight runs. A new Vitest root needs a `unit` matrix
  entry in `test.yml` as well as the root `test` script. `.github/workflows/eslint.yml`
  (workflow `ESLint`) is a separate **required status check** that uploads SARIF to GitHub
  code scanning, stripping directive-suppressed and `react-hooks/*` + `jsx-a11y/*` results
  before upload.
  Separate path-filtered Docker workflows build the production, development, development-live, and
  render images when their files change. Pnpm lockfile changes select each image that installs them;
  production also runs the entrypoint smoke test. Images are loaded locally without a registry login
  or push. These checks are advisory because they are path-filtered and not required. Newer PR commits
  cancel the previous run in each workflow.

### Generated-artifact drift gates

Four artifacts are generated but **committed**, so CI re-runs each generator with `--check` and
fails if the committed copy disagrees with the code. Re-run the generator and commit its output —
never hand-edit the artifact.

| Gate | Workflow | Refresh with |
|---|---|---|
| Studio descriptor metadata + generated default-settings fields | `test.yml` — "Studio descriptor metadata drift gate" | `node tools/codegen/generate-studio-descriptor-registry.mjs` |
| Replicate catalog metadata | `test.yml` — "Replicate catalog metadata drift gate" | `node tools/codegen/snapshot-replicate-catalog.mjs --offline` (tokenless/offline: preserves committed fields; a live run needs `REPLICATE_API_TOKEN`) |
| Destructive schema diff | `test.yml` — "Destructive schema guard (vs origin/main)" | n/a — fix the migration, or set `ALLOW_DESTRUCTIVE_SCHEMA` |
| `openapi.yml` | `boot-guard.yml` — "OpenAPI drift gate" | `pnpm run build:backend && pnpm run openapi:generate` |

The OpenAPI gate lives in `boot-guard.yml` rather than `test.yml` because building the document
constructs `AppModule`, which instantiates every provider and therefore needs Postgres, Redis and
`JWT_SECRET` — only the boot-guard job provisions all three.

A generator that depends on paths must be **deterministic**: anything randomly seeded at
class-definition time (a `makeId()` in a decorator, say) leaks into the artifact and makes the gate
fail on every run. See `libraries/nestjs-libraries/src/dtos/auth/matches.property.validator.ts` for
the pattern that replaced one such case.

### Deployment config gate

`railway.toml` pins Node through nixpacks' `nixPkgs`; it is not covered by the pnpm/CI toolchain
version. `test.yml` step "Railway Node version matches engines.node" runs
`node tools/deploy/check-node-version.mjs`, which fails when the pinned `nodejs_<major>` disagrees
with the root `package.json` `engines.node` lower bound. Update both in the same change when bumping
Node.

## CI system packages

Every workflow that installs apt packages must use the shared composite action
`.github/actions/install-apt-packages` — never its own `apt-get` block. The action repairs the
runner's package sources *before* the first `apt-get update`: GitHub images sometimes start with no
Ubuntu sources at all (`ubuntu26/20261207.23`), and unneeded third-party lists such as
`packages.microsoft.com` can answer 403, which failed ~20 previously-green PRs on re-run. Concretely
it recreates `/etc/apt/sources.list.d/ubuntu.sources` (deb822; codename, `main restricted universe
multiverse`, Ubuntu keyring) when it is missing, ensures `universe` is enabled in an existing
`ubuntu.sources` (the renderer needs `ffmpeg`), and disables every apt list whose URLs are not Ubuntu,
then installs with the historical bounded timeouts and one `archive.ubuntu.com` fallback. The source
repair only runs on Ubuntu runners (other distros are left untouched); the install step still runs.
Pass job-specific packages with `with: packages: ...` (the renderer job adds `ffmpeg`).
`.github/workflows/apt-sources-recovery.yml` reproduces a source-less runner, an existing source
without `universe`, a broken third-party list, and a non-Ubuntu (`debian:bookworm`) container **on**
every change to the action, on `merge_group`, and weekly on a schedule; keep it green.

## Checklist

- [ ] Specs co-located as `*.spec.ts` (unit) / `*.int-spec.ts` (DB or recorded-fixture integration), matching the package's include globs — frontend specs must land inside the `apps/frontend/vitest.config.ts` allowlist.
- [ ] Relevant package suites green: `vitest run --root <pkg>`; full sweep `pnpm run test` before pushing.
- [ ] Coverage not regressed below the ratchet floors (`pnpm run test:coverage`); never lower a threshold to go green.
- [ ] `maxWorkers: 1` preserved for DB-harness / mock-sensitive packages.
- [ ] New provider: passes conformance + metadata specs automatically once registered in `providers.generated`; add an `*.int-spec.ts` with recorded fixtures via `makeCtx`/`res`, and `// UNVERIFIED vs live key:` where shapes are docs-derived; OAuth state from `makeOauthState()`.
- [ ] Frontend SWR specs wrapped in `<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>`; dashboard hooks have sibling specs.
- [ ] `pnpm exec eslint . --report-unused-disable-directives` clean from the repo root; no new jsx-a11y warnings; no per-package lint scripts introduced.
