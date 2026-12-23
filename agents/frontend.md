# Frontend architecture & conventions (Next.js App Router)

LLM-facing reference for `apps/frontend`. Tokens, design primitives, buttons/inputs, and modals are owned by
[`agents/ui-standards.md`](./ui-standards.md) — do not duplicate them here; follow that doc for anything visual.
Backend layering: [`agents/backend.md`](./backend.md). Shared libraries: [`agents/libraries.md`](./libraries.md).
Tests: [`agents/testing.md`](./testing.md).

## Stack & layout

- Next.js App Router + React, dev port **4200**, Tailwind 4.3, Sentry-instrumented.
- Path aliases (`tsconfig.base.json`): `@postmill-ai/frontend/*` → `apps/frontend/src/*`,
  `@postmill-ai/react/*` → `libraries/react-shared-libraries/src/*`,
  `@postmill-ai/helpers/*` → `libraries/helpers/src/*`,
  `@postmill-ai/nestjs-libraries/*` → `libraries/nestjs-libraries/src/*`.
- Global Plus Jakarta Sans comes from `components/new-layout/jakarta-sans.ts` using
  `next/font/local` and the OFL variable fonts in `apps/frontend/public/fonts`. Do not use
  `next/font/google` in application layouts: build-time Google downloads make production
  deploys depend on an external network response.

### Route groups under `apps/frontend/src/app/`

| Group | Contents | Boundary files |
|---|---|---|
| `(app)/` | Authenticated shell. `layout.tsx`, `error.tsx`, `not-found.tsx`; nests `(site)/`, `api/`, `auth/`, `integrations/`, `oauth/`, `setup/` | yes |
| `(app)/(site)/` | Main product surface: `dashboard/`, `posts/`, `media/`, `analytics/`, `campaigns/`, `comments/`, `replies/`, `settings/`, `billing/`, `agents/`, `files/`, `profile/`, `user/`, `uploads/`, `err/`; own `layout.tsx`, `page.tsx`, `error.tsx`, `not-found.tsx` | yes |
| `(provider)/` | Provider embed surface (`provider/…`); own `layout.tsx`, `error.tsx`, `not-found.tsx` | yes |
| `(extension)/` | Browser-extension modal (`layout.tsx`, `modal/`) | no error.tsx |
| `share/` | Public share pages (`analytics/`, `campaign/`, `calendar/`; own `layout.tsx`) | — |
| app root | `global-error.tsx` only — there is **no** root `error.tsx`/`not-found.tsx` | partial |

New authenticated pages go under `(app)/(site)/<feature>/page.tsx`.

### Components

- `apps/frontend/src/components/ui/` — generic kit.
- `apps/frontend/src/components/<feature>/` — feature components (`composer/`, `dashboard/`, `settings/`,
  `media-tools/`, `layout/`, `shared/`, `errors/`, …).
- **Check existing components before building a new one**; reuse over new.
- **Brand Kit navigation keeps one mounted form.** `/brands/:id/kit#colors|fonts|logos|images|formats|templates`
  uses `OverflowTabs` with navigation semantics and stable section anchors; do not turn the sections
  into unmounting panels that discard unsaved edits. `FontCatalogPicker` owns the context-independent
  Designer font search/previews. `FontFamilyPicker` supplies Designer BrandKit/upload context, while
  Brand Studio passes its explicitly scoped custom fonts and selected families directly.
  Any Brand Kit writer that PUTs normalized `palette` or `logoFileIds` arrays must reattach existing
  roles through `withBrandColorRoles`/`withBrandLogoRoles` in `settings/brand/brand-visual-fields.ts`.
  Sending the normalized string arrays directly replaces the whole JSON column and erases roles.

## Data fetching — SWR via `useFetch`

`useFetch` comes from `libraries/helpers/src/utils/custom.fetch.tsx`
(alias `@postmill-ai/helpers/utils/custom.fetch`); it returns the fetch function built by
`custom.fetch.func.ts` and provided via `FetchWrapperComponent` (mounted in
`apps/frontend/src/components/layout/layout.context.tsx`, the `(app)` shell).

What the fetch wrapper does automatically:

- Returns a **raw `Response`** — you must call `.json()` (or `.text()`) yourself.
- `credentials: 'include'` when `isSecured` from `useVariables()`; `Accept`/`Content-Type: application/json`
  (Content-Type skipped for `FormData` bodies).
- `showorg` header (impersonation) when configured.
- CSRF: on mutating verbs (`POST`/`PUT`/`PATCH`/`DELETE`) without an explicit `auth` header, reads the
  `csrf_token` cookie and sends `x-csrf-token`.
- `afterRequest` (in `layout.context.tsx`) is the session/billing chokepoint: 401/`logout` header →
  redirect `/auth/logout?returnUrl=<current page>` (built by `signOutUrl`); the proxy forwards a
  same-origin value to `/auth/login`; `reload`/`onboarding` headers → redirect/reload; **402 → payment dialog**;
  **406 → finish-trial dialog**; **403 `NO_WORKSPACE` → `/no-workspace`**. Concurrent refusals of the same
  kind share one pending decision (and one billing-tab side effect), so a multi-artifact batch prompts once.
  Abandoning that dialog — a store-wide `closeAll`, or the modal host unmounting — settles it as a decline,
  so the batch's requests resolve and the next refusal prompts again. The wrapper always settles
  and returns the response once `afterRequest` finishes; its boolean is legacy and no longer withholds
  the response. After a handled refusal the caller receives the response, so check `res.ok` and reset
  any in-progress UI (a save-media batch confirms the files that persisted, releases the composer lock
  and warns about the rest). `afterRequest` receives a clone of a failure response, so a handler may
  read the body (the dialog message) without consuming it for the caller; success responses are not
  cloned.
- A request may set `deferNoWorkspaceRedirect: true` on its `RequestInit` (helpers in
  `components/layout/no.workspace.ts`) to handle a `NO_WORKSPACE` response itself. The uploader's
  per-file `/files/save-media` calls and the Designer's per-output upload calls use it because the
  batch must settle and report the files that already persisted; the caller then stashes the saved
  count, routes to `/no-workspace`, and the page shows a persistent notice. Do not use it for
  ordinary reads.
- While such a batch is in flight its owner also calls `beginNoWorkspaceBatch()`, which returns a
  batch id, and pairs it with `endNoWorkspaceBatch(flushNotice, id)` in a `finally`, so **every**
  request — including app-wide polls such as the unread-count refresh — defers its
  `NO_WORKSPACE` redirect until the batch settles. Always pass that id (and to
  `extendNoWorkspaceBatchDeferral`): each batch owns its own deadline, so a late settlement from a
  batch that already expired must not clear a newer batch's deferral. The
  deferred response is recorded (`markNoWorkspaceRedirectPending`), because a poll may be the only
  request that noticed. A settling batch reads that flag without consuming it
  (`isNoWorkspaceRedirectPending`) so it still records the files it saved; the last settling batch
  consumes it (`consumeNoWorkspaceRedirectPending`) and routes. Overlapping batches must not navigate
  before the others finish — the consume returns false while any batch is active. The deferral is
  capped by `NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS`; a save that never settles cannot suppress the
  redirect forever, and the tab still reaches `/no-workspace`. A batch that can legitimately run
  longer — the Designer static export, which renders and uploads one file per output — passes its
  own bound (`NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS`) and calls
  `extendNoWorkspaceBatchDeferral()` after every settled output, so only a task that stops making
  progress hits the cap. Without this, an unmarked poll could unload the tab before the saved files
  were reported, or a hung save could leave the composer locked on a workspace the user no longer
  belongs to. A batch that can still hold persisted files when its bound lapses — the uploader's
  per-file saves and the export, which uploads outputs one at a time — passes a notice flusher to
  `beginNoWorkspaceBatch()`; the layout calls `flushExpiredNoWorkspaceBatchNotices()` before a
  cap-triggered redirect and `consumeNoWorkspaceRedirectPending()` flushes it when the last batch
  out performs the redirect (which may be a different, still-healthy batch), so those files are
  reported even though the expired batch never settled. Track that count as each row/output lands,
  not only when the batch returns, and pass the same flusher to
  `endNoWorkspaceBatch()` so a batch that recovers after the cap cannot leave a stale notice. The
  uploader's flusher also reports saves that are still unresolved: the server can commit a
  `/files/save-media` row after the tab stops observing the response, so `/no-workspace` shows a
  separate "still saving" notice and an Open Files link instead of presenting the confirmed count as
  the whole outcome. A late settlement subtracts its share of that uncertain notice before adding the
  row to the confirmed count, so the two notices never disagree or double count. Do not flush when the
  consume returns false or when the tab is already on `/no-workspace`.
- Local (non-Transloadit) uploads need the same treatment because `XHRUpload` talks to
  `/files/upload-server` with its own XMLHttpRequest and never reaches `afterRequest`. The uploader
  begins the batch on `upload-start` and inspects the raw XHR: a `403 NO_WORKSPACE` is read from the
  upload itself, Uppy's default retry is skipped for it, and the deferred redirect is only routed
  once the batch settles — a sibling request may have been accepted before the revocation and store
  its row after the error, so the completion path stashes and reports **every** stored row in
  composer order. Until `complete`, the uploader leaves Uppy's file state intact (Uppy's `error`
  event would otherwise clear the added-order metadata the late success still needs). A poll that
  answers `NO_WORKSPACE` while those uploads are in flight is deferred by the active batch, then
  picked up from `isNoWorkspaceRedirectPending()` when the last upload completes. Local uploads renew
  their own deferral window on `upload-progress`, because a 1 GB video can legitimately outlast the
  fixed cap; a stalled upload emits no progress and still expires.
- **402 is handled once per user action.** The handler shares an open payment dialog, opens at most
  one `/billing` tab, and suppresses a second prompt for the same endpoint, refreshing that window on
  each suppressed retry, so an export loop, a page mounting several paywalled SWR resources, or
  SWR's retry backoff cannot stack modals.
  A loop must still stop on a 402 rather than treating it like a per-item validation error, and an
  SWR loader must throw `PaymentRequiredError` from `components/layout/payment-required.ts` for a
  402 (not a plain `Error`): the app-wide `shouldRetryOnError` skips retries for it. Do not display
  that error's message — the dialog already explained the paywall.
  The Designer video-export loop stops the batch on 402, records the refused outputs as skipped so
  the dialog reports a partial batch, and keeps already-enqueued renders polling — Retry re-enqueues
  only the skipped outputs.
- The `NO_WORKSPACE` redirect goes through `navigateToNoWorkspace()` in
  `components/layout/no.workspace.ts`; never assign `window.location` directly for it. That helper
  flushes any unfinished `/files/save-media` batch into a sessionStorage handoff, and
  `/no-workspace` renders it as a persistent saved-media notice. A multi-file batch registers with
  `beginNoWorkspaceMediaSaveBatch()` and calls `recordSaved()` for each row as its call returns
  (2xx), then `settle()` when the whole batch finishes with the workspace intact. The redirect can
  therefore outrun the uploader without losing the rows it already persisted.

Standard pattern — one SWR hook per resource, defined per-file (no barrel exports of hooks):

```tsx
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import useSWR from 'swr';

export const useDashboardSummary = () => {
  const fetch = useFetch();
  return useSWR<DashboardSummary>('/dashboard/summary', (url) =>
    fetch(url).then((r) => r.json())
  );
};
```

Rules:

- A loader that throws on a non-2xx response must attach the response `status` and pass
  `shouldRetryOnError: shouldRetryReadError` from `components/shared/swr-read-retry.ts`. Final 4xx
  refusals (notably a handled 402) must not be retried — every pass re-opens the payment dialog —
  while 5xx and network errors keep the app-wide retry budget.
- Never add `// eslint-disable-next-line` to a hook; restructure instead (see `react-hooks/rules-of-hooks`).
- Paged feeds: `useSWRInfinite` from `swr/infinite` — reference implementation:
  `apps/frontend/src/components/media-tools/use-stock-search.ts`.
- Test isolation: wrap renders in
  `<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>` (used across
  `apps/frontend/src/**/*.spec.tsx`).

## Contexts / hooks every agent should know

| Hook | Path | Notes |
|---|---|---|
| `useUser()` | `apps/frontend/src/components/layout/user.context.tsx` | current user (`UserSelfProfile`), org context |
| `useVariables()` | `@postmill-ai/react/helpers/variable.context` | deployment/env flags: `isGeneral`, `billingEnabled`, `isSecured`, `backendUrl`, … |
| `usePermissions()` | `apps/frontend/src/components/layout/use-permissions.tsx` | `{ isResolved, hasPermission(resource, action) }` — RBAC UI gating; details in `ui-standards.md` |
| `useModals()` | `apps/frontend/src/components/layout/new-modal.tsx` | bespoke modal manager — owned by `ui-standards.md` |
| `useHasOpenModals()` | `apps/frontend/src/components/layout/new-modal.tsx:79` | boolean, any modal open |
| `useT()` | `@postmill-ai/react/translation/get.transation.service.client` | i18n; `t('key', 'Fallback')` (note the historical `transation` typo in the path — it is real) |
| `LayoutContext` | `apps/frontend/src/components/layout/layout.context.tsx` | mounts `FetchWrapperComponent` + `afterRequest` logic |

## Error boundaries

- Route groups ship segment `error.tsx` + `not-found.tsx` rendering the shared
  `RouteError` / `RouteNotFound` from `apps/frontend/src/components/errors/`
  (`route-error.tsx`, `route-not-found.tsx`). New route segments in `(app)/(site)` reuse these.
- `/media/*` canvas studios are wrapped at the media-layout level in `StudioErrorBoundary`
  (`apps/frontend/src/components/media-tools/studio-error-boundary.tsx`), mounted in
  `apps/frontend/src/app/(app)/(site)/media/layout.tsx`. Reuse this pattern for new canvas tools —
  no ad-hoc try/catch.

## Dashboard widget pattern

`/dashboard` is the primary composition surface (`apps/frontend/src/app/(app)/(site)/dashboard/page.tsx` →
`apps/frontend/src/components/dashboard/dashboard.component.tsx`, responsive grid).

