# CreatorKit • Postmill conversion plan

16 December 2026 · Upstream package version 1.6.0 · [Repository](https://github.com/postmill-ai/postmill-app)

**Decision.** Keep the Next.js frontend, NestJS services, Prisma database, provider adapters and Inngest jobs in one fork. Sell access by organization. Assume one operator-owned brand and a shared deployment with many independent customers. CreatorKit is a working name. Brand availability is unverified. Customer-specific white labelling is a separate option below.

**Scope.** Targeted static review of source, configuration and project guidance. The appendix links 61 files retrieved from the default branch. I examined selected code paths and searched for relevant references. This is not an exhaustive review of every file, a deployed test, or a legal opinion. Search results pointed to revision `21505377e1fdb4560b26856d86c9ab19465953c4`. Individual file reads used the default branch. Pin a release before implementation and recheck line numbers. All changes below are proposed.

## 1. Establish ownership and release controls

- Create an operator-controlled fork with upstream history, a separate staging deployment, your own container registry and a protected release branch. Keep upstream as a read-only remote. Record the upstream SHA in every release. Test merges against restored staging data.
- Retain LICENSE, upstream authorship, third-party notices and required interactive legal notices. Identify changed files and dates. For a modified network service, prominently offer every remote user free access to the corresponding source of that deployed version under AGPLv3 section 13. Link the release source, build scripts and sample configuration from login, app, shared views and About. Keep secrets, credentials and user data out of release archives. Review bundled fonts, templates and media separately. See [licence](https://github.com/postmill-ai/postmill-app/blob/main/LICENSE).
- Your company can own the new brand, domains, infrastructure and original contributions subject to licence obligations. The fork does not transfer upstream copyrights. For a closed proprietary fork, resolve separate licensing with the rights holders before investing.
- Establish company accounts for DNS, Git, registry, email, OAuth applications, payments, storage, monitoring and backups. Require MFA for operators. Replace upstream publish workflows, signing keys, package destinations and incident contacts before enabling release automation.

## 2. Replace customer-facing identity

Create a shared, server-validated brand configuration with product name, company, public origin, API origin, support email, documentation, privacy, terms, source URL, assets and theme tokens. Pass only public fields to Next.js. The names are proposed. The repository has no verified single switch that does all this.

| Source location | Action and acceptance check |
|---|---|
| apps/frontend/src/app/(app)/layout.tsx around 64–70 | Replace default title, favicon and hardcoded Datafast domain. Leave tracking off until it is configured for your site. Check route titles that override layout metadata. |
| apps/frontend/src/app/(provider)/layout.tsx, share/layout.tsx and (extension)/layout.tsx | Check login, account connection, public shares and extension pages separately. Verify browser tabs, previews and error pages while signed out. |
| apps/frontend/src/components/auth/register.tsx 336–345 | Replace upstream terms and privacy links with published operator policies. Add deletion, retention, refund and support pages. Record policy version where appropriate. |
| components/setup/setup-wizard.tsx 151–229 | Replace upstream support contact, product copy and help URL. Update translation keys and fallbacks in every supported language. |
| app/(app)/integrations/social/meta/data-deletion/route.ts 49 | Replace the support mailbox. Keep callback contracts intact. Verify deletion status with a test account. |
| components/new-layout/user-avatar-menu.tsx, public-api/public.component.tsx, developer/developer.component.tsx | Point help, CLI, MCP and OAuth documentation at maintained instructions for your API. |
| components/layout/dubAnalytics.tsx and media-tools/designer/actions.ts | Review referral attribution and designer help links. Remove operator tracking you do not own. |
| media-tools/designer/sell-design/sell-design-dialog.tsx 186 | The fallback store belongs to Postmill. Decide whether to support an external marketplace. Hide publishing until terms, OAuth pairing, ownership and payouts are settled. Keep local templates available. |
| apps/sdk/src/index.ts and apps/extension/manifest.json | SDK defaults to api.postmill.ai. Require your API URL or set your verified endpoint. Change extension name, description, host permissions, icons, store listing and extension ID. Test both with a clean profile. |
| libraries/nestjs-libraries/src/database/prisma/subscriptions/pricing.ts 73–136 | Replace all eight add-on product labels. Verify generated products, hosted checkout, receipts, invoices and customer portal. Existing vendor catalog entries may need separate updates. |

Frontend paths beginning with app/ or components/ are relative to apps/frontend/src. Run a case-insensitive search for Postmill, postmill.ai, upstream support mailboxes, OAuth display names, logos and deep links. Inspect email HTML, invitation, verification, notification, password reset, generated exports, social previews, mobile links, API specs, CLI, screenshots and documentation. Classify hits as display text, external destination, internal identifier or legal attribution. Preserve compatible package imports, database keys, migration history, webhook contracts, event names and licence notices. Fail CI on unexpected external destinations with a reviewed allowlist.

## 3. Organizations, access and customer lifecycle

**Keep the existing model.** schema.prisma already defines Organization, User, UserOrganization, AppRole, Permission, AppRolePermission, Subscription, PaymentEvent, ApiKey, AuditLog and Session. A user can belong to multiple workspaces. Treat Organization as the tenant and bill it once. Keep creator-facing brand kits distinct from the service brand.

1. Register, verify email, then create one organization and owner membership transactionally. Accept invitations into the intended organization without creating duplicate billing accounts. Limit workspace creation to prevent repeated trial abuse. Ensure the last owner must transfer ownership before leaving.
2. In libraries/nestjs-libraries/src/auth/auth-context.resolver.ts the resolver filters disabled memberships, then falls back to the first available organization when an explicit choice does not match. Preserve a default when no selector is sent. Reject stale or unauthorized explicit selectors on writes and prompt the user to reselect. This is a wrong-workspace risk, not proof of cross-tenant access.
3. Keep apps/backend/src/services/auth/auth.middleware.ts and public.auth.middleware.ts separate. Scope reads, joins, counts, exports, updates and deletes by resolved organization and resource identity. For child records without an organization column, join through the verified parent. Scope cache keys, websocket rooms, vector indexes, background requests and file paths too.
4. In services/auth/rbac/org-rbac.guard.ts the missing-metadata path allows access. Non-cookie credentials follow their own authorization path. Require explicit permissions for sensitive reads and mutations. Review INTENTIONALLY_UNGATED in api/routes/__tests__/rbac-coverage.spec.ts. Test plan entitlement and role permission independently. A paid editor must not acquire owner privileges.
5. Test API keys, OAuth scopes, MCP, public shares and scheduled jobs independently of browser roles. Bind credentials to a workspace, revoke promptly, recheck permissions after membership changes and prevent stale jobs from publishing after disconnection.
6. Restrict platform support access. Use named admins, MFA, short-lived impersonation, visible banners and audit entries with actor, tenant, reason and outcome. Never display raw tokens. Build missing operator views for customer status, quota usage, subscription repair, failed jobs, consent and deletion. Use the same domain services as the customer UI.
7. On cancellation retain data per policy and prevent new paid work after entitlement expiry. On deletion revoke tokens, stop queued work, disable shares and keys, remove files, embeddings and caches, then purge database records according to retention obligations. Support export before deletion. Test a user who belongs to two organizations.

## 4. Remove mandatory AI setup for ordinary creators

The UI requires an active LLM in setup-wizard.tsx at 81, 118–123, 144 and 273. The backend also checks getActiveProvider in libraries/nestjs-libraries/src/database/prisma/organizations/organization.service.ts at 266–272. Hiding one step will leave setup blocked.

- Add an optional AI choice to the wizard. Update validation, Next, Finish, skipped steps and translated messages together. Retain settings.update authorization in apps/backend/src/api/routes/setup.controller.ts. Allow completion without AI server-side. Persist setup completion using the existing repository.
- Keep AI provider settings per organization. Gate only AI-dependent actions and explain how to connect a key. A new creator must reach the dashboard, connect YouTube and schedule a post without providing an LLM key.
- For managed AI later, add an explicit provider resolution policy, secret storage, plan budgets, per-job reservations, usage reconciliation, model allowlists and a spend cutoff. Do not silently use one customer's key for another. Test removal of the last provider after setup.

## 5. Billing and INR

**Launch blocker.** No configured payment provider means billing is disabled. permissions.service.ts grants requested plan abilities in this mode. pricing.ts sets SELF_HOST_PLAN to AGENCY. Merely editing the fallback tier leaves other enforcement paths bypassed. Add a production startup check for your paid deployment that requires a complete, validated payment configuration. During setup keep signups private.

| Tier | Monthly USD | Channels | Seats | Exports | Storage GB | Competitors |
|---|---:|---:|---:|---:|---:|---:|
| Starter | 9 | 3 | 1 | 15 | 1 | 1 |
| Pro | 29 | 10 | 3 | 60 | 5 | 5 |
| Team | 99 | 30 | 10 | 200 | 20 | 10 |
| Agency | 249 | 100 | 25 | 600 | 100 | 50 |

These are upstream defaults. Measure storage, rendering time, API quota and support costs before setting rupee prices. Keep the four paid tiers for the first release. If you need permanent free access, implement a distinct free entitlement in the database enum or a deliberate unsubscribed policy. Update plan maps, checks, public API, background jobs, pricing UI, downgrade behavior and tests. Do not enable free access by removing payment keys.

1. Keep libraries/helpers/src/billing/payments.env.ts as the provider switch. It currently registers Stripe, PayPal, Apple and Google. Configure a supported eligible provider for the shortest path. Razorpay is custom work. References in tests and documentation are not a working adapter.
2. For Razorpay implement libraries/providers/razorpay/src/v1/payments.adapter.ts against libraries/providers/kernel/src/domains/payments.ts. Register the provider in the kernel and env table, regenerate registries, and expose only public checkout settings via apps/frontend/src/app/payments.vars.ts. Proposed inputs are RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET.
3. In libraries/nestjs-libraries/src/payments/payments.service.ts at 145–160, both plans and add-ons use USD. Introduce an explicit catalog keyed by market, tier, cycle and currency. Use integer amounts in minor units throughout. ₹149 is 14,900 paise. Never reinterpret an existing USD amount as INR or multiply an already minor-unit amount by 100. Check provider types, database records, receipts, rounding, tax display, coupons, refunds and old subscriptions.
4. Bind checkout to the authenticated organization and a server-controlled catalog ID. Verify signed webhooks, deduplicate by provider and event ID, and use the existing applyEvent path. Confirm plan, amount, currency and subscription ownership. Never grant access on a browser redirect alone. Reconcile missed events. Test duplicate, delayed, reordered, cancelled, failed and refunded payments.
5. Retain effective.limits.ts for base plan plus add-ons. Reserve capacity atomically before committing expensive work. Release failed reservations and charge successful retries once. Cover channels, seats, storage, scheduling, export jobs, AI and watchlists. Test changing tiers while over quota without deleting content.

## 6. Keep the feature set and verify each module

| Module | Change or configuration | Release evidence |
|---|---|---|
| YouTube | Create operator OAuth credentials for Data and Analytics APIs. Review scopes, consent, verification and actual project quotas. | Two test channels authorize, refresh, import analytics and disconnect independently. |
| Facebook and Instagram | Register separate redirect flows for Facebook Pages, Instagram via Facebook and standalone Instagram as offered. Configure deletion callbacks and complete applicable review. | An external tester connects each supported account type and revokes it. |
| Other social adapters | Preserve adapter identifiers. Enable each channel only after setting credentials, callback, scopes, approved actions and rate limits. Allow tenant overrides only to authorized admins. | Per-channel matrix for login, publish, comments, analytics, refresh and disconnect. Label unsupported actions. |
| Analytics and competitors | analytics-collection.ts schedules a 02:00 UTC daily sweep with per-org fan-out. Show last sync and partial data. Respect API data policies, retention and quota. | Distinguish missing data from zero. A failed provider does not block other tenants. |
| Planner, campaigns, drafts and approvals | Keep posts.controller.ts and post-publish.ts. Bind every destination and media reference to the current organization. Store user time zone and UTC delivery. | Reschedule, cancel, retry and recover from worker restart without double publication. |
| Inbox, comments, notifications and communications | Keep provider-specific signatures and tenant routing. Set sender identity, unsubscribe preferences and templates. | Duplicate deliveries are safe. Replies use the intended channel. |
| Media and storage | Validate private object delivery, upload limits, signed URLs, organization prefixes, deletion and accounting. Check S3_PUBLIC_URL before exposing original media. | A private draft stays inaccessible from a second account and signed URLs expire. |
| Image and video designer | Keep design versions, exports, brand kits, templates and collaboration. Bound render concurrency. Audit fonts, stock, music and generated-media rights. | Test upload, cross-device editing, failed render retry and plan counters. |
| Shares and template store | Keep read-only links revocable. Use expiring capabilities for sensitive shares. Decide separately on external template-store federation. | Revocation takes effect immediately. Shared views disclose only selected data. |
| AI, knowledge and agents | Keep customer keys encrypted, scope retrieval to the tenant, require permission before write-capable tools, meter paid calls. | Non-AI users work normally. An agent cannot retrieve another organization's content. |
| Public API, SDK, OAuth apps, MCP and webhooks | Set API origins and docs. Review scopes, rate limits, signing, key rotation and callback validation. | Test revoked tokens, reduced scopes, separate API tenants and provider outages. |
| Short links, QR and analytics shares | Configure your domain, abuse reporting, link ownership, destination checks and retention. | Generated URLs resolve to your host. Deleted links stop working. |
| Extension, SSO and mobile clients | Register distinct client IDs, origins, deep links and signing identities for every client actually shipped. | Clean install, login, connection and logout work on each supported surface. |

**Feature boundaries.** These are implementation and verification tasks. They do not certify that every provider supports every capability. Dedicated TubeBuddy keyword-volume data, automatic long-video clipping, creator sponsorship CRM, professional media kits and creator invoicing were not verified as complete native modules. Treat them as separate backlog items. SaaS billing invoices and creators invoicing their sponsors are different workflows.

## 7. Production deployment

- Fork the root docker-compose.yaml. The sample uses an upstream latest image, literal example credentials, public port 4007 mapped to 5000, PostgreSQL and an external REDIS_URL. Build and pin your own image by digest. Replace every sample secret, limit the port to loopback behind Caddy, use persistent volumes and keep databases private.
- Explicitly pass variables to the container. Compose interpolation alone does not pass every .env entry, and literal environment entries can override env_file. Verify effective values without printing secrets. Use one public HTTPS origin, its routed /api endpoint and the actual internal address. Confirm proxy behavior for OAuth, scheduled jobs, large media, webhooks and websockets.
- Set a long random JWT_SECRET and independent 32-byte ENCRYPTION_KEY at first installation. Preserve both in encrypted recovery storage. Plan re-encryption before changing a key on an existing deployment. Keep development security flags off. Wire SMTP, SPF/DKIM, support and admin notifications.
- Configure production Inngest event and signing keys, route and origin. Verify a real scheduled job. Use S3-compatible storage or backed-up local volumes. Test R2 upload, range requests and deletion before depending on it. Add render concurrency and storage limits on a small VPS.
- Use staging OAuth apps and payment sandbox accounts. Back up PostgreSQL, object data and configuration. Restore into isolation before release. Monitor job age, publication failures, OAuth refresh, webhook lag, storage growth, database pool and per-tenant spend. Remove tokens and private content from logs.
- For tenant-specific white labelling later, add a unique verified domain mapping and optional workspace theme with DNS ownership validation, TLS, host-bound sessions and approved return origins. Keep operator legal identity visible. Do not let tenants supply arbitrary scripts or dynamically redirect OAuth to unverified hosts.

## 8. Release sequence and acceptance criteria

1. **Private staging** — Pin source and image, verify licence notices, change identity, correct deployment variables and restore a backup. Require an explicit production billing mode.
2. **Two-tenant beta** — Create test workspaces A and B, owners, a viewer and a member of both. Test signup without AI, invitation, explicit switching, removal, last-owner transfer, isolation of private data and exports, and disabling a workspace with queued posts. Verify API, web, jobs and realtime paths. Check that a stale selection cannot silently write to the other workspace.
3. **Paid beta** — Run billing sandbox tests, plan limits, upgrade, downgrade, failure, refund and cancellation. Test concurrent final-slot requests. Check that loss of payment configuration prevents startup or paid actions. Reconcile provider transactions with local records.
4. **Public release** — Enable approved channels in batches. Run type checks, repository unit tests, integration tests on disposable databases and browser journeys. Rehearse rollback with compatible migrations. Publish exact corresponding source and test the link signed out. Review privacy, taxes and payment obligations for your operating jurisdiction.
5. **Ongoing** — Track upstream security updates, rebuild from reviewed commits and rerun billing, isolation, OAuth and publishing suites. Track creator activation, successful scheduled posts and cost per active paying workspace.

## Appendix • Files retrieved

Links open upstream source. Default-branch contents may change. The presence of a test file means it was available for review, not that the suite passed.

- [.env.example](https://github.com/postmill-ai/postmill-app/blob/main/.env.example)
- [AGENTS.md](https://github.com/postmill-ai/postmill-app/blob/main/AGENTS.md)
- [LICENSE](https://github.com/postmill-ai/postmill-app/blob/main/LICENSE)
- [README.md](https://github.com/postmill-ai/postmill-app/blob/main/README.md)
- [agents/backend.md](https://github.com/postmill-ai/postmill-app/blob/main/agents/backend.md)
- [agents/billing.md](https://github.com/postmill-ai/postmill-app/blob/main/agents/billing.md)
- [agents/providers/payments.md](https://github.com/postmill-ai/postmill-app/blob/main/agents/providers/payments.md)
- [agents/security.md](https://github.com/postmill-ai/postmill-app/blob/main/agents/security.md)
- [apps/backend/src/api/api.module.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/backend/src/api/api.module.ts)
- [apps/backend/src/api/routes/__tests__/rbac-coverage.spec.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/backend/src/api/routes/__tests__/rbac-coverage.spec.ts)
- [apps/backend/src/api/routes/auth.controller.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/backend/src/api/routes/auth.controller.ts)
- [apps/backend/src/api/routes/billing.controller.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/backend/src/api/routes/billing.controller.ts)
- [apps/backend/src/api/routes/integrations.controller.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/backend/src/api/routes/integrations.controller.ts)
- [apps/backend/src/api/routes/media.controller.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/backend/src/api/routes/media.controller.ts)
- [apps/backend/src/api/routes/posts.controller.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/backend/src/api/routes/posts.controller.ts)
- [apps/backend/src/api/routes/roles.controller.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/backend/src/api/routes/roles.controller.ts)
- [apps/backend/src/api/routes/setup.controller.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/backend/src/api/routes/setup.controller.ts)
- [apps/backend/src/app.module.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/backend/src/app.module.ts)
- [apps/backend/src/inngest/functions/analytics-collection.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/backend/src/inngest/functions/analytics-collection.ts)
- [apps/backend/src/inngest/functions/post-publish.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/backend/src/inngest/functions/post-publish.ts)
- [apps/backend/src/main.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/backend/src/main.ts)
- [apps/backend/src/services/auth/auth.middleware.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/backend/src/services/auth/auth.middleware.ts)
- [apps/backend/src/services/auth/permissions/permissions.ability.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/backend/src/services/auth/permissions/permissions.ability.ts)
- [apps/backend/src/services/auth/permissions/permissions.service.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/backend/src/services/auth/permissions/permissions.service.ts)
- [apps/backend/src/services/auth/public.auth.middleware.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/backend/src/services/auth/public.auth.middleware.ts)
- [apps/backend/src/services/auth/rbac/org-rbac.guard.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/backend/src/services/auth/rbac/org-rbac.guard.ts)
- [apps/extension/manifest.json](https://github.com/postmill-ai/postmill-app/blob/main/apps/extension/manifest.json)
- [apps/frontend/src/app/(app)/integrations/social/meta/data-deletion/route.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/frontend/src/app/%28app%29/integrations/social/meta/data-deletion/route.ts)
- [apps/frontend/src/app/(app)/integrations/social/meta/meta-callback.proxy.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/frontend/src/app/%28app%29/integrations/social/meta/meta-callback.proxy.ts)
- [apps/frontend/src/app/(app)/layout.tsx](https://github.com/postmill-ai/postmill-app/blob/main/apps/frontend/src/app/%28app%29/layout.tsx)
- [apps/frontend/src/app/(extension)/layout.tsx](https://github.com/postmill-ai/postmill-app/blob/main/apps/frontend/src/app/%28extension%29/layout.tsx)
- [apps/frontend/src/app/(provider)/layout.tsx](https://github.com/postmill-ai/postmill-app/blob/main/apps/frontend/src/app/%28provider%29/layout.tsx)
- [apps/frontend/src/app/payments.vars.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/frontend/src/app/payments.vars.ts)
- [apps/frontend/src/app/share/layout.tsx](https://github.com/postmill-ai/postmill-app/blob/main/apps/frontend/src/app/share/layout.tsx)
- [apps/frontend/src/components/auth/register.tsx](https://github.com/postmill-ai/postmill-app/blob/main/apps/frontend/src/components/auth/register.tsx)
- [apps/frontend/src/components/developer/developer.component.tsx](https://github.com/postmill-ai/postmill-app/blob/main/apps/frontend/src/components/developer/developer.component.tsx)
- [apps/frontend/src/components/layout/dubAnalytics.tsx](https://github.com/postmill-ai/postmill-app/blob/main/apps/frontend/src/components/layout/dubAnalytics.tsx)
- [apps/frontend/src/components/media-tools/designer/actions.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/frontend/src/components/media-tools/designer/actions.ts)
- [apps/frontend/src/components/media-tools/designer/sell-design/sell-design-dialog.tsx](https://github.com/postmill-ai/postmill-app/blob/main/apps/frontend/src/components/media-tools/designer/sell-design/sell-design-dialog.tsx)
- [apps/frontend/src/components/new-layout/user-avatar-menu.tsx](https://github.com/postmill-ai/postmill-app/blob/main/apps/frontend/src/components/new-layout/user-avatar-menu.tsx)
- [apps/frontend/src/components/public-api/public.component.tsx](https://github.com/postmill-ai/postmill-app/blob/main/apps/frontend/src/components/public-api/public.component.tsx)
- [apps/frontend/src/components/setup/setup-wizard.tsx](https://github.com/postmill-ai/postmill-app/blob/main/apps/frontend/src/components/setup/setup-wizard.tsx)
- [apps/frontend/src/proxy.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/frontend/src/proxy.ts)
- [apps/sdk/src/index.ts](https://github.com/postmill-ai/postmill-app/blob/main/apps/sdk/src/index.ts)
- [docker-compose.yaml](https://github.com/postmill-ai/postmill-app/blob/main/docker-compose.yaml)
- [docs/developer-docs/payment-providers.md](https://github.com/postmill-ai/postmill-app/blob/main/docs/developer-docs/payment-providers.md)
- [docs/operations-guide/scaling.md](https://github.com/postmill-ai/postmill-app/blob/main/docs/operations-guide/scaling.md)
- [docs/operations-guide/subscriptions.md](https://github.com/postmill-ai/postmill-app/blob/main/docs/operations-guide/subscriptions.md)
- [libraries/helpers/src/billing/payments.env.ts](https://github.com/postmill-ai/postmill-app/blob/main/libraries/helpers/src/billing/payments.env.ts)
- [libraries/nestjs-libraries/src/auth/auth-context.resolver.ts](https://github.com/postmill-ai/postmill-app/blob/main/libraries/nestjs-libraries/src/auth/auth-context.resolver.ts)
- [libraries/nestjs-libraries/src/database/prisma/organizations/organization.repository.ts](https://github.com/postmill-ai/postmill-app/blob/main/libraries/nestjs-libraries/src/database/prisma/organizations/organization.repository.ts)
- [libraries/nestjs-libraries/src/database/prisma/organizations/organization.service.ts](https://github.com/postmill-ai/postmill-app/blob/main/libraries/nestjs-libraries/src/database/prisma/organizations/organization.service.ts)
- [libraries/nestjs-libraries/src/database/prisma/schema.prisma](https://github.com/postmill-ai/postmill-app/blob/main/libraries/nestjs-libraries/src/database/prisma/schema.prisma)
- [libraries/nestjs-libraries/src/database/prisma/subscriptions/effective.limits.ts](https://github.com/postmill-ai/postmill-app/blob/main/libraries/nestjs-libraries/src/database/prisma/subscriptions/effective.limits.ts)
- [libraries/nestjs-libraries/src/database/prisma/subscriptions/pricing.ts](https://github.com/postmill-ai/postmill-app/blob/main/libraries/nestjs-libraries/src/database/prisma/subscriptions/pricing.ts)
- [libraries/nestjs-libraries/src/payments/payments.service.ts](https://github.com/postmill-ai/postmill-app/blob/main/libraries/nestjs-libraries/src/payments/payments.service.ts)
- [libraries/providers/facebook/src/v1/social.adapter.ts](https://github.com/postmill-ai/postmill-app/blob/main/libraries/providers/facebook/src/v1/social.adapter.ts)
- [libraries/providers/instagram/src/v1/social.adapter.ts](https://github.com/postmill-ai/postmill-app/blob/main/libraries/providers/instagram/src/v1/social.adapter.ts)
- [libraries/providers/kernel/src/domains/payments.ts](https://github.com/postmill-ai/postmill-app/blob/main/libraries/providers/kernel/src/domains/payments.ts)
- [libraries/providers/youtube/src/v1/social.adapter.ts](https://github.com/postmill-ai/postmill-app/blob/main/libraries/providers/youtube/src/v1/social.adapter.ts)
- [package.json](https://github.com/postmill-ai/postmill-app/blob/main/package.json)
