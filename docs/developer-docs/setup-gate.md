# `/setup` Onboarding Gate

The setup gate is a one-time, persisted onboarding wizard shown to an owner or admin of a new organization. It walks through the org-level providers required to use Postmill.

## Data model

- `Organization.setupCompletedAt DateTime?` — null means the wizard has not been completed. Existing organizations were backfilled as complete in the migration that added the column.

## Gate rule

`LayoutComponent` derives the gate from `GET /user/self` and the resolved effective role:

```ts
const setupIncomplete = !!user && !user.setupCompleted;
const canCompleteSetup =
  permissions.isSuperAdmin || permissions.isOwner || permissions.isAdmin;
const mustSetup = setupIncomplete && permissions.isResolved && canCompleteSetup;
```

It redirects privileged, incomplete users to `/setup` and renders nothing while redirecting to avoid a chrome flash. It waits for the permission lookup to settle before rendering an incomplete organization, but uses `isLoaded` rather than `isResolved` so a failed lookup cannot leave the app blank. `/setup` lives in its own route segment under `apps/frontend/src/app/(app)/setup/` so it is outside `LayoutComponent` and cannot redirect itself.

Once the permissions fetch has **loaded** (resolved or failed), the wizard redirects anyone who is not a super-admin, owner or admin to `/dashboard` because they cannot save org-level AI provider settings. A completed organization is also redirected from `/setup` to `/dashboard`.

An unfinished member remains on the dashboard. `DashboardComponent` shows `setup_incomplete_member_notice` only when `user.setupCompleted === false`, permissions resolved successfully, and the user is not a super-admin, owner or admin. The notice is outside the customizable dashboard sections and is not shown for privileged users, completed organizations, or unresolved/failed permission lookups.

## Backend surface

- `GET /user/self` includes `setupCompleted: boolean`.
- `POST /settings/setup/complete` (auth + org-scoped + `@RequirePermission('settings', 'update')`, no billing gate) calls `OrganizationService.completeSetup(orgId)`. A member cannot mark setup done for the whole organization.
- `OrganizationService.completeSetup` rejects the call with a 400 if the organization has no active LLM provider.
- `OrgAiSettingsService.upsert` auto-activates the first saved LLM provider when no active provider exists, so the wizard's AI step can proceed after a single save.
- `/org-portability/import-uploads` (`OrgImportController`, `@RequirePermission('organization', 'update')`; `OrgImportService` additionally requires an actual organization **owner** or **admin** role) backs the Import panel: `POST /` creates an upload job, `PUT /:id/chunks` appends base64 chunks of at most 8 MiB at an explicit `offset`, `POST /:id/validate` and `POST /:id/commit` take the archive passphrase, and `GET /:id` is polled for status. Imports are refused once `setupCompletedAt` is set or when the destination organization already holds data. Validation and import run in the `org-portability-import` Inngest function; the import transaction sets `setupCompletedAt` itself.

## Wizard steps

The wizard has four stable step IDs. Only `llm` is required; the other steps and every Extras section are optional and can be configured later.

1. `channels` — **Connect your accounts**. Connect social channels.
2. `brand` — **Your brand**. Create or edit the default Brand Kit's name, main logo and colours without discarding other visual-role assignments.
3. `llm` — **Turn on AI** (required). Configure and activate an AI provider (Settings → AI).
4. `extras` — **Extras (optional)**. Lazy collapsible sections for AI media, Content packs, Storage, Short links and VPN.

Import is an owner/admin-only modal linked from the welcome header, not a step. It accepts a `postmill.org-export` archive plus its passphrase of at least 12 characters; a completed import marks setup complete and redirects to the dashboard.

The active stable step ID is stored in `sessionStorage['setup:step']` for OAuth full-page round-trips. Legacy numeric positions are migrated to the corresponding new step.

## Setup guide

`setup-guide.tsx` owns a feature-local React context with the active stable step ID and panel open state. `SetupGuideProvider` wraps the shell so `SetupGuideButton` in the header and `SetupWizard` share that state. The wizard publishes its active ID and renders `SetupGuidePanel` without navigation.

The panel is a non-modal, independently scrolling `<aside>` beside the step on desktop. At the `mobile` breakpoint, the active step gets `mobile:hidden` but remains mounted, preserving unsaved state while the guide occupies the available width. Close and Escape restore focus to the header trigger. Content is keyed by `channels`, `brand`, `llm` and `extras`, with translated purpose text, 3–4 numbered actions, and support/full-guide links; `llm` also includes API-key and cost guidance.

## Frontend components

- `apps/frontend/src/components/setup/setup-shell.tsx` — setup chrome, `/user/self` loading, guide provider and header trigger.
- `apps/frontend/src/components/setup/setup-guide.tsx` — guide context, header button and responsive step-aware panel.
- `apps/frontend/src/components/setup/setup-wizard.tsx` — step state, footer, completion handler, role gate and guide placement.
- `apps/frontend/src/components/setup/setup-stepper.tsx` — responsive four-step progress header.
- `apps/frontend/src/components/setup/step-frame.tsx` — uniform step wrapper with a concise subtitle.
- `apps/frontend/src/components/setup/steps/step-channels.tsx`
- `apps/frontend/src/components/setup/steps/step-brand.tsx`
- `apps/frontend/src/components/setup/steps/step-llm.tsx`
- `apps/frontend/src/components/setup/steps/step-extras.tsx`
- `apps/frontend/src/components/setup/steps/step-import.tsx` — chunked upload and validation/import polling for the owner/admin-only modal.

## Completion flow

`setup-wizard.tsx` mutates the `/user/self` SWR cache to `{ setupCompleted: true }` **before** calling `router.replace('/dashboard')`. This prevents the `LayoutComponent` gate from seeing stale state and bouncing the user back to `/setup`. `step-import.tsx` does the same (`setupCompleted: true`, then `/dashboard`) when a polled import job reaches `completed`.

After completion, the org can still change every configured provider from the corresponding Settings tab.

> Verified against v1.7.0