- Backend aggregation lives in `libraries/nestjs-libraries/src/dashboard/dashboard.service.ts` —
  **not** in the controller (see `agents/backend.md`).
- Consume `/dashboard/*` endpoints via dedicated `use*` hooks in
  `apps/frontend/src/components/dashboard/hooks/` — one SWR hook per widget, each with a colocated `.spec.ts`
  (`useDashboardSummary.ts`, `useAttention.ts`, `useSchedule.ts`, `useAiUsage.ts`, …).
- Widget components live in `apps/frontend/src/components/dashboard/widgets/<name>.widget.tsx` with a
  colocated `.spec.tsx` (`attention.feed.tsx`, `campaigns.widget.tsx`, `daily.brief.tsx`, …).
- Register the widget in the `DASHBOARD_SECTIONS` array in `dashboard.component.tsx` — without it the
  widget does not appear in the Customize (hide/show) popover.
- AI-generated brief content belongs in `dashboard-brief.service.ts`, not `dashboard.service.ts`.
- Wrap every widget in `SectionCard` (`apps/frontend/src/components/dashboard/kit/section-card.tsx`):
  - stable `id` prop (`data-section-id`), `title`, optional `icon`, `badge`, `viewAllHref`;
  - optional `permission?: [resource, action]` — hidden when `usePermissions()` resolves false;
  - visibility toggle via `useDashboardPrefs().hidden` (returns `null` when hidden);
  - internally wraps children in `ErrorBoundary` (`components/analytics/error.boundary`) +
    `ErrorState` (`components/analytics/kit/states`).

## Capability-aware UI (social channels)

Gate composer/UI features per channel on the shared capability matrix, not on ad-hoc provider checks:

- Source of truth: `PROVIDER_CAPABILITIES` / `ProviderCapability` in
  `libraries/providers/kernel/src/domains/social-capabilities.ts`.
- Frontend import: `@postmill-ai/provider-kernel/domains/social-capabilities`
  (e.g. `apps/frontend/src/components/composer/editor.tsx:18`).
- Backend re-export shim: `libraries/nestjs-libraries/src/integrations/social/provider-capabilities.ts`.
- Fields: `analytics`, `comments`, `firstComment`, `poll`, `video`, `carousel`, `altText`, `maxMedia`,
  `linkPreview`, `refreshToken`, `watchlist`, `deletePost?` (absent ⇒ unavailable), `richText?` (absent ⇒ supported).
- Scheduled thread comments are separate from the comments inbox: use `SCHEDULED_COMMENT_PROVIDERS`
  from the same module, which contains only adapters implementing `SocialMediaIntegration.comment`.
- See `agents/providers/social.md` for adding a provider.

## Billing / capability gating UI

- `CheckPayment` (`apps/frontend/src/components/layout/check.payment.tsx`) — polls
  `GET /billing/check/<check>`; used to gate paid features.
- `PreConditionComponent` / `PreConditionComponentModal`
  (`apps/frontend/src/components/layout/pre-condition.component.tsx`) — pre-condition gate wrapper.
- HTTP-level 402/406 handling is automatic in the fetch wrapper's `afterRequest` (see above);
  UI components only need these gates for proactive checks.

## Channel & provider icons

- Social channel icons: `/icons/platforms/<identifier>.png` under `apps/frontend/public/icons/platforms/`
  (convention: `` `/icons/platforms/${identifier}.png` ``; youtube uses `.svg` variants).
- When a composer label means the platform rather than the connected account, use
  `getChannelPlatformName(integration)` from `components/shared/channel-platform-label`;
  `integration.name` is the account name.
- AI/media/storage provider surfaces use the inline-SVG `ProviderIcon` map in
  `apps/frontend/src/components/shared/provider-icon.tsx` — cross-link `ui-standards.md`.

## Composer extension point

- Provider-specific composer components live in
  `apps/frontend/src/components/composer/providers/<id>/<id>.provider.tsx`
  (plus `<id>.preview.tsx` for previews).
- Wrapped by the HOC `high.order.provider.tsx` (react-hook-form `FormProvider`,
  `classValidatorResolver` from `@hookform/resolvers/class-validator`, zustand launch store).
- Registered in the `Providers` array / `ShowAllProviders` in
  `apps/frontend/src/components/composer/providers/show.all.providers.tsx`.
- Full walkthrough: `agents/providers/social.md`.
- Semantic settings controls retain the asynchronous attribution window, including network-driven
  result and delete buttons. Static hits, Tab on non-input controls, and unregistered local-only
  text input events expire at their task boundary; `data-deferred-write` remains available for
  non-semantic asynchronous widgets.
- The composer Hashtags toolbar stays available without AI: manual entry and the selected brand's
  saved sets are local/CRUD workflows, and only suggestion generation checks utility-AI availability.
  Hashtag/mention/URL colour uses `composer/social-text` ProseMirror decorations plus the preview-only
  `SocialTextContent`; neither may enter the document or published payload. Move to first comment
  removes only the trailing hashtag run and writes each target provider's real `settings.firstComment`
  through its form ref. Global moves are all-or-nothing across selected channels without separate
  caption overrides, so unsupported channels never lose shared caption text; overridden channels keep
  their own captions and first comments and are edited from their own editors.

## AI Designer chat attachments

- Attach is enabled only in the resting `intake`, `awaiting_plan`, and `delivered` states, never while
  planning/executing/revising or during an optimistic send. Intake sends optional bounded
  `referenceFileIds`/`attachmentFileIds` through `message`; plan/design resting states use `revise`.
- Keep image and document chips while the send is pending. Clear only the acknowledged send's chips on
  its nonce-matched user-message echo; preserve newer selections. On invalid/busy rejection, disconnect,
  or the 10-second send timeout, remove the optimistic bubble and restore its text and chips for retry.
  Busy is a typed error carrying the original nonce, not an accepted transcript message; it restores only
  the rejected send and leaves the active run's progress and Cancel visible. Start uses a 60-second safety
  timeout when image/document IDs are present (10 seconds otherwise) so pre-session extraction cannot enable
  a duplicate Start click while validation is still running.

## File Library filters and usage

`FileManager` uses `OverflowTabs` for All/Photos/Videos/Documents/Audio filtering, while a host-provided
`lockedType` hides those tabs and remains pinned. All filters and Newest/Oldest/Name/Size/Type/Recently
used/Most used sorting are server-driven through `/files` with folder, search, tag, page, and limit;
never reorder only downloaded results. `FileUsageEvent` deduplicates successful insert/replace/Open in
Designer actions by organization and action ID. Aggregate `File.usageCount`/`lastUsedAt` fields back the
new stable sorts; no historical usage is inferred and previews/listing do not count. Internal and AI
Designer working assets stay excluded from lists, counts, and usage writes.

## Designer galleries

File → Open design and File → Browse templates share `gallery-toolbar.tsx`, `gallery-card.tsx`, and an
org-scoped local S/M/L preference. Search, Newest/Name/Recently opened sorting, folder/category filters,
facets, and totals are server-driven across the full result set; never sort or filter only downloaded pages.
`useSWRInfinite` pages reconcile by id. `DesignerRecentOpen` tracks design opens and successful template
applies per user/org; template apply passes `sourceTemplateId` through design creation. Card actions appear
on hover/focus and coarse pointers, and missing/broken thumbnails use the shared preview fallback.

## Designer command primary homes

`designer/actions.ts` is the single menu/command-palette registry. Tools owns generation, Convert Text to Outlines, and Workspace; selected-image operations belong to Inspector AI Tools, focal-point editing, or image replacement rather than duplicate Tools entries. Edit owns layer-wide Select All/Deselect, while Select remains pixel-mask-only. Layer ▸ Arrange owns alignment, distribution, and layer order. File groups document operations separately from its contiguous import/export group; Snap to Guides and Snap to Grid live under View. Layers, Inspector, context menus, and the selection toolbar may provide contextual shortcuts to the same store/provider actions without registering a second menu command. The selection toolbar and image/clip Inspectors activate Crop through `setActiveTool('crop')`.

`designer/tools.ts` separates the eight visual `RAIL_GROUPS` from the 16 legacy shortcut `TOOL_GROUPS`; every tool has one translated action hint and keeps its own legacy letter. `setActiveTool` records both visual and legacy last-used groups for rail/mobile/Inspector/shortcut parity, and pending or AI-unavailable tools cannot be activated accidentally. Crop has contextual Inspector/selection homes instead of a top-level slot and stays in the Select member chooser so mobile keeps parity (the pending Perspective Crop row stays visible but disabled); Gradient lives in its contextual selection/tool-options home. Gradient setup lives in editor-only tool options; canvas dragging captures one supported static target, projects through `previewElements`, and waits for Apply/Cancel. Only a validated accepted Apply pushes one `Apply gradient` history entry; Cancel, tool/page/output changes, target loss, frozen writes, and no-ops do not change document/history.

## Designer identity, folders, and save status

`designer-title.tsx` owns the editable name, folder/move control, and adjacent save status. New drafts use
`defaultDesignName` (`<selected format or Custom size> · <local MMM D>`); loading a design or template never
regenerates its name. The same store `designName` feeds autosave, Open design, static/`.pdesign` exports, and
the video-render `designName` payload, which becomes the sanitized design/output artifact base name.

Designs use the org's existing `FileFolder` tree through nullable `Design.folderId`; folder-only PUTs validate
ownership through `FileService`, do not touch the document or clear share approval, and autosave omits `folderId`.
Folder deletion counts live designs as contents; forced deletion unfiles them. `designFolder` and `lastSaved` are
editor metadata, never document/history data. Loaded designs derive `lastSaved` from `updatedAt`, while successful
writes use `markSaved()`. Blank-design retention relies on the `Design.isUserNamed` flag and `isBlankDoc`, so generated default titles are still swept while user-named or background-only designs are preserved.

## Designer: four renderers, one document

`/media/designer` draws every document **four times**:

| Path | Where | Used for |
|---|---|---|
| Konva | `designer/elements.tsx`, `designer/video-canvas-overlay.tsx` | the canvas, page thumbnails and SVG rasterization |
| node-canvas | `design-render/design-render.service.ts` | PDF, bulk generation, and static PNG/JPEG/WebP previews/exports through `/media/designs/render` |
| a browser script | `design-render/frame-renderer-script.ts` | video frames, in headless Chromium |
| an SVG translator | `designer-doc/svg-export.ts` | SVG export |

The SVG path is a **translation**, not a fourth renderer: anything SVG cannot express is emitted as
an `<image>` the caller rasterises. It still has to agree on geometry, so the same rules apply.

All three must produce the same picture, so **every rule any of them needs goes in a shared pure
module under `designer-doc/`** — `fit-text`, `shape-geometry`, `path-geometry`, `layer-tree`,
`pixel-ops`, `layer-styles`, `pattern-tiles`, `background-texture`, `media-geometry`. Reimplementing
one of those rules in one renderer is how the exports drift.

The frame renderer is injected into a page as text and cannot import, so it takes the shared code as
**source**: `shapeGeometrySource()` stringifies the geometry functions (and everything they close
over) for the script to prepend. A spec evaluates that source and diffs it against the real
functions, which is what stops the third path silently forking.

Layer semantics that are easy to get wrong, and that the renderers must agree on:

- **Groups are flat.** `output.children` stays a flat array; nesting is expressed by `parentId` and
  resolved by `buildLayerTree`. A group renders at the position of its **first** member. Never add a
  nested `children[]` to an element — ~87 call sites iterate the flat array. Group containers keep
  zero placeholder geometry: selection and Inspector derive transient bounds from descendant leaves,
  the Transformer binds those leaves rather than the container, and Inspector group geometry/alignment
  edits become per-member patches. Reflow walks `parentId` links (never leaf element ids, which may
  still be blank in a headless batch) to the top-level folder, skips containers and ≥95% full-bleed
  leaves, and gives every nested leaf that one frame. A folder with several move-units judges
  explicit-anchor unanimity across every sized leaf in the folder; a single-unit folder keeps its
  own unit's anchor rule. Add Format clones the flat list in z-order and remaps every
  `parentId` through the old→new element-id map on page 1 and every later page; linked copies retain
  their intended origins and independent copies never share source origins.
- **Blend controls share the existing compositors.** Static single/multi-selections use the Common
  Inspector's `SELECTABLE_BLEND_MODES` and `setLayerBlend`; clips keep the native-only subset in their
  own Inspector. Plain non-native static layers must go through the server's offscreen `applyBlend`
  path just like styled, masked, and grouped layers — drawing them directly drops the blend.
- **A clipped adjustment masks by the base layer's ALPHA, not its bounding box.** The canvas caches
  the base layer alone and filters that bitmap, so its transparent gaps keep the backdrop; the server
  mirrors this by rendering the base node alone and feathering the write-back by that mask.
- **An unclipped adjustment includes the artboard background**, because in this document model the
  background sits below every layer. On the client that means passing it to `CanvasElements` as
  `backdrop` (so it joins the fold) rather than rendering it as a sibling.
- **Server readbacks are in DEVICE pixels.** `ctx.scale(ratio, ratio)` is applied once at page setup
  and never undone, so `getImageData` with logical coordinates reads the wrong region.
- **Guides are editor state that lives on the output.** `output.guides` follows the design rather
  than the session, and **no renderer reads it** — a guide in an export is a defect. The grid and
  snap-to-grid are session view prefs on the store, not document content.
