# `/setup` Onboarding Gate

The setup gate is a one-time, persisted onboarding wizard shown to the first owner or admin of a new organization. It walks through the org-level providers required to use Postmill.

## Data model

- `Organization.setupCompletedAt DateTime?` — null means the wizard has not been completed. Existing organizations were backfilled as complete in the migration that added the column.

## Gate rule

The gate is a single client-side predicate over `GET /user/self`:

```ts
const mustSetup = !user.setupCompleted;
```

`LayoutComponent` (the authenticated app chrome) redirects incomplete users to `/setup` and renders nothing while redirecting to avoid a chrome flash. `/setup` lives in its own route segment under `apps/frontend/src/app/(app)/setup/` so it is outside `LayoutComponent` and cannot redirect itself.

Only users who can complete the required LLM step stay in the wizard. Once the permissions fetch has **loaded** (resolved or failed), anyone who is not a super-admin, owner or admin is redirected to `/dashboard` because they cannot save org-level AI provider settings; gating on "loaded" rather than "resolved" means a backend restart mid-session (a failed `/settings/roles/me`) no longer strands members on the wizard.

## Backend surface

- `GET /user/self` includes `setupCompleted: boolean`.
- `POST /settings/setup/complete` (auth + org-scoped + `@RequirePermission('settings', 'update')`, no billing gate) calls `OrganizationService.completeSetup(orgId)`. A member cannot mark setup done for the whole organization.
- `OrganizationService.completeSetup` rejects the call with a 400 if the organization has no active LLM provider.
- `OrgAiSettingsService.upsert` auto-activates the first saved LLM provider when no active provider exists, so the wizard's LLM step can proceed after a single save.
- `/org-portability/import-uploads` (`OrgImportController`, `@RequirePermission('organization', 'update')`; `OrgImportService` additionally requires an actual organization **owner** or **admin** role) backs the Import step: `POST /` creates an upload job, `PUT /:id/chunks` appends base64 chunks of at most 8 MiB at an explicit `offset`, `POST /:id/validate` and `POST /:id/commit` take the archive passphrase, and `GET /:id` is polled for status. Imports are refused once `setupCompletedAt` is set or when the destination organization already holds data. Validation and import run in the `org-portability-import` Inngest function; the import transaction sets `setupCompletedAt` itself.

## Wizard steps

The wizard has eight steps. Only the LLM step is required; the rest can be skipped and configured later in Settings.

1. **Import** — optional, owner/admin-only. Move an existing organization in from a `postmill.org-export` archive (exported by an owner on another instance) plus its passphrase of at least 12 characters. A completed import marks setup complete and redirects to `/dashboard`.
2. **LLM** — required. Configure an AI provider (Settings → AI). The first saved provider is auto-activated.
3. **AI Media** — optional. Configure media-generation providers.
4. **Channels** — optional. Connect social channels.
5. **Content Packs** — optional. Configure premium stock providers.
6. **Storage** — optional. Configure S3/R2/B2/IDrive/local storage.
7. **Shortlinks** — optional. Configure a short-link provider.
8. **VPN** — optional. Configure VPN/proxy providers.

## Frontend components

- `apps/frontend/src/components/setup/setup-shell.tsx` — blank chrome (logo, theme toggle, avatar menu) and self-fetches `/user/self` for auth.
- `apps/frontend/src/components/setup/setup-wizard.tsx` — step state, footer, completion handler, and role gate.
- `apps/frontend/src/components/setup/setup-stepper.tsx` — responsive stepper header.
- `apps/frontend/src/components/setup/step-frame.tsx` — uniform step wrapper.
- `apps/frontend/src/components/setup/steps/step-*.tsx` — thin wrappers over existing Settings panels:
  - `step-import.tsx` (chunked upload, validation/import polling)
  - `step-llm.tsx`
  - `step-ai-media.tsx`
  - `step-channels.tsx`
  - `step-content-packs.tsx`
  - `step-storage.tsx`
  - `step-shortlinks.tsx`
  - `step-vpn.tsx`

## Completion flow

`setup-wizard.tsx` mutates the `/user/self` SWR cache to `{ setupCompleted: true }` **before** calling `router.replace('/dashboard')`. This prevents the `LayoutComponent` gate from seeing stale state and bouncing the user back to `/setup`. `step-import.tsx` does the same (`setupCompleted: true`, then `/dashboard`) when a polled import job reaches `completed`.

After completion, the org can still change every configured provider from the corresponding Settings tab.

> Verified against v1.6.0
