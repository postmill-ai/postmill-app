# Developer Documentation

Technical documentation for developers working on the Postmill codebase. This directory covers architecture, conventions, and infrastructure — everything you need to contribute effectively.

**Target audience:** Developers contributing to the Postmill monorepo (NestJS backend + Inngest job handler, Next.js frontend, shared libraries, Prisma).

---

## API surfaces at a glance

| Surface | Base path | Description |
|---|---|---|
| Public API v1 | `/public/v1` | REST API for integrations, posts, media, and the full analytics surface (`/public/v1/analytics/*`) — used by the dashboard, n8n, Zapier, and the SDK. |
| MCP Server | MCP protocol | AI agent tools exposed via Model Context Protocol. |

---

## Stability commitments

- **Schema** — `prisma migrate deploy` is the migration method. Additive changes (nullable columns, defaulted columns) are safe. Renames and drops require an expand-contract plan.
- **AI provider resolution** — no env-var fallback. Per-tenant configuration through `AIOrgProviderConfig`.
- **Provider framework** — the kernel is the sole resolution path; there are no parallel registries or kill switches.

---

## Page index

| Page | Description |
|---|---|
| [Local Development](./local-development.md) | Get the stack running locally with minimal resources: Docker profiles, feature flags, memory guidance. |
| [Architecture](./architecture.md) | High-level monorepo architecture, app/library layout, data flow. |
| [AI Architecture](./ai-architecture.md) | Pluggable multi-provider AI layer: `AIModelProvider`, categories, surfaces, adapters, governance services. |
| [Agent Architecture](./agent-architecture.md) | The `/agents` chat agent (Mastra + CopilotKit): specialists, tools, human-in-the-loop confirmation. |
| [Dashboard](./dashboard.md) | The `/dashboard` command center: endpoints, attention probes, caching, daily brief. |
| [Designer](./designer.md) | The native canvas Designer, the `DesignerDoc` contract, and the AI Designer pipeline. |
| [Database](./database.md) | Prisma schema management, migrate-deploy workflow, repository-only access, encryption at rest. |
| [Data Model](./data-model.md) | Prisma models grouped by domain with keys and relationships. |
| [Backend Conventions](./backend-conventions.md) | NestJS layering (Controller → Service → Repository), DTO validation, CSRF, security invariants. |
| [Frontend Conventions](./frontend-conventions.md) | Next.js App Router structure, SWR data fetching, Tailwind 4 styling, capability-aware UI. |
| [Provider Framework](./provider-framework.md) | Kernel, identity triple, versions, catalog/health APIs. |
| [Provider Versions](./provider-versions.md) | Live provider catalog grouped by domain. |
| [Integrations](./integrations.md) | The channel-integration model: `IntegrationManager`, credential resolution, capability matrix, per-channel VPN egress. |
| [Public API v1](./public-api.md) | Public REST API endpoints for third-party integrations and automation. |
| [Analytics API](./analytics-api.md) | Unified multi-channel analytics API under `/public/v1/analytics/*` with snapshot-based data. |
| [MCP](./mcp.md) | Model Context Protocol server entrypoints, auth, rate limiting. |
| [OAuth Apps](./oauth-apps.md) | OAuth application registration and management. |
| [Postmill ID](./postmill-id.md) | "Sign in with Postmill" — the first-party SSO federation relying-party contract. |
| [Template Store Integration](./template-store-integration.md) | Template installs from the Postmill template store, outbound store pairing, and selling designs. |
| [API Keys](./api-keys.md) | Per-user, per-organization API keys (`pm_live_…`) for the Public API and MCP. |
| [Payment Providers](./payment-providers.md) | Writing a payment provider for the `payments` kernel domain. |
| [Plugs](./plugs.md) | Automation hooks (auto plugs and post plugs) for social channel providers. |
| [SDK](./sdk.md) | Official `@postmill-ai/postmill-sdk` Node.js SDK for the Public API. |
| [Webhooks](./webhooks.md) | Webhook configuration, dispatch, and SSRF-safe delivery. |
| [Adding a Provider](./adding-a-provider.md) | Step-by-step guide for adding a new social channel provider. |
| [Adding an AI Adapter](./adding-an-ai-adapter.md) | Guide for implementing a new AI provider adapter. |
| [Adding a Media Studio](./adding-a-media-studio.md) | Descriptor + adapter + route recipe for the studio-kit. |
| [Testing](./testing.md) | Vitest per-package configuration, co-located specs, CI workflow. |
| [Setup Gate](./setup-gate.md) | The `/setup` onboarding wizard (including organization import) and gate semantics. |
| [Contributing](./contributing.md) | Ground rules, invariants, PR workflow, review checklist. |
| [Glossary](./glossary.md) | Terminology used across the codebase. |

---

## Related docs

| Page | Location | Description |
|---|---|---|
| AI Tools (user guide) | [../user-guide/ai-tools.md](../user-guide/ai-tools.md) | End-user view of AI features. |
| Supported Channels | [../user-guide/supported-channels.md](../user-guide/supported-channels.md) | User-facing capability matrix for social channels. |
| Operations Guide | [../operations-guide/](../operations-guide/) | Self-hosting, deployment, monitoring. |

---

## Repository layout (quick reference)

```
apps/
  backend/         NestJS REST API — thin controllers + module wiring + Inngest handler
  frontend/        Next.js (App Router) + React — port 4200
  extension/       Browser extension
  commands/        CLI commands
  sdk/             Published SDK

libraries/
  nestjs-libraries/    Core backend logic, Prisma schema, repositories
  helpers/             Shared utilities, useFetch hook
  react-shared-libraries/  Shared React components
  providers/           Provider kernel + per-provider packages

tools/               Repo-owned tooling (not a workspace)
  db/                Migration/backfill helpers + the CI schema gates
  codegen/           Generators whose output is committed and drift-gated

docker/              Dockerfiles, dev compose files, nginx.conf, entrypoints
e2e/                 Playwright suite + seed data

Dockerfile           Pinned at the root: the image CI publishes
docker-compose.yaml  Pinned at the root: the self-hoster quick-start
openapi.yml          Generated from the controllers — never hand-edited
```

Root `scripts/` is maintainer-local and gitignored; a fresh clone does not have it. Anything CI or a
documented workflow needs lives in `tools/`.

> Verified against v1.7.0