- **Pages and Carousel are slides WITHIN one output (doc v8, image mode only).** `output.children`
  IS page 1; `output.pages[0..n]` are the extra pages (`{ id, name?, background?, children[] }` — no
  size: pages inherit their output's canvas, capped at `MAX_PAGES_PER_OUTPUT`). This is one document
  model, not a separate carousel doc type. **View → Pages / Carousel** opens the side-by-side strip;
  adding or duplicating page content also reopens it after a saved hide override by clearing that
  override, not by saving an always-on preference. Every page has
  right-click and always-visible three-dot actions, including pointer-free Move earlier / Move later
  commands that call the same store reorder as a drag (one Undo, edge-disabled, frozen-aware).
  Carousel can insert after any slide and delete
  slide 1 by promoting the next slide (`allowFirst`), while ordinary Pages keeps the base-slot
  deletion restriction. Selection/reorder/duplicate/delete/insert each commit one Undo. Page
  duplication fresh-mints element/origin ids and consistently remaps `parentId`/`groupId`. Shared
  accessors live in `designer-doc/designer-doc.pages.ts`
  (`pageChildren`/`withPageChildren`/`pageBackground`/`appendPage`/`removePageAt`) — never read
  `output.children` directly in an editing surface. Headless `addPage` accepts `afterPageNumber`, and
  `removePage` accepts `allowFirst`. Linked-edit (`originId`) propagation across outputs is a
  PAGE-1-only behavior; per-page edits stay local. Video outputs reject `pages` in the schema. The
  store tracks `currentPage` (editor state, reset/clamped on output changes and when history page
  identity is unavailable; a reorder keeps the viewed page selected — `currentPageAfterReorder`
  follows the moved page or shifts one slot the other way when the move crosses it, and undo/redo
  follows the same page through `currentPageAfterHistory` by page id or, for the base page, its
  children array — so neither silently switches the edit target);
  `DesignRenderService.renderPage(doc, outputIndex, opts, pageNumber)` renders one page and
  `renderPdf` flattens all pages of all outputs sequentially. Server-persisted snapshots of the
  whole doc live in the `DesignVersion` table (`/media/designs/:id/versions*`) — the versions panel,
  not the in-memory History panel; restore takes an `auto` safety snapshot server-side first and adopts the response's
  `updatedAt` revision without clearing a pending local rename.
  Preview opens a current-versus-saved comparison without loading the saved doc into the store.
  `POST /media/designs/preview` renders the captured current doc and the org-scoped
  `GET /media/designs/:id/versions/:vid/preview` validates and renders a saved version. Both use
  output 0/page 1 or the video time-zero poster through `DesignPreviewService`, returning PNG with
  `private, no-store` and no File row. `GET /media/design-templates/:id/preview?outputIndex=N` is the
  media-read, org-scoped gallery counterpart: it renders the selected output/page 1 (or its video
  time-zero poster), caps the long side at 1200px without upscaling, and returns PNG with
  `private, max-age=60` so immediate reopens and format switches can reuse the browser cache without
  creating a File row. Stored version thumbnails avoid only the version fetch;
  preview loads are request-scoped by design/version id and are not restarted by changing
  translation identities.
- **Edit as Video clones instead of switching modes.** File → Format → Edit as Video opens
  `edit-as-video-dialog.tsx`; it saves current edits through `runManualSave`, then POSTs only the
  source id and selected page duration to `/media/designs/:id/convert-to-video` with one stable
  `X-Idempotency-Key` per dialog attempt. The backend creates a separate video design and returns it
  with the conversion summary. The dialog loads that returned document/id and updates the standalone
  URL without refetching; Cancel makes no request, failures leave the source open, and success lists
  scene timing, hidden layers, and every raster fallback. The old static-to-video `setMode` warning is
  gone. Video-to-image mode conversion remains unchanged and is not a reverse-content-preservation
  feature.
- **Video outputs have variants too.** The `+` add-format flow works in video mode: a new output
  CLONES the current output's tracks/clips with fresh ids and smart-reflows the geometry onto the
  new canvas via `designer-doc/video-reflow.ts` (clips map onto pseudo-elements and go through
  `smartReflow` — timing, fps and durationMs are invariant). Repeated presets and custom dimensions
  are allowed in both document modes; the store disambiguates names (`Name 2`, `Name 3`, …) and
  enforces `MAX_OUTPUTS`. `originId` on `VideoClip` links sibling
  clips across variants: content/style edits propagate through `applyLinkedVideoClip`
  (`apply-linked.ts`), geometry and timing stay local (`VIDEO_CLIP_LOCAL_KEYS`). Doc v14 adds optional
  `textStroke`; its width follows the same aspect-aware type scale as linked font size and reflow, with
  a 1px minimum for nonzero sources. Writing a stroke to an older video document stamps v14 immediately.
  The same branches
  serve the backend `addOutput`/`resizeOutput` ops, so agent-driven edits match the UI. The backend
  ops vocabulary adds clip ops (`updateClip`/`replaceClipMedia`/`updateTransition` in
  `designer-doc-ops.schema.ts`) which are FORMAT-LOCAL — no originId propagation on the headless
  path. Server-side previews of a video output (AI Designer saver, contact sheets, critic re-check)
  render the t=0 POSTER projection `designer-doc/video-poster.ts` — a render-only synthetic image
  output (clips→elements; `video`-track clips draw from their File row's stored thumbnail poster
  when one is resolved by the caller — `DesignPreviewService` self-heals missing ones through the
  File row's local or cloud storage adapter via `media/video-frame.ts`). A fileId-less remote video
  uses bounded `safeFetch` + the same frame extractor, with no File row required. Preview rendering
  fails when a visible required time-zero poster or other visual asset cannot be loaded; intentional
  black pixels remain valid.
  `renderPage` still rejects video outputs.
- **Formats can be linked or independent.** Add Formats defaults to linked content; independent
  copies use fresh ids without shared `originId`s for static pages/elements and video clips. Format
  right-click/three-dot menus also expose explicit linked and independent duplication through the
  store's `duplicateOutput`; unlike Add Format, duplication preserves dimensions and geometry exactly,
  including every static page or video track/clip, while fresh-minting local ids and remapping groups.
  Linked static duplication shares page-one origins only; independent duplication removes origins and
  receives a fresh `contentLinkGroup`. Each copy inserts after its source with one Undo. The
  store and headless `addOutput` op both accept `linkContent: false`; omitting it preserves linked
  behavior, and Undo adds/removes the whole format. The store seeds a single add from the ACTIVE output
  (including its pages); a multi-format batch captures that active source once and reuses it for every
  addition instead of chaining from the previously added variant. A frozen source is allowed unless
  linked copying would need to backfill its missing `originId`s, in which case the popover stays open
  with a warning and independent copies remain
  available. Each output card contains its Freeze, actions, and Remove controls; Remove appears on
  the selected or hovered card and offers an Undo message while the removal is still the latest edit.
  The card's actions menu holds Resize, Rename, and Link/Unlink. Link/Unlink selects that card and
  toggles the store-wide `editFormatOnly` flag, which applies to whichever output is active. Whenever
  multiple static formats are linked, a persistent **This format only / All formats** control exposes
  that state beside Add Format. Page-1 insertion follows the selected scope: All formats inserts
  matching origins across eligible linked outputs and reports the actual affected and frozen-skipped
  formats. Ordinary deletion stays in the current format regardless of this toggle; only an explicit
  store call with `scope: 'all'` removes matching origins across eligible linked outputs. Linked
  deletion reports affected and frozen-skipped formats and commits one Undo for a multi-selection.
  Independent and frozen outputs stay unchanged, and later-page edits remain local. The toggle never
  rewrites existing element/clip links. Custom formats default to
  **Custom size** with dimensions shown separately and can be renamed from the same menu. Add, resize,
  and rename suffix colliding output names, and export filenames disambiguate legacy duplicates by
  dimensions and occurrence. Static page-1 insertion
  is local when that toggle is on. New static outputs persist an optional-additive
  `contentLinkGroup`: linked copies inherit the source's group and independent copies get a fresh
  group, so separate linked sets can coexist and empty copies retain their behavior after reload.
  When a legacy source first receives a group, every unfrozen output linked to it under the
  insertion rule receives that group too, adopting an existing sibling group when present. Frozen
  outputs remain unchanged, although their existing groups are still available for adoption.
  Headless `seed: false` creates an empty canvas without copying content, but it remains linked
  unless `linkContent` is false. Outputs with different explicit groups never seed each other;
  mixed grouped/legacy pairs require a shared `originId`. Two legacy outputs use shared origins plus
  the old empty-format fallback. Already-reminted legacy documents with no shared origins
  intentionally stay format-local because stored data cannot distinguish them from independent
  copies. `stripIds` captures link groups from shared origins and the empty-format fallback before
  re-minting template/import ids, preserving relationships for new instances. Add Formats has a
  tri-state Select all over mode-compatible channel presets not already in the document (Custom Size
  and Custom Video stay separate), disabled when no eligible preset remains, with capacity/frozen-source preflight before any output is added.
  Brand Studio, Add Formats, and Start a design share `designer/format-presets.ts` for media classification,
  provider groups, stable ID deduplication, and preferred-format priority. `category === 'video'` selects the
  Video tab; Start a design hides story-category `ig-reel`/`tiktok` from the photo list because their video twins
  `reel`/`tiktok-video` are the intended outputs. Saved unknown IDs stay ordered and editable in Brand Studio but
  are not converted into Designer outputs without known geometry.
  Static `seedChildren` performs a post-placement repair only for newly seeded outputs: ordered
  same-column text packs as whole units with their explicit/implicit backdrops, which share the text
  stack frame during initial reflow as well as later repair. Overcrowded stacks shrink within auto-fit
  floors, and overcrowded >2:1 formats split leading title copy left from body copy right. Icons scale
  with the aspect-aware type basis alongside nearby text. Icons, paths, and grouped leaves receive
  safe-area bounds without inflating zero-sized group containers or moving full-bleed artwork.
  Existing outputs and ordinary resizes do not run the repair pass.
  Newly seeded shape/text-masked photos use cover geometry and a nested source window recalculated inside the
  original crop, preserving its centre and zoom instead of letterboxing the mask or exposing cropped pixels;
  this applies whether the masked photo is grouped or ungrouped. Ungrouped, unmasked cover crops use the same
  normalization, while grouped unmasked logos retain their explicit crop. Intentional unmasked contain media
  keeps its fit, and existing outputs are never rewritten. Box-space painted product masks retain their frame
  aspect ratio and center within the reflowed frame rather than stretching away from the subject. Generated
  product scenes additionally require explicit per-format regeneration because each background's transparent
  product knockout is canvas-specific. Add Formats intentionally copies generated backgrounds as-is and shows a
  visible warning to regenerate each new format's scene; it never triggers provider calls. Later-page insertion
  is always local. Presets include grouped
  1080×1350 Instagram/Facebook/LinkedIn/Threads portraits and Facebook/LinkedIn squares with safe
  zones. `FormatThumbnail` lazily renders near-visible output/page previews through one queued,
  shared `output-thumbnail` stage and the existing video-poster projection. Its 100-entry LRU is
  scoped to the page view/symbols/size, with reference-only lookups during render and structural
  output/symbol fallback after the debounce, so unrelated page edits, undo, and save adoption do
  not invalidate every thumbnail or deep-compare the LRU on every drag frame. Image preloads are
  capped at five seconds so the serial queue cannot stall indefinitely. Never allocate
  full-resolution offscreen stages for this path or capture on every drag frame. Saved library previews instead use
  `renderLibraryPreview`, which retains the original full-size stage before scaling the final JPEG.
- **Output freeze is distinct from layer/track lock.** Optional-additive `output.frozen` is valid on
  v13 without a version bump (and remains additive when a later version lands). Snowflakes switch
  the flag through `setOutputFrozen` (store and headless op), and frozen tabs carry a visible Frozen
  label/tint. Duplication creates an editable unfrozen copy; linked duplication still cannot backfill
  a frozen source's missing origins. Switching output, exporting, and
  read-only clip/keyframe clipboard copies remain available. `output-freeze.ts` performs
  reference-fast, key-order-insensitive checks (including referenced symbol definitions) for the
  store's boolean-returning guarded actions and `DesignerDocService.applyOps`. Frozen
  canvas/Inspector/page/timeline/resize/remove/`setDoc` edits are rejected before selection/history
  changes, and the canvas shows a read-only hint. Pathfinder, Freeze Frame and captions use the
  same guarded actions and return before their own history commits. Explicit `pushHistory()` calls
  remain valid even when the document is unchanged (for example, concurrency markers). Headless rejection uses
  `DESIGNER_OP_OUTPUT_FROZEN`. History navigation, save adoption, explicit load/reset, version
  restore and remote collaboration documents use trusted raw replacement rather than local-edit
  guards; collaboration carries `frozen` in video output maps. No SQL migration is involved.
- **Pathfinder is multi-shape and atomic.** Two or more unlocked shapes/paths/icons compute fully
  before one document commit on the current output/page only; linked copies in other formats stay
  untouched. Unite merges every region, Minus Front subtracts every later shape
  from the first, Intersect is successive, Exclude keeps odd-coverage regions, Divide emits unique
  regions, and Outline removes fills. Disjoint results survive and are all selected. Contained
  regions become one compound path: `nodes` is the outer contour, optional `subpaths` carries every
  contour, and `fillRule: evenodd` preserves holes across Konva, server rendering, resize/reflow/warp,
  and SVG export. One Undo restores every input. Canvas-space outlines include each element's
  rotation (origin pivot) and flips (center pivot). Axis-aligned rectangles sharing a horizontal or
  vertical strip use the exact interval path in `path-boolean.ts`; vertical merging writes all four
  corners in top-left → top-right → bottom-right → bottom-left order. Offset Path and Live Corners
  instead use the pre-transform local outline, so the element's existing rotation/flips apply once.
- **Design/template previews are best-effort, never save blockers.** Video saves render through
  `DesignPreviewService`; image saves use that server renderer when no client thumbnail arrives.
  Org-owned background `fileId`s resolve through the folder storage adapter before the remote URL,
  and failed remote image loads are evicted so a later save can recover. `.pdesign` export also renders
  when its source has no resolvable preview and then triggers targeted healing of the latest source.
  A render failure keeps the previous preview, and preview replacement cleans up only the old File
  row it actually replaced. Legacy remote video clips with no File row use the bounded streaming
  frame extractor (never the 256 MB whole-buffer path), and only successful posters stay cached.
  Share opens a dialog whose team Can edit URL is derived from `currentDesignId` as
  `/media/designer?designId=<id>`; Can view targets `/media/designer/view?designId=<id>` instead.
  The view route never mounts the editable store, autosave, or collaboration socket. Team and public
  previews share `design-preview-view.tsx`, server-render selected outputs/pages through
  `DesignPreviewService`, and use the video time-zero poster. One `DesignShare` per design stores the
  client token, enabled/comments settings, expiry, approval, and bounded feedback. Client links live at
  `/share/design/<token>` and reflect the latest saved doc; opening Share does not implicitly save.
  Re-enabling a disabled link rotates its token exactly once through a conditional write and clears the
  old approval; concurrent enables reuse the persisted token instead of rotating again. A settings
  save writes `enabled` only to disable; turning a link on goes only through that conditional
  re-enable. Any document update clears
  approval atomically through `DesignRepository.update`, so the latest saved revision can be approved
  again; comments remain as history and metadata-only updates do not reset approval. Can view is only a
  read-only route, not an ACL: the dialog states that teammates with existing edit access can still edit.
  Deep-linked loads reject HTTP and error-shaped responses with a visible unavailable state instead
  of treating an error body as a DesignerDoc.
- **Video clips are canvas objects too.** The tool palette applies to both document kinds: a clip
  carries the same geometry an element does, and a drag writes back through `clip-geometry.ts` as a
  DELTA — writing absolute values would collapse a keyframed clip's animation onto whichever frame
  was showing. A keyframe sitting under the playhead is edited in place; otherwise the base props
  move. Track types `shape` and `raster` (doc v5) exist so shape and paint tools have somewhere to
  put their output on a timeline. Doc v9 adds optional `fillGradient`/`align`; doc v10 adds optional
  `fontStyle` (`normal`/`italic`) and format-local `groupId`. Style fields propagate through linked
  edits and the clip-op whitelist; `groupId` never does. Text corner transforms scale the rendered
  `fontSize` through that same base/keyframe path, while side handles only re-wrap. Generic new Text
  starts at 400 Normal; named presets keep their authored weight. The video overlay is the sole owner
  of clip drag/transform geometry: the static Layer handlers return early in video mode, and every
  selected visible node commits through silent clip updates plus ONE history push. Shift/Ctrl/Cmd-click
  and marquee use `selectedClips`; grouped members select together, duplicate/paste remaps group ids,
  and `video-reflow.ts` supplies one group box so relative geometry survives resize/seed.
- **Video clip arrangement is an atomic track edit.** `output.tracks` is back-to-front for the Konva
  preview, time-zero poster projection and injected frame renderer. `designer-doc/clip-arrangement.ts`
  plans Bring Forward, Send Backward, Bring to Front and Send to Back; the store's
  `arrangeVideoClips` is the single commit path for the canvas menu, timeline menu and clip Inspector.
  A multi-selection moves as one block with internal order preserved. Persistent groups and active
  transition pairs expand together until stable, so a transition partner also brings its whole group.
  The completed plan is rejected with a `transition` outcome if extraction, neighbor bridging or
  merging would still add or remove any rendered transition pair. Whole tracks reorder intact. A partial selection leaves unselected clips on its source track and
  merges only into an unlocked same-type track with clip capacity and no effective-interval collision
  (including `freezeAtMs`), otherwise it inserts a compatible track at the requested stack position.
  Timing, trims, transitions, keyframes, IDs, `originId`/`groupId` and content/style objects stay
  unchanged, and arrangement is format-local. Audio selections, locked source tracks, frozen outputs,
  unknown refs, extremes and track-cap failures are explicit non-edits with disabled controls or a
  warning and no empty history entry. A successful command commits ONE history entry and one Undo
  restores every clip and track. Static-element `reorder` remains separate and unchanged.
- **Canvas input works with mouse and touch.** Stage tools share `MouseEvent | TouchEvent` handlers,
  the canvas owns its gesture with `touchAction: none`, and a short touch tap places a default shape
  through `rectFromTap` while a drag uses the authored box. Text and caption hit surfaces cover the
  full box (`fullBoxHitProps` or a transparent hit Rect), never just the painted glyphs; coarse
  pointers enlarge the Transformer anchors. Two-finger pinch-zoom is anchored at its centroid through
  `canvas-pinch.ts`; pinch start explicitly stops the active Konva node drag and flushes any active
  paint/marquee through its normal end handler, then the container capture phase suspends new tool
  commits until every finger lifts. Do not add mouse-only Stage handlers or reintroduce a
  synthetic-mouse duplicate commit after a touch gesture.
- **Inspector formatting preserves the active rich-text selection.** While text is being edited, the
  Text panel remembers the last non-empty contenteditable range only while focus stays in the editor or
  Inspector; collapsing the range or moving outside clears it, and so does a discarded edit session —
  Escape, or the overlay unmounting because its target vanished, announces the discard so a later
  Inspector change styles the whole layer instead of a range nobody has highlighted any more. A
  partial edit on otherwise flat text
  creates rich runs instead of changing the element-wide style. When an Inspector edit changes the runs
  mid-edit, the editing overlay rewrites its contenteditable DOM from the new runs and restores the
  saved range, so typing after the Inspector edit still commits the styled runs. If uncommitted typing
  has diverged the editor text from the store text, the typed characters win: the overlay applies only
  the style delta between the previous and new runs — mapped across the divergence — so typed
  characters survive and pick up the style only when the selection visually covered them. The overlay
  sets the editor's initial `innerHTML` imperatively — React-owned `dangerouslySetInnerHTML`
  re-applies on every rerender and would wipe typing. The content-editable commit path stores
  only the primary font family from every quoted or unquoted stack (or inherits the element font),
  accepts only bounded pixel font sizes, and drops oversized run colors. Bounds come from
  `designer-doc.limits.ts` (`MAX_FONT_FAMILY_LEN`, `MAX_COLOR_LEN`, `MAX_RICH_TEXT_RUNS`), never local literals.
  Combined text is capped at `MAX_TEXT_LEN` with a visible toaster warning; runs beyond `MAX_RICH_TEXT_RUNS`
  are coalesced into the final run with a formatting-simplification warning so text is not lost.
  Enter-to-edit prevents the key's default action so selection/focus cannot replace the text with a newline.
- **Selection offsets live in serialized text space.** Offsets the Text panel measures inside the
  contenteditable editor count every text node character, one per `<br>`, and one `'\n'` before a
  `div`/`p` block's content when something precedes it on the same line — exactly the text
  `serializeNode` commits, because `applyStyleToRuns` slices run text in that space. A block always
  ends its line, so a sibling after one starts on a new line even when the block is empty; Chrome's
  trailing placeholder `<br>` is that empty line, not an extra break. The counting rule is shared in
  `text-serialization.ts` so offsets and the commit serializer cannot drift.
  Measuring with `Range.toString()` instead skips `<br>`s and block newlines and styles the wrong
  slice of multi-line text. While an edit is in progress the editor text can also diverge from the
  store run text (typing commits on blur); offsets are mapped across that divergence
  (`text-run-map.ts`, common prefix/suffix) before they touch runs.
  Ordinary content-editable commits change only text/rich runs and retain the existing box's shrink-to-fit
  behavior. `measure-text.ts` owns growth for the explicit Inspector Size control: height grows for wrapping,
  width only for one unwrapped overflow word, growth never shrinks a manual box, and output bounds and
  alignment anchors are preserved. Canvas Ctrl/Cmd+> and < match those keys with or without Shift;
  physical `Comma`/`Period` codes require Shift and a non-letter key so Dvorak paste and unshifted
  Cmd+comma/period are untouched. `text-shortcuts.ts` ignores ordinary text-entry focus but remains
  available in the inline contenteditable, and covers every selected static text or video text/caption
  clip. Static shortcuts start at the fitted size and adjust rich runs independently. An already shrunk
  box keeps its geometry; an unshrunk box grows through the same bounded helper so each increase paints
  at the new size. Unset caption sizes start at the renderer's 28px fallback. Inline blur serialization
  applies shortcut deltas instead of restoring stale run sizes.
- **Text defaults and auto-fit are output-aware and opt-in.** `add-text.ts` scales every new-text
  preset and measured starting box through `textStyleScale`/`typeBasisPx`, including video text;
  this creation/preset scale is clamped to 0.5–4, while linked copies deliberately keep the
  unclamped `typeScaleRatio` so existing variants remain proportional. Context-menu insertion must
  use that same helper. Static elements carry optional `autoFit` and
  `autoFitMinFontSize`: absent preserves legacy height-only fitting, explicit false disables
  shrinking, and true uses shared `fit-text.ts` layout to fit both dimensions (including long
  unbroken words and straight rich runs) without changing the authored box. The minimum defaults to
  8px, never grows small runs, and scales with linked/reflowed/corner-resized variants. The Inspector
  persists the pre-enable state in optional `autoFitPrevious` (`null` means absent) and
  `autoFitPreviousMinFontSize`, so disabling after deselection, reload or collaboration restores the
  exact earlier behavior; the saved minimum scales with the same geometry rules, both snapshot fields
  clear on restore, and neither is read by renderers. Auto-fit font-size edits change only the authored ceiling. Konva,
  node-canvas, SVG, preflight, previews and Bulk Create consume the shared result; curved/on-path and
  video/caption layout stay separate. Doc v18 adds optional `textOrientation` to static text and video text clips.
  Vertical Type stores the original editable text plus `vertical`; `text-orientation.ts` supplies the shared
  grapheme-wise projection used for creation measurement, Konva, node-canvas, SVG, video preview, frame rendering,
  and preflight. Curved/on-path layouts retain their own geometry. Never persist projected newlines as source text.
- **Desktop/mobile workspace shares one store and tool registry.** Desktop docks Inspector, Layers,
  Elements, Brand, and AI in `workspace-panel.tsx` using `OverflowTabs`; the open desktop panel is a
  320px flex item beside `data-designer-canvas-area`, not an overlay above it. That remaining-width
  wrapper owns the canvas, SelectionToolbar, and collaboration cursors. SelectionToolbar centres in
  the same unobstructed area and wraps within its width, so Delete and image AI actions remain
  pointer-accessible beside the panel at desktop widths; collapsing the panel returns the full width. Elements, AI, and Brand mount on their first visible
  activation, then stay mounted under hidden wrappers so results and in-flight work survive tab and
  collapse changes without eager fetches or hidden job adoption. Selection never changes the user's tab
  or collapsed state; Layers multi-select/rename and Brand/AI workflows stay sticky, and Expand restores
  the active tab. Active-tab/collapse preferences persist per organization while legacy Layers and Brand
  open preferences remain fallback inputs. Mobile starts with Inspector closed and applies desktop
  preferences only after the actual viewport is known. The rail Brand action and Tools ▸ Workspace commands
  select those tabs, History/Versions sit beside Undo/Redo, Templates sits beside Save, and View remains
  display-only. History, Versions, and Template Fields keep their persisted floating-panel positions.
  `mobile-designer-tools.tsx` keeps prominent quick actions and one shared, non-modal overlay sheet for
  Inspector, Tools, Brand, and Layers. At 1025px and below an open design automatically uses the CSS
  fullscreen surface; returning to Start a design exits it. The narrow top bar keeps Back, a flexible
  design name, all menus behind one menu button, Undo/Redo, fullscreen, and Export. Sheets overlay the
  bottom of the canvas at 32dvh (Half) or 65dvh (Expand), with collapse, accessible snap buttons, and a
  pointer/keyboard drag handle; they never resize the canvas. The first canvas gesture dismisses a sheet
  without committing a tool edit, and Escape closes the sheet before exiting fullscreen. Only one sheet
  is active at a time, long bodies scroll independently, and Brand mounts only in its active mobile layout.
  Mobile keeps design rename and timeline collapse/zoom-to-fit available.
  The video timeline also has organization-scoped local preferences for comfortable/compact density,
  per-track/all-track collapse, whole-panel collapse, and height. These are editor-only store fields,
  never document/history data. Compact mode subtracts the reclaimed row height from the panel so the
  canvas actually grows. `timeline-workspace.ts` owns density constants, preference validation, and
  responsive height bounds; `timeline-geometry.ts` and `timeline-marquee.ts` share cumulative row tops
  so cross-track drops, the new-track zone, and marquee selection remain correct with collapsed rows.
  The splitter supports pointer drag plus Arrow Up/Down and Home/End; it is hidden on mobile, where the
  wrapping toolbar and selected-clip timing fields remain available beside the Inspector sheet. Desktop
  keeps a 240 px minimum canvas; when that and the minimum timeline cannot both fit, the workspace column
  scrolls instead of collapsing the canvas. Mobile sheets retain their 32dvh/65dvh snaps and the canvas
  keeps its flexible sizing underneath them.
- **Inspector is task-tabbed per element category** (`panels/inspector-tabs.tsx`): image gets
  Layout | Style | AI Tools, text gets Layout | Text | Effects, shape/path/raster/icon/symbol/fill/group/mixed
  get Layout | Style, and adjustment gets Layout | Adjust. `inspector-panel.tsx` owns the sticky
  `OverflowTabs` bar (below the always-visible Linked/Unlink row) and the category discriminator;
  each inspector takes a `tab` prop and wraps its controls in `InspectorTabGroup`s, which hide inactive
  groups with `hidden` instead of unmounting — in-flight AI jobs, mask canvases, rich-text selection and
  control drafts survive tab switches. Each group is a labeled `tabpanel` linked to its tab's stable
  per-Inspector ID. `CommonInspector` splits geometry/alignment/layer order (Layout)
  from opacity/blend (`styleTab`: Style normally, Effects for text, Adjust for adjustment layers), and the
  shared `EffectsList` lives on Effects for text and Style elsewhere. Text effect presets use an
  equal tile grid with per-effect active/toggle state and one atomic Clear effects action; Arc, Wave,
  Circle and Custom are mutually exclusive path modes, while the other effect channels coexist. Path,
  shadow and outline detail controls live only on Effects, and Clear effects removes all effect channels
  without touching rich runs, base formatting, geometry, opacity or blend. Text keeps line/letter spacing
  visible and folds paragraph space, first-line indent and horizontal scale into a default-closed More
  spacing section. Style and pairing tiles render their real fonts and highlight exact canvas-scaled
  base-preset matches without treating rich-run overrides as mismatches. Every control keeps exactly one
  primary home. Active tab and `InspectorSection` collapse state persist per category per org in
  localStorage (`designer-inspector-tabs-<orgId>`), hydrated in a microtask that merges under any earlier
  click; selection changes never write the preference, so they cannot force a tab. Sections collapse
  through `Disclosure`'s `keepMounted` mode, never by unmounting draft-holding bodies.
- **Timeline gestures and exact timing.** Clip move/trim and ruler scrub use `trySetPointerCapture`
  from `pointer-capture.ts` (an inactive pointer returns false instead of throwing; every Designer
  capture call goes through it), with pointer-id checks, cancellation/lost-capture handling, and
  bounded horizontal/vertical auto-scroll.
  `clip-timing.ts` shares the drag's move/trim rules with the Inspector's Start/End/Duration steppers
  and the expanded mobile timeline's compact selected-clip editor. These are clip-local and separate
  from the output-duration stepper. Each changed stepper edit commits one history entry (unchanged
  blur is a no-op), and `clip-source-duration.ts` supplies a reactive source bound only after a
  successful probe. Failed probes never cache the 10-second insertion fallback as the real duration;
  they back off for 30 seconds and accept late metadata. Auto-scroll adds viewport displacement to
  drag deltas and only runs after actual pointer movement.
- **Timeline transport and Inspector essentials.** `timeline-split.ts` is the single split guard for
  the transport, S shortcut, context menu, and store: an unlocked selected clip, a strictly interior
  playhead, and at least 100 ms on both sides. Invalid cuts are no-ops; valid splits select the right
  half, and Freeze Frame selects the inserted hold so the Inspector and a repeat shortcut act on a
  live clip rather than the replaced original. Split is a labeled transport action. Freeze Frame
  inserts a 2 s hold at the cut: it clones
  the original clip's crop/fit/focal/filter/mask/blend state, bakes any keyframed or motion-path
  transform at the cut, and carries no keyframes, motion path, ramp, fades or transitions. The hold
  freezes the source frame the clip shows at the cut through its speed, reverse and speed-curve
  mapping. The resumed half keeps the whole remaining source window, continuing from that same cut
  source through the original end with its speed curve split at the cut, and keeps the original
  outer fade-out and outgoing transition. The first and resumed segments split keyframes and motion
  paths at the cut with interpolated boundary values; only the original outer fades/transitions
  survive on them.
  Boundary frames carry only the props their own keyframe group animates (manual, entrance,
  emphasis, exit), so they never override another group. The split goes through the shared
  `splitKeyframes` (`designer-doc/keyframes`). An entrance that straddles the cut continues on the
  resumed half, and a looping emphasis resumes at the phase the hold froze. Eased segments keep
  their authored shape — the boundary handles are derived from the original curve, including the
  midpoint frame that `easeInOut` requires. An existing freeze tail moves with the resumed half
  instead of being duplicated. The hold ripples later clips on every unlocked output track by 2 s,
  so a flush successor stays flush and aligned narration/other tracks stay in sync; locked tracks are
  skipped because they refuse clip edits. A clip spanning the cut is split at the cut (its pre-cut
  half stays put and its post-cut half shifts, using the shared split animation/source/beat mapping
  and rebasing clip-local `beats` on the second half), while a freeze tail spanning the cut extends
  its hold so its release shifts too. Every clip created by Freeze Frame or a cross-track split uses
  the shared `genId` allocator so IDs stay unique. The output duration grows only when the inserted
  hold pushes past the current end. It never creates a zero/negative interval, and a hold that would
  pass the 180 s cap is a no-op.
  Consecutive clips follow the renderer's
  `from.endMs <= to.startMs` transition rule, including gaps and fractional flush cuts. A 24×16 badge
  sits in a dedicated top lane clear of the ruler and both full-height trim edges; tiny cut-only pairs
  omit it, but every pair with an existing transition keeps its control. The badge opens the existing
  transition popover; do not add another timeline model. Freeze Frame (Ctrl+F) reuses the same
  timed-text contract as Split: the frozen hold (`speed: 0`) shows the reveal/caption state it held at
  the cut for its whole length, and the resumed segment continues at `resumeOffsetMs` instead of
  replaying. It also partitions clip-local `beats` like Split: the first and resumed parts keep only
  the beats in their own windows, the resumed grid is rebased to its start, and the hold carries no
  beat grid. The transport's duration stepper uses `setVideoDuration` and the shared 1–180 s cap. Clip
  replacement/background removal lives in `clip-media.ts`; static replacement shares
  `image-replacement.ts`. Replacement preserves frame, fit, and focal intent, remaps same-aspect crops,
  and derives a bounded frame-aspect cover crop around the old relative center when source aspects differ
  (or clears an unmeasurable incompatible crop), so explicit crops never letterbox the frame. It adopts
  the new owned File, clears original/smart-filter and painted-mask state, propagates linked content,
  and commits one Undo. OS files, Insert Image/My Files, and Elements still images share one validated
  metadata drop route. A compatible unlocked, visible static image or image/sticker clip is outlined at
  its own bounds with **Drop to replace**; a direct drop or Alt/Option-drop replaces it exactly once,
  while Shift-drop forces insertion over a compatible target and blank/unsupported targets retain
  insertion/SVG-import routing. The media picker stays mounted during an outbound drag but becomes
  pointer-transparent in a macrotask after `dragstart` returns (synchronous hit-test removal cancels
  the drag in Chromium), so the canvas receives dragover/drop; cancellation restores it and only an
  accepted copy drop closes it. Video/audio clips are never targets,
  undecodable sources leave the old target untouched, and target failures are not reported as upload
  failures. Existing library/stock source Files are never deleted. Only a newly uploaded OS File is
  cleaned up after decode/apply failure, and refused cleanup reports that the upload remains in the
  library. Generation returns a review candidate and does not edit the doc; Apply commits once after the
  before/after dialog. Static
  (`ai-image-actions.ts`) and clip paths share `background-removal.ts` geometry: preserve the existing
  crop/fit/focal geometry by default, with preserve-frame contain and aspect-correct canvas fitting
  as options. Apply keeps original pixels as `src`, rasterizes the reviewed alpha into the final
  element box through `computeMediaDraw`
  (contain/cover/crop all included), uploads that box-space bitmap as `maskSrc` through
  `background-removal-mask.ts`, and commits once after the before/after dialog. If mask preparation
  fails, Apply falls back to the old flattened cutout rather than discarding the provider result.
  Cancel, stale results, mask-path Apply, dialog close, backdrop dismissal, and modal-host teardown
  discard the unreferenced cutout exactly once; cleanup is deferred while Apply or a brand-sticker
  save is in flight, with dismissal re-checked on settlement. Only Apply retains the original cutout;
  a brand-sticker save retains its separate sticker File and Brand Kit entry, while Cancel, close, or
  dismissal still discards the cutout. Queue handoffs first promote temporary artifacts
  through `POST /files/:id/promote-queue-artifact`, which clears expiry after RBAC and quota checks.
  A later aspect-changing resize remaps the box-space mask through the old and new media geometry and
  uploads it in the same history commit; no provider call is made. It first samples the old box rect
  into the old source rect (box → source), then renders the new source rect into the new box rect.
  Pixels outside the old cover crop have no alpha information and remain transparent if a resize
  reveals them. Live mask buffers are seeded only after the gesture's stale check. Broken image/mask
  elements are not paintable and must not reach `drawImage`; a broken mask degrades to the plain source image.
  Magic Grab (`magic-grab.ts`) uses the same cutout plus an opaque white-subject-on-black source
  mask and a review dialog. The server reconstructs only through the resolved masked-inpaint path,
  never unmasked image-to-image generation, and composites by mask luminance so unrelated pixels
  remain original. The Inspector requires both background-removal and inpaint availability. Static Apply
  replaces/inserts adjacent layers; still-video Apply uses adjacent tracks. Both commit once, select
  only the subject, and delete the temporary inpaint-mask File. It does not claim moving-subject
  extraction from video footage.
  Every Designer-created working raster (paint, pixel/smart-filter output, layer/cutout/inpaint masks,
  Magic Grab reconstruction files, and materialized inline rasters) carries `internal: 'design-asset'`.
  `commitCanvas` applies the stamp on both size-switched upload endpoints. Ordinary list, search, and
  folder queries hide internal and AI Designer working rows, while org-scoped direct ID/path reads keep
  saved documents, history, versions, templates, and renderers working. Never stamp user imports or
  exported deliverables, and do not reclassify legacy rows whose ownership cannot be established.
  Outpainting (`outpaint.ts`) uses one prepare/review/Apply candidate flow for selected images and
  whole pages. The dialog owns pending/error state and blocks duplicate requests. Directional input
  is the exact cropped/cover display frame, restored from the same bitmap; canonical mode geometry
  is independent of provider-returned pixel dimensions. Directional requests use `POST /media/outpaint`;
  whole-page requests send the browser-composed source and mask to `POST /media/outpaint/page`, which
  pins Replicate Flux Fill instead of using the generic inpainting default. Both server paths use the
  shared background-only expansion prompt and append optional user guidance without dropping its
  no-unrequested-text-or-objects constraints. Whole-page Apply inserts a generated extension whose
  original-page rect is transparent, then translates every ORIGINAL layer by the same centering offset
  without flattening the selected image, other layers, or page background.
  Final compositions are referenced `internal: 'design-asset'` Files, hidden from the library;
  cancel/stale cleanup uses `/media/outpaint/cleanup`, while Apply and Undo/redo retain them.
  Product scenes (`product-scene.ts`) reuse one compatible product extraction plus three explicit masked-inpaint
  requests per selected format, capped at four formats/12 generations per run in both the dialog and preparation
  guard. The Inspector offers minimalist/luxury/promotional/lifestyle art direction and a per-format variation
  picker; the active format is always selected and other eligible linked static formats are explicit opt-ins.
  Eligibility requires matching `originId` AND `src`, plus compatible mask state, so a linked copy displaying other
  pixels never receives the active product's mask. Each target's source and inverse-subject masks are composed in
  its own canvas space with that product copy's media geometry and transform. Generated backgrounds are cleared
  only under fully opaque subject pixels, preserving opaque antialiased edges, then saved as internal design assets.
  A failed non-active format cleans only its own new assets and is named in a dialog warning while successful
  formats remain reviewable and applicable; active-format/zero-success failure still cleans the whole candidate.
  On Apply the new cover background sits above the bottom contiguous run of visible full-bleed image/shape
  backdrops but below all foreground content; the still-editable product remains above it. Optional v17 product-
  scene IDs associate each generated background with its product, are remapped by format cloning, and let
  regeneration replace the old generated layer instead of accumulating hidden backgrounds. Pre-v17 builds refuse
  these v17 scene documents on rollback. Replaced assets remain available to history. Newly needed cutout masks
  and all chosen backgrounds commit through one `setDoc` plus one `Generate product background` history entry
  across every successful output/page. Candidate history/index/length and every target identity guard reject stale
  writes; cancel, stale, and unselected variations use the same org-scoped internal-asset cleanup. Apply marks all
  chosen assets retained before its first await, so a mid-Apply dialog close cannot delete them; post-upload
  preparation failures clean up orphaned masks. Add Formats itself never triggers generation. No provider,
  standalone studio, or linked-format propagation.
  `cutout-refine-controls.tsx` arms the same mask for Restore
  (white brush) and Erase (alpha removal); still-image clip masks use optional-additive doc v11
  fields and mirror through `video-canvas-overlay.tsx` and the isolated frame-render buffer. Static
  Konva and node-canvas painted masks apply the same origin-pivot rotation and centered flips as
  their layer; the stencil itself stays in local `(0,0,width,height)` coordinates. Static Restore and
  Erase map pointer coordinates through the inverse origin-rotation and centered-flip transform for
  both stroke start and movement; ordinary raster painting and video clip masks retain their mapping. Legacy
  flattened cutouts without originals say so. `doc-file-refs.ts` collects and remaps all three file
  references. `use-pixel-ops.tsx` must not let an older rebake overwrite a newer media source. Static
  and video Inspectors share `corner-radius-control.tsx` and `text-style-control.tsx`.
- **Timeline hit-testing starts at the scroll viewport.** `timeline-geometry.ts` owns row/new-track
  geometry, duration-preserving keyboard moves, and the separate zoom-aware snap and collision
  thresholds. Never measure drop rows from the toolbar wrapper or reuse edge-snap tolerance to
  relocate collisions. Inserts use the playhead's first free compatible unlocked track; only an
  occupied set of compatible tracks or the explicit below-last-row zone creates another track.
- **One video element per clip in the editor.** `video-element-registry.ts` is shared by the
  playback engine and canvas overlay, with consumer-scoped ownership. The engine plays that element
  for picture + sound; the overlay paints its frames and seeks only for scrubbing/entry/drift. Never
  create a second hidden video for canvas drawing, and never let one consumer's teardown destroy the
  other's element. Same-id `src` changes must reload the shared element.

- **Static clipboard paste is source-aware and atomic.** Copy/Cut captures the source output's type basis and the complete selected group subtree in z-order. Cross-size paste uses `seedChildren`/`smartReflow` with fresh element/origin/group IDs and remapped included parents. Right-click Paste receives Konva document coordinates (including zoom/pan), centers the complete post-reflow leaf bounds at that point, and translates/clamps the batch together; keyboard paste retains +20/+20 after any required reflow. One Undo removes the whole batch. Video clip clipboard timing is a separate, unchanged path.
- **Custom motion paths extend the shared keyframe evaluator (doc v15).** A visual clip may carry
  `motionPath` with bounded canvas-space `{x,y,tMs}` points, path-level easing, and off-by-default
  `followRotation`. `designer-doc/motion-path.ts` samples clip-relative timestamps and adds displacement
  from the first point to keyframed x/y, so opening frames do not jump; rotation adds normalized tangent
  delta only when enabled. Preview, poster, motion-blur subsamples, and Chromium export all use the same
  injected evaluator. Paths are format-local like keyframes. Recording and point edits use silent writes
  plus one Undo; whole-clip/group drags translate paths, duration edits rescale timestamps (ordinary
  existing keyframe times stay unchanged except exit presets), and split retains the original timing
  domain/easing, adds an interpolated boundary, and carries displacement/tangent offsets so rendered
  geometry is continuous even on repeated splits. Reflow scales relative geometry by the clip's final
  box factors and anchors the trail to the reflowed rendered start, including split-half displacement
  offsets. Points can be selected on canvas or in the Inspector and deleted there for touch/keyboard;
  right-click deletion remains available. Fewer than two usable points are inert.
  Editor trails/handles never enter exports.
- **Copy/Paste Animation is allowlisted, org-scoped, target-relative, and atomic.** The in-memory
  `animationClipboard` binds one deep-cloned `AnimationSnapshot` to `useUser().orgId`; it is not
  persisted, never enters the OS clipboard, and cannot be read or pasted after an organization change.
  `designer-doc/animation-clipboard.ts` captures only visual keyframes/easing, KAN-16 motion paths,
  and text reveal plus the numeric source context needed for remapping. It never captures content,
  asset/file references, IDs, groups, crop/focal state, timeline placement, speed, transitions, or
  motion blur. Volume keyframes are reported as skipped and the target's audio/fade fields and volume
  keyframes stay intact. Audio clips instead retain the separate in-memory `keyframeClipboard` and
  Copy/Paste Keyframes commands, which deep-clone and merge clip-relative keyframes so volume envelopes
  can still be copied between audio clips. At a coincident visual/volume keyframe, the preserved target
  volume keyframe's easing wins for the shared keyframe.
  Position/rotation values paste as target base + source delta; width/height/fontSize use the finite
  target/source base ratio; opacity stays normalized. Keyframe, reveal, and path times use normalized
  clip progress. Paths re-anchor from source base center to target base center through KAN-16's
  translate/rescale helpers, retaining path-local deltas, easing, follow rotation, and split metadata.
  Paste replaces compatible visual animation rather than merging stale effects, skips fontSize on
  non-text and reveal outside text, and preserves target-owned fields. Timeline, canvas, and Inspector
  commands share `animation-clipboard-actions.ts`: a right-click inside multi-selection retains it,
  groups expand, locked/unknown/incompatible targets are reported, frozen outputs reject the write,
  and accepted targets commit one current-output-only document replacement and one `Paste animation`
  Undo. Linked `originId`s and other formats are never propagated. The clipboard survives ordinary
  selection changes; unsupported copies clear stale snapshots.

- **Gesture commits and history stay immutable.** Static drag frames batch every moved node into one
  current-output-only write through `updateElementsEphemeral`; `commitElementGesture` then applies
  linked edits once and pushes one Undo. Transform frames synchronously bake Konva scale into geometry,
  throttle only their ephemeral store writes, and commit through `updateElement` plus ONE `pushHistory`.
  Node snapping is likewise synchronous during `dragmove`; rAF is only for guides/HUD and store writes,
  so same-frame release commits the snapped position. Static and video gestures bracket their work with
  `beginGesture`/`endGesture`, which suppresses autosave and collaboration broadcast until the final
  write. The shared video Transformer does not open a second hold: the clip overlay owns it, releases
  it when the target is deleted, leaves the playhead, unmounts, or finishes, and uses per-gesture tokens
  so an earlier async commit cannot clear or suppress a newer drag. Static drag start also selects an
  unselected target through the normal group-aware handler. Remote documents received during a hold
  preserve dragged/selected elements' and clips' local geometry and keyframes while accepting all other
  remote changes; normal release then reconciles and broadcasts the merged document once. History stores
  immutable document references with structural sharing, never JSON-cloned snapshots: every edit must
  replace the affected document/output/element/clip objects and must never mutate an object reachable
  from an earlier snapshot. Materialized-save adoption keeps the `history` ARRAY identity for paid async
  result guards, replacing its current snapshot only when that snapshot is exactly `sentDoc`; a silent
  edit therefore keeps its pre-edit Undo snapshot. Saved indices become `-1` when branching or eviction
  discards the saved doc. `pushHistory` refuses a snapshot that is value-identical to the entry at the
  cursor — a stop dragged away and released at its original offset, or the already-active gradient type
  clicked again — so a no-op write never leaves an Undo that changes nothing. The comparison rides
  structural sharing (it compares references before descending) and never serializes the document.
  A suppressed write adopts the live doc as the cursor snapshot in place, so the
  `doc === history[historyIndex]` identity `markSaved` and the remove-format Undo depend on survives
  without adding an entry or changing the history ARRAY identity.

- **Autosave adopts materialized assets.** Create/update responses carry the validated document with
  large inline rasters replaced by stored URLs. `designer-autosave.ts` adopts that document only when
  the captured design id, document reference, name, and `designSession` are current, without a history
  entry. `reset`/`loadDesign` bump that session; first-create promises are scoped to their new-design
  queue/session, and an ID-less intermediate request is skipped once creation has installed an ID, so
  slow or silent first saves cannot POST duplicate rows. An in-flight edit always wins and is
  materialized by the next save. Automatic writes are serialized per design and coalesced by document
  reference AND name; a stalled design never blocks another design, and switching designs does not
  discard queued work. Idempotent update PUTs have a 30-second timeout; create POSTs are not blindly
  timed out and retried because their server outcome may be uncertain. Manual Save bypasses retry pause, idle
  capture, and queued writes (joining an identical write only before its network request starts), and
  returns `persisted`/`skipped`/`failed`; missing-ID, skipped, and failed results produce a failure
  toast, while a successful PUT remains `persisted` even if a newer local edit stays dirty. Failed
  manual writes reschedule retry. Retry timers/counters are per design, one design's success cannot
  cancel another's retry, and idle queues plus bounded state maps are pruned. Stale responses never
  adopt or mark clean a newer live document; if an older same-design request settles after a newer
  successful write, the newest successful document is sent again to restore server ordering. Static
  preview capture receives the exact captured doc, shares one task per doc, runs after idle for
  autosave, and is promoted to immediate work by manual Save; stale uploaded File rows are trashed,
  and name-only saves reuse the persisted preview. Video saves still omit client snapshots. Create
  and update saves drive the Saving indicator, including the first create.
  Loaded designs also retain the server `updatedAt` revision. Every Designer PUT sends the newest revision any local
  path observed — the queued request, this session's last successful save, or the store (which also adopts version
  restores and folder moves) — instead of preferring an older queued snapshot. The repository applies it as an atomic
  conditional update scoped to live rows; a stale write returns 409 instead of overwriting a newer save, and a
  soft-deleted design returns 404. Queued writes adopt each successful response's revision per design session, so
  their own serialization does not cause a false conflict, and a queued write whose design session was replaced is
  skipped without landing or asking again. On 409 the Designer opens a blocking, localized conflict dialog: Load
  latest explicitly replaces the local canvas and trashes the rejected PUT's preview upload, while Keep my version
  first snapshots the remote document as a named version (localized "Before conflict save") and then retries against
  the remote revision. While collaboration is on, every 409 retries against the fetched revision silently — the Yjs
  room already carries peers' shared edits, and a conflict caused by a writer outside the room (another tab, the
  `designerDesign` agent tool) is deferred: that writer holds its own revision and gets the dialog on its own next
  save, while agent overwrites stay recoverable through #940's automatic snapshot. Collaboration, the modal manager,
  and the translator are read through stable references, so toggling collaboration, opening any modal, or an unrelated
  re-render does not rebuild the autosave instance (which would drop a pending debounce and its queue). Ordinary
  failures retain the retry behavior above. The `designerDesign` agent tool forwards
  its loaded revision too, in addition to its pre-overwrite automatic snapshot.

- **Elements shares the existing stock and insertion paths.** `panels/elements-panel.tsx` reuses all six stock browsers in a compact, opt-in draggable mode, lazy-mounting each visited category and keeping its search state alive. Click and drag selections both go through `use-designer-media-insertion.ts`, the same callback used by the Insert picker; direct stock vectors import once only while still stock-sourced. Canvas stock drops carry a validated metadata-only MIME payload and return before OS-file upload handling, after the frozen-output guard. Drop-point geometry preserves each asset's aspect/default sizing and late-probe corrections preserve the drop center. In image mode the shared inserter rejects video/audio with an explanation instead of calling the mode-switching timeline helper; animated stickers use their static thumbnail, probed for its own natural dimensions rather than inheriting the MP4's dimensions. Do not add a second provider search, import, or media-routing implementation.
- **Animated stock stickers are video media in video designs.** `stock-stickers.tsx` marks an MP4 pick as `type: 'video'`;
  video-mode `onInsertMedia` must route that pick through `addMediaToTimeline` (real duration/dimensions,
  `mediaType: 'video'`, playback/seek/poster/export), never `addImageClipToTimeline`. Animated stickers
  use the static-sticker sizing rule too: contain within 80% of the canvas without upscaling a small
  source rendition. Ordinary videos still contain-fit to the full canvas. Static stickers remain image
  clips, and existing `fileId` references pass through unchanged.

- **Stock vectors and icons.** Pixabay vector searches omit blank `q`, cache for 24 hours, and
  prefer `vectorURL` with the documented raster fallback. Only actual SVG URLs are rasterized into an
  owned PNG File before insertion; raster fallbacks use ordinary URL import without upscaling.
  Icon wrappers set both `fill` and inherited `color`, so outline
  artwork using `stroke="currentColor"` follows the selected fill in Konva, server PNG/PDF and SVG export.

- **Crop drafts commit once.** The Crop tool's handles, ratio choices, Done/Cancel/Reset and
  Inspector inset sliders share `crop-geometry.ts`. Canvas draft changes stay out of the document,
  autosave and history until Done; accepted static/video writes create one Undo, while Cancel and
  full-box Done create none. Ratio choices center an immediate draft, handle drags retain the
  opposite-edge anchor, and rotation/flips use the displayed media geometry. Reset restores the
  current session's entry rectangle; the Inspector separately clears an already-committed crop.
- **Static and video looks share filter tokens.** `filter-presets.ts` owns the twelve preset
  bundles used by both Inspectors. Static preset/Reset all actions commit once; standalone
  Grayscale/Sepia switches and continuous Brightness/Contrast/Saturation (percentage UI) and Blur
  (px UI) update each selected image's own tokens without copying the primary's other filters,
  using silent linked writes and one release/action commit. Exact token matching controls the active look. Ordinary filters participate in
  styled/layer-thumbnail cache keys and force SVG rasterization rather than dropping their pixels.
  Selected-image AI operations are target-scoped expandable cards; direct Upscale/Inpaint/Image to
  Image responses must pass the source/history/sequence guards in `ai-image-actions.ts` before one
  labeled history commit.

- **Effects, warp and text metrics are SHARED code, not two implementations.** `designer-doc/`
  carries the painter (`layer-style-render.ts`), the deformation (`warp.ts`), the fitter
  (`fit-text.ts` — which owns `textTransform`, because case changes what a line measures), the
  filter stack (`filter-pixels.ts`), the curved-text arc (`curved-text.ts`) and the SVG path parser
  (`svg-path-parse.ts`); the canvas and `design-render.service` both call them. Adding a lookalike copy on
  one side is how the two renderers drift — that is exactly how seven layer styles ended up drawing
  in PDFs and nowhere else. Video text has its own Konva-authoritative wrapper/painter,
  `video-text-layout.ts`: paragraphs, long-token splitting, fixed-box overflow, one-fontSize line
  height, centred baselines and justified offsets. The frame script receives it through
  `videoTextLayoutSource()`; never reintroduce a second `wrapText` there. Shape clips use the same
  `buildStyleGradient` and `gradientFillProps` as image shapes. A shape with gradient stops must omit
  Konva's solid `fill`, whose default color priority otherwise hides the gradient; solid mode restores
  the stored/default color. Text and compatible caption clips use
  those same gradients plus optional v14 `textStroke`; the shared Inspector exposes solid/multi-stop
  fills and outline color/width. Chromium strokes before filling through `drawVideoText` with Konva's
  miter limit 2, composites the resulting text/caption bitmap once at transition opacity, and Konva uses
  `fillAfterStrokeEnabled`; posters project both fields to static text. Closed shape clips expose their
  existing flat `stroke`/`strokeWidth` fields through the same ColorSwatch/Stepper controls as static
  shapes (0–40px); explicit zero hides the outline without clearing color, while line clips retain their
  separate color/2px fallbacks. Frame export never substitutes fill for a missing non-line stroke color.
  Static 3D is an `extrusion` layer
  style rendered from the layer alpha; text clips use optional v12 `textExtrusion`. Both derive
  offsets from the bounded `text-extrusion.ts` module (depth ≤200), which is injected into the frame
  script and projected onto the poster as an extrusion style. Animation presets live in
  `text-animation-presets.ts`, grouped into entrance/emphasis/exit, and write only the existing
  keyframe/reveal channels — never a parallel animation model. Generated frames carry optional
  `animationPreset` identity; applying, replacing or clicking the selected preset again affects only
  that category and preserves unrelated manual keyframes. Newly applied Pulse/Shake/Swing carry
  optional v16 `animationPreset.loop` metadata and repeat their one-cycle frames for the full clip
  in the shared evaluator, without expanding keyframes. Every loop preset has matching values at the
  cycle boundary; the Inspector's Repeat animation control updates only that emphasis category and
  can switch it between continuous and one-shot with one history entry. Main's tagged and untagged
  legacy Swing values (`-8, 6, -3, 0`) still match and clear as Swing without being rewritten, but its
  open loop is not offered Repeat. Other older untagged/loop-less presets remain one-shot;
  entrance/exit/manual composition is unchanged. Typewriter coexists with emphasis/exit.
  Untagged-only clips retain legacy interpolation. Tagged categories interpolate independently before
  adding x/y/rotation offsets, multiplying width/height/fontSize scale factors, and multiplying shared
  opacity factors onto the clip's own opacity (a preset factor of 1 is the base), so one category never
  resets another's properties. Untagged manual frames always use
  legacy whole-frame interpolation and override composed values for properties they animate. Every edit,
  retime, easing change and clipboard merge targets timestamp PLUS preset identity, never timestamp alone.
  Canvas geometry gestures translate the requested rendered delta into the target category's local values,
  then convert them back to stored values with the inverse of the current-base/preset-base composition.
  Each preset keeps its authoring base in `animationPreset.base`; composition uses that snapshot against
  the current clip base, so later X/Y/size/rotation edits never reverse or amplify a gesture. Base
  resize uses the rendered after/before ratio, not an additive pixel delta that scale factors would multiply.
  Zoom/pulse frames compensate x/y to preserve the center and scale fontSize on text/caption clips. Exit frames are clamped at zero and
  only that exit contribution is re-anchored to the new duration by `updateClipSilent` when a timing
  edit changes a matched exit.
  Multi-select text effects compute each element's own path and commit one history entry.
- **Preset previews are transient, never edits.** Text styles/effects and photo frames store scoped
  `previewPatches` outside `doc`; only the interactive canvas passes them to `CanvasElements`, which
  merges them into Konva render props. Save, duplicate, history, async writes, collaboration, export,
  thumbnails and server payloads always read the base document. Mouse leave/unmount clears only the
  projection, real edits/history cancel it, clicks commit once, and ending a preview re-arms a dirty
  autosave without suspending base-document saves or retries. Command and shortcut dispatch
  synchronously flushes an active projection to the stage before any live-stage read. Resets clear
  only their own effect/mask. Styles scale from the canvas type basis, preserve colors and rich-run
  typography, await the target font before measuring, and shrink feature-grown boxes only back to
  the height remembered before the first growth, never below their authored height. Effects never rasterize
  text or add hit-blocking layers; a Paint layer listens when it has either `src` or a live buffer.
  Snap uses the nearest guide at 6 screen px (`6 / zoom`), but uses multi-selection bounds only when
  the dragged node belongs to that selection; equal-spacing classification uses 2 document px.
  Add-format/resize shares text-stack/panel frames: a safe-zone shift moves every member together,
  with per-element fallback on an oversize axis. Contain media keeps its target fit and centers only
  axes that were centered or spanned at least 95% of the source, preserving edge origins on other axes.
  Small logos retain uniform frame scaling.
- **QR codes are ordinary raster media plus editable settings.** `qr-code.ts` uses the frontend's
  `qrcode` dependency to make a 1024px PNG data URL, stored in the existing `src` on an image element
  or still-image clip. Optional-additive doc v13 `qr` preserves value, six-digit colors, L/M/Q/H error
  correction and a 0–8 quiet zone for the shared Inspector editor. The editor generates a debounced
  live preview for independent foreground/background edits, with one Apply history commit. `qrCodePatch` clears `fileId` and
  derived media when regenerating pixels, and every media-replacement path clears `qr`; never retain
  settings from a different image. Smart-filter rebakes produce derived pixels of the same QR code,
  so both static and clip rebake paths preserve `qr` while replacing the underlying media clears it.
  Do not add a QR element type or renderer — Konva, node-canvas, the
  frame renderer, SVG, previews, Files and `.pdesign` all use the existing raster source and document fields.
- **node-canvas is not a browser canvas.** `ctx.filter = 'blur(…)'` is accepted and ignored, and
  `ctx.scale()` does not condense glyphs — text is rasterised at the font size with only the origin
  moving. `blurCanvas` therefore uses the browser's native filter when available and retains its
  pixel-space three-pass fallback for node-canvas; text still needs a squeezed rendered bitmap.
  The native path resets compositing to `source-over` and alpha to 1 inside its save/restore block.
  Styled layers also reuse one inner bitmap for under/over effects instead of recapturing per style.
  Server rendering yields between layers, and an oversized requested pixel ratio is reduced to fit
  the 16384px canvas bound instead of cropping the page. A visual effect that "works locally" and
  not in an export is almost always this platform split.
- **The CANVAS is authoritative when two renderers disagree.** It is the authoring surface, and
  stored geometry means what it drew — so a fix goes into the other renderer, not into the canvas.
  Two consequences worth stating outright, because both were wrong on the server for a long time:
  **rotation pivots on the element ORIGIN** (Konva rotates about the node origin and no offset is
  ever set, so `x/y/rotation` mean "top-left pivot"), and **each text line is drawn CENTRED in its
  line box** — Konva draws with `textBaseline = 'middle'` half a line-height down (`Text.js`
  `translateY = lineHeightPx / 2`), and `TextPath` defaults to `'middle'` too. Drawing from the top
  of the line box instead puts an export a fraction of a line-height above the canvas.
  node-canvas and Chrome still define `'middle'` slightly differently (em box vs font metrics),
  which leaves a sub-0.2em residual on some faces; there is no metric both expose that would let one
  shared definition close it.
- **Konva measures a Text node once and caches the arrangement.** A redraw does not re-measure, so
  text first laid out before its webfont arrives keeps the fallback's line breaks — and with a fixed
  box height the overflow line is dropped, truncating the string. `fonts.ts` awaits each injected
  stylesheet before calling `document.fonts.load`, and `canvas.tsx` then forces a re-measure. Calling
  `document.fonts.load` immediately after appending the link races the stylesheet and preserves the
  fallback layout. Anything that changes the font stylesheet depends on this ordering.
- **The font catalog is written down three times** — `designer/fonts.ts`, the `@import` in
  `app/global.scss`, and `CURATED_FONTS` in `font-loader.service.ts`. A family missing from the
  second renders as Arial; missing from the third exports as sans-serif. `font-catalog.drift.spec.ts`
  fails the build if they disagree.
- **Brand Studio owns every brand.** `/brands` is the editor-facing management surface for voice,
  colors, fonts, logos, reference imagery, preferred formats, associated templates, intro/outro,
  enforcement, and brand-scoped Knowledge; `/settings/ai/brands` only redirects legacy links.
  Its responsive card grid exposes visual completeness and quick counts, and creates/edits logos
  through `useMediaPicker`; card logo writes preserve semantic roles through `withBrandLogoRoles`.
  Displayed logo files use deduplicated `/files/by-ids` batches of at most 100, with initials on
  missing/denied file reads. `/brands/knowledge` lists/deletes content not assigned to a Brand Kit, including legacy and
  org-wide auto-indexed rows, without exposing brand rows. `useBrands` is the single org-aware SWR
  cache. Editors manage kits; members/viewers are read-only. Only super-admins see deployment
  Knowledge settings; org enablement uses `ai-config:update`.
- **Designer Brand/General selection is one shared context.** `BrandKitProvider` resolves the
  document's `brandProfileId`: string = Brand Mode, `null` = General Mode, absent = legacy default.
  Never independently select the default brand in a panel or silently replace an unavailable explicit
  id. `useBrandColors`, `useBrandFonts`, inspectors, compliance, templates, and preferred formats all
  consume that context. Saving a logo to the kit and placing it on canvas are separate actions.
  Global-modal surfaces that consume it must wrap their children in `BrandKitModalProvider`: the
  modal manager renders outside the Designer's React subtree, so context from the caller is not retained.
  Selected-brand template priority is applied in the repository before pagination, not by sorting
  the loaded page. Brand Studio fetches only referenced file IDs and loads org-scoped template pages
  on demand (`scope=org`), never the whole library on open. Template name/category search uses the
  same bounded server-side pages; loaded pages are reconciled by template id before assignment
  sections are derived. Brand `assets` with `kind: 'sticker'` are reusable cutouts saved after
  background removal: the review dialog applies editable styles/masks as one Undo, Save as sticker
  renders a new transparent File without modifying the original, and the Designer Brand panel loads
  sticker Files by ID for one-click reuse. Brand Studio edits captions/removals in a separate Stickers
  section; unkind assets remain reference images.
- **Custom font batches are sequential and brand-scoped.** Both the Brand panel and shared family picker accept
  multiple TTF/OTF/WOFF2 files through `useUploadCustomFont(brandId).uploadMany`: validate and post each
  file through the existing single-file endpoint, continue after individual failures, expose
  per-file results, hold one uploading state, and run one final brand-specific custom-fonts SWR refresh. The
  `upload(file)` wrapper remains for single-file callers. Posts stay sequential so each file waits for
  the previous one; the backend serializes concurrent `customFonts` writes per organization, so an
  upload from another tab or client no longer drops an entry. Batch
  toasts summarize full/partial success and retain the WOFF2 server-render warning. General Mode
  requests `brandId=null` and resolves one face per family/weight/style in deterministic default-first
  order; Brand Mode resolves only the selected kit. The browser and export use that same rule.
- **Brand actions work in both document modes.** `panels/brand-actions.ts` applies palette/font
  choices to static elements or selected video text/caption/shape clips. `addBrandLogo` preserves
  aspect ratio in static designs and uses `addImageClipToTimeline` for video; never call the
  static-only `addElement` path for video media.
- **Designer AI assistance is bounded and schema-driven.** `DesignerAssistantService` uses the
  governed `AIModelProvider` and Brand style only. `/media/designer-assistant/copy` prompts for and
  validates one root `variants` array containing exactly three alternatives; `/suggestions` prompts
  for and validates one root `suggestions` array containing 2–6 font/color/layout/spacing entries.
  A schema-invalid parsed response gets one correction retry; thrown provider errors do not. Strict
  service-side Zod validation remains the security boundary. Static layout/spacing suggestions may
  carry only semantic `align` or `distribute` actions from `align-distribute.ts`, never coordinates,
  element ids, URLs, or arbitrary doc ops. `designer-assistant-actions.ts` captures the originating
  output/page/selection, rejects stale or video-mode layout actions, and applies all element patches
  with one history entry. The request context is bounded to 50 geometry-only selected elements;
  copy and whitelisted font/color styles continue to work for static and video text/caption clips.
- **Safe zones are scaled, editor-only obstruction guides.** `designer-doc/safe-zones.ts` resolves the reference-space `ChannelPreset.safeZones` onto the active output with independent x/y scaling; the canvas, export preflight, reflow insets, and AI vision-critic context must all use that resolver. Preset zones are approximate platform UI that may cover artwork, so every obstruction is shaded and the generic custom/unknown-format fallback is an unshaded 5%-inset title-safe outline. `safeZoneLayout: 'guide-only'` draws feed regions only on the canvas, while layout, preflight, and the vision critic treat the format as zone-less; `'preserve-generic-margins'` retains 5% on unobstructed sides of newly zoned real overlays and checks preflight against both generic margins and obstructions, while existing edge-to-edge presets retain their prior default. Labels and the `Shaded = may be covered · Platform UI is approximate` legend are zoom-compensated and non-listening. Overlays never enter the document or PNG, PDF, SVG, poster, or video renderers.
- **Export preflight is scoped, conservative, and non-blocking.** `design-preflight.ts` audits only
  the selected outputs/pages and returns stable element/clip targets for low solid-background
  contrast, unsafe-zone text, structurally missing media, measured text overflow (including measured
  canvas overflow), measured text-on-text overlap, and primary origins missing from linked outputs.
  Static text uses `fit-text.ts`; video text uses `layoutVideoText`. Identical
  overlapping text is exempt so deliberate layered headlines stay quiet. The format strip derives a
  non-blocking **Needs a check** marker from text overlap/overflow and safe-zone findings across every
  output/page, plus missing linked elements on page 1, debounced and analyzed off the render path rather
  than on every drag frame. Safe-zone markers expose the finding on the card, including the specific
  Profile Photo message on LinkedIn Banner. The affected card's Format actions menu summarizes its findings and offers **Add
  missing elements** when appropriate. That action seeds only absent visible primary origins into
  the selected linked target, preserves every existing target element and its geometry, remaps
  parent/product references, keeps primary-relative z-order, and commits one Undo; frozen and
  independent outputs are ineligible. Safe-zone checks use the measured line
  extents, including alignment and static vertical alignment, rather than the full text box. Hidden
  layers are skipped; rotated bounds and solid-shape backdrops are assessed directly, while
  image/gradient/obscured backgrounds and unavailable measurements remain unassessed rather than
  passing or failing guesses. `export-preflight.tsx` displays warnings and targeted unassessed
  reasons with counts; finding and reason clicks navigate to the target and close export.
  Brand enforcement and its admin override retain their existing blocking semantics, while these
  new warnings never block export.
- **Static export failures are staged and resumable.** `export-format.ts` classifies preview, final
  render, and upload failures as HTTP, network, timeout, or abort, and logs only numeric output/page
  coordinates plus format, scale, and status/kind — never document contents, asset URLs, prompts, or
  credentials. Only the idempotent `/media/designs/render` POST gets a 120 s budget and at most one
  retry after 750 ms, for network/timeout or HTTP 502/503/504. Uploads have no render timeout or
  abort signal and never retry automatically. Network/unknown outcomes and HTTP 502/503/504 are
  uncertain: the UI warns the user to check Files and labels the explicit manual action Upload again.
  Every failure retains a manual recovery action, independent of the automatic-retry policy, and a
  manual upload retry reuses its cached blob rather than rerendering. Non-retryable 4xx responses
  preserve sanitized server reasons without retry advice. Quality/scale fallbacks run only after an
  actual blob exceeds 50 MiB.
  `runStaticExportBatch` keeps completed output/page keys, continues after individual failures, and
  reports progress as each task settles. Task identity includes the configuration generation, output,
  page, format, scale, quality, and selected pages/outputs; changing any of them clears completed,
  failed, and pending-upload UI state so stale bytes cannot cross formats. External document edits
  do not reset an open dialog or revoke completed downloads on the done step. Preview/final render
  cancellation is AbortController-backed, but uploads are never aborted by dialog close. Once the
  current upload settles, the remaining queue stops. If files had already been uploaded, a cancelled
  batch reports them with a global toast (linking to Files) plus a persistent in-app notification
  from `POST /notifications/designer-export-complete`, addressed only to the initiator; it does not
  update the closed dialog's partial
  state or create drafts. Partial exports in an open dialog stay visible with per-output retry and an
  explicit Use completed exports action; draft creation still requires that explicit action when any
  output failed. Every user-facing reliability
  string, including oversize fallback, retry UI, and plural forms, must have an entry in all 16
  locale catalogs.
- **Designer exports retain source provenance.** Static uploads and ordinary video renders stamp
  `File.metadata.sourceDesignName` with the trimmed export-time design name, capped at 200 characters
  (and `source: 'designer'`).
  The composer assistant reads that field through `/files/by-ids`; it must not call the design-open
  route or reorder recent designs. Legacy exports without the field stay unknown.
- **Video poster state distinguishes effective and generated images.** The export dialog sends
  only an uploaded File path as `posterUrl` and may send the paused playhead as `posterTimeMs`.
  Polling reads `thumbnailUrl` (effective), `generatedPosterUrl` (rendered alternative), `fileId`,
  and `thumbnailTimestamp`; it must never replace a custom selection with the generated JPEG.
  Pre-/post-render uploads share one handler, and post-render rendered/custom changes persist
  through `/files/information` before the UI treats them as saved. Draft media carries the same
  effective thumbnail and timestamp.

Acceptance test for any change here: render the same document through **both** paths and diff them —
a document with a blended group, a clipped adjustment and a layer style is the case that catches
divergence.

## Designer: `.pdesign` import/export

Designs and templates round-trip as a `.pdesign` file — a zip (`fflate`) with `manifest.json`
(type tag `postmill-design`, `formatVersion`, `docVersion`, mode, name) and `doc.json` (the
DesignerDoc verbatim). Build/parse live in `designer-doc/postmill-file.ts`; every parse failure is
a coded `PostmillFileError` so the API can 400 with a distinct message (corrupt, wrong type, newer
file format, newer doc version).

**Format v2 (current) is self-contained and export is ASYNC.** `manifest.json` also carries
`assets` (originalFileId → `{ path, mime, originalName, size }`, bytes in `assets/`) and `fonts`
(`[{ family, weight, italic, path }]`, bytes in `assets/fonts/`). `POST /media/designs/:id/export`
/ `POST /media/design-templates/:id/export` enqueue an uncosted (`creditType: 'none'`)
`provider: 'design-export'` media job (`media/design-export` Inngest event; Redis payload key;
deterministic same-minute event id — the video-render pattern); the Designer polls
`GET /media/designs/export/:jobId` and downloads the completed artifact through a reusable connected
anchor; its blob object URL is revoked only after a 60-second start window, never synchronously after
`click()`. A successful standalone import loads the returned doc and replaces
the current URL's `designId` through the native History API without a full-page navigation; the
search-param effect skips that load when the store already has the same ID. Embedded Designers keep
the import in memory and leave the host route alone. Image archives additionally contain a
full-size 1× JPG for every output/page at `previews/output-N-page-M.jpg`; these convenience entries
are ignored by import. A static JPG rendering failure fails the job rather than silently omitting
previews. Bulk Create supplies JPGs encoded from its existing row PNG renders, avoiding a second
render of every row. The export activity
(`media/design-export/design-export.service.ts`) pre-flights summed asset bytes against a 1 GB
ceiling, reads each file through its folder-resolved adapter, streams the zip (never `zipSync`)
and lands the artifact via `writeBuffer` + `saveGeneratedMedia`. The media-jobs sweep routes
export jobs to their own event (never the provider-poll path) and fails stuck ones past a 15 min
budget plus a 60 s grace, only after an atomic `processing → failed` claim — the runner marks
`completed` through the same kind of conditional claim, so a job the sweep already declared dead is
never late-completed (its late artifact File row + blob is removed instead). A payload missing at
dispatch (TTL expired) is failed through a `pending → failed` claim carrying the error, and the Bulk
Create runner starts only after winning a `pending → processing` claim — so a late dispatch cannot
overwrite a job another runner already claimed or completed. The exporter likewise claims its own
`pending → processing` transition before work and records `processing → completed` with the
`artifactUrl` in one conditional write, so a late runner cannot overwrite a sweep outcome and only
one outcome is recorded. Import
(`POST /media/designs/import`, disk-spooled, 1 GB cap via
`upload/design-import.validation.ts` — NOT `CustomFileValidationPipe`, which rejects zips and
renames files) streams the unzip, re-uploads each bundled asset into the importing org, rewrites
`fileId`/`originalFileId`/`maskFileId` + their paired `/uploads/…` srcs
(`designer-doc/doc-file-refs.ts` `rewriteDocFileRefs`), recreates bundled fonts through the
deduped `addCustomFont`, then runs the stage-1 pipeline: validate → `stripIds` →
`assignIdsAndNormalize` → create a NEW design. **v1 files (no `assets` key) still import exactly
as stage 1** — references verbatim; same-org round-trips resolve, cross-org media shows broken.

## Designer: template-store submissions

Selling reuses `DesignExportService.buildBundleForDoc` and `VideoRenderService`, but is a separate durable
submission intent—not a browser download/re-upload. **Export → Sell Design is the final dropdown item**,
separated from ordinary exports and optimistically gated on `media:create`. It opens a bespoke four-step
modal (`designer/sell-design/`): a persistent real stage thumbnail, listing details, live taxonomy/tags,
data-driven licence/pricing, then rights/agreement review. Unsaved designs save before intake; unpaired
organizations use the settings pairing handshake, while members with `media:create` may submit through an
existing pairing. Closing active work leaves it running and latest-by-design resumes it. Pending review,
live, rejected, failed, suspended, delisted, deleted, needs-reconciliation and unknown future statuses all
have explicit UI; no store callback or second seller dashboard is invented.

The `.pdesign` archive is a path on the submission row
in org local storage (no File row). The manifest contains `exportedAt`, so a retry must never rebuild it:
store the archive, ordered renders, exact metadata JSON, idempotency key and SHA-256 values before the
first upload, then reread and hash-check those same objects after an uncertain response. The row also
stores the `storeOrigin` and `storeAccountId` current at creation; every upload, resume and status
enrichment is compared with the live pairing, and a mismatch parks retained work as
`destination_mismatch` instead of sending it to the new store/account. Same-account reconnection is the
one safe replay path and reuses the stable idempotency key.

Submission video renders complete through the existing `completeJobWithBuffer` path with
`metadata.internal: 'design-submission'`, `notify: false`, and no thumbnail/poster. They keep the media
lifecycle's provider-bound storage/standard-folder routing, count toward pending storage usage, and are
excluded from library lists/search/folder and child counts/trash/pickers, thumbnail backfill, user data exports and org
portability exports. Ordinary Designer video exports remain visible Files. Replay resolves the current File by id and
hashes its bytes; if folder deletion or migration makes that location unavailable, it tries the provider/path recorded
at completion. Only two genuine not-found results count as absent; outages remain retryable.

After the store id is committed locally, and on definitive refusal, cancellation or expiry, cleanup removes bytes
through the owning adapter and calls `FileRepository.hardDelete`—never soft delete/trash. Cancelling an active render
leaves a cleanup-pending marker keyed by job id so a later completion or failure is resolved too. Selling requires
working Inngest (`USE_INNGEST=true` and an engine that can reach `/api/inngest`): the existing `media-jobs-poll` only
redispatches `template-store/submit`; there is no Nest inline cron fallback. A failed render is terminal and requires
a new intent. Uploads stop after eight attempts with stable expiry and exponential backoff spanning about two hours;
`awaiting_credits` retains artifacts for up to 35 days. The buffered uploader holds the archive and renders in memory
under a 600 MiB per-submission artifact cap at concurrency two, plus transient Undici Blob copies, so the cap is not a
process-memory bound.

## Designer: Bulk Create

`bulk-create-dialog.tsx` is opened from File ▸ Bulk Create for static designs. The shared CSV parser
supports RFC-4180 quoting, escaped quotes, multiline cells, TSV detection, CRLF and BOM input;
duplicate/blank headers, malformed quoting, files over 5 MB and batches over 200 rows are rejected
before enqueue. `designer-doc/bulk-variables.ts` is the one substitution/discovery engine for the
preview, saved variation and renderer: it covers all outputs/pages, rich text, mustache variables,
text/image/color slots and symbol overrides. With no preexisting variables, the dialog's guided
assignment table maps CSV columns directly to text/image/color targets on every output/page and in
reusable symbol definitions (an instance's explicit content overrides still win); applying adds their
slots as ONE undoable edit, then reuses the same preview/batch pipeline. Gradient stops are independently
assignable colour targets stored as mustaches, including on legacy gradients with a hidden colour slot;
that slot is preserved, and the shared engine substitutes the stops alongside solid fills.
Preview and Create read the current store document and mapping at action time, so an immediate first run cannot
use the pre-Apply render closure; synchronous guards plus loading state prevent duplicate submissions and release
on every error. Text and colour may be assigned in separate passes without replacing either binding. One column may feed
multiple targets, incompatible existing variable kinds are rejected, and existing mustache/slot
bindings remain intact. Before substitution, a colour mustache renders transparent through the shared
`canvasColor` boundary rather than inheriting the canvas's previous fill; a real row replaces it with
the supplied colour. Spreadsheet `=IMAGE("https://…")` cells and recognized Google Drive share links
normalize to direct image sources during substitution; other values stay unchanged. Enqueue validates
every transformed row one at a time, retaining only source metadata, then sequentially preflights
unique row-owned remote raster images through `safeFetch` and PNG/JPEG/WebP magic-byte detection
before creating a job/folder/event. Unchanged template assets, including remote SVG icons, are not
fetched. Remote and inline images are capped at 20 MiB; declared lengths are rejected and unknown or
false lengths are streamed with cancellation on overflow. Errors include the row, spreadsheet path
(for example `rows[2].product_image`) and DesignerDoc path. No files are persisted during preflight,
so an HTML Drive response or blocked URL cannot leave outputs behind. The batch runs
through `DesignBulkCreateService` and creates editable Designs, per-page PNG Files, and one
self-contained `.pdesign` per row. Changed image sources drop stale file identity, derived pixels,
crop/natural-size metadata, default to aspect-preserving `cover` unless the template explicitly
chose another fit, and adopt the persisted image's real dimensions. A per-batch `.pdesign` asset/font cache deduplicates shared reads.
Existing `/uploads/...` substitutions also resolve once per batch; legacy/preventSave objects without
File rows are copied into new org-owned Files, never rejected or deleted on rollback. The batch folder
and ZIP retain every editable archive plus `source/template.pdesign` and the quoted normalized
`source/data.csv`; the completion dialog links every editable Design, Recent Designs, and the PNG +
editable ZIP. PNG output is capped at 128 MB and accounted batch output at 1 GB. Stored entries stream
one at a time through a temporary ZIP file and into the storage adapter's streaming upload; entry
arrays, compressed chunks, and a concatenated ZIP buffer are never retained in memory. Any row or artifact failure
after enqueue rolls back every design, imported/generated file, editable archive, and source artifact
rather than calling a partial batch complete. Never substitute a client-only flattened image for the
editable result.

Bulk Create is available from Start a design, File, Export, and image-template cards. All entries use the
same dialog and media-create policy/RBAC checks; choosing a template loads an unsaved template-based draft
without creating a duplicate source Design. Image assignment targets show their source thumbnail and a
meaningful layer/location label, never a raw element id. Each enqueue creates an org-scoped `DesignBatch`
whose id is carried by the job payload and every generated Design; failed batches remove that metadata
during rollback. The job row also records the batch folder and whether enqueue created it, so a pending
job whose 24 h payload expired fails through a `pending → failed` claim and removes the empty batch and
its auto-created folder; a caller-selected folder is preserved. Batch list/detail routes are org-scoped
media reads. My Designs shows batch cards plus
unbatched root designs, while `/media/designer?batchId=<id>` opens the sibling variations directly. A
variation loads its batch identity with the document and exposes Back to batch after save/reload.

## Forms

- `react-hook-form` + `FormProvider` is the standard; shared form primitives self-register against the
  form context (see `ui-standards.md`).
- Validation: **class-validator DTOs via `classValidatorResolver` (`@hookform/resolvers/class-validator`)** —
  zod/`zodResolver` is **not** used in the frontend.
- HTML rendering: never use raw `dangerouslySetInnerHTML` with user/LLM content. Sanitize through
  `SafeContent` (`apps/frontend/src/components/shared/safe-content.tsx`) — DOMPurify
  (`isomorphic-dompurify`) with an allowlist of tags/attrs/URI schemes.

## Lint enforcement

Flat `eslint.config.mjs` at the **repo root only** — there is no per-package lint script.

- `react/display-name`: `error` (all forwardRef/memo components need a display name).
- `jsx-a11y` recommended ruleset applied to `apps/frontend/src/**/*.{js,jsx,ts,tsx}`; several rules are
  **warn-not-block** (`no-static-element-interactions`, `click-events-have-key-events`, `media-has-caption`,
  `no-autofocus`, `label-has-associated-control`, `no-noninteractive-element-interactions`,
  `no-noninteractive-tabindex`) — tracked debt, don't add new violations.
- `i18next/no-literal-string` is **opt-in**: `I18N_LINT=1 pnpm exec eslint apps/frontend/src`.
- No lint rule enforces the design system — that is doc + code review only (`ui-standards.md`).

## Checklist

Adding a new page / feature UI:

- [ ] Route placed under `apps/frontend/src/app/(app)/(site)/<feature>/page.tsx` (or the correct group per
      the table above).
- [ ] Segment ships `error.tsx` + `not-found.tsx` rendering `RouteError` / `RouteNotFound` from
      `components/errors/` (new canvas tool: wrap in `StudioErrorBoundary` at its layout).
- [ ] Data via `useFetch()` + `useSWR<Type>` — one hook per resource, colocated, no barrels, no
      eslint-disabled hooks; `.json()` on the raw `Response`.
- [ ] Dashboard widget: dedicated hook in `components/dashboard/hooks/` (+ `.spec`), wrapped in
      `SectionCard` with stable `id`, `permission` prop if RBAC-gated; visibility via `useDashboardPrefs`.
- [ ] Channel-specific UI gated on `PROVIDER_CAPABILITIES` (`@postmill-ai/provider-kernel/domains/social-capabilities`),
      not hardcoded provider lists.
- [ ] RBAC-gated UI via `usePermissions()`; paid-feature gates via `CheckPayment` /
      `PreConditionComponent` where proactive gating is needed.
- [ ] States covered: loading, empty, error (`ErrorState`), permission-hidden.
- [ ] All user-visible strings via `useT()` (`t('key', 'Fallback')`).
- [ ] Any HTML injection goes through `SafeContent` (DOMPurify) — never raw `dangerouslySetInnerHTML`.
- [ ] Primitives (Button/Input/modals/icons/tokens) from `agents/ui-standards.md` — no new one-off
      buttons/inputs/modals.
- [ ] Specs: SWR isolated with `<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>`
      (see `agents/testing.md`).
