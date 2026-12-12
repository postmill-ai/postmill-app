# Frontend Conventions

Postmill's frontend runs on **Next.js (App Router) + React** with **Tailwind 4** for styling and **SWR** for data fetching. It listens on port `4200`.

---

## App Router structure

Source: `apps/frontend/src/app/`

| Route group | Path | Purpose |
|---|---|---|
| `(app)/(site)/` | `/dashboard`, `/posts`, `/agents`, `/replies`, `/comments`, `/analytics`, `/files`, `/media`, `/brands`, `/campaigns`, `/notifications`, `/billing`, `/settings` | Main application pages |
| `(app)/(site)/analytics/v2/` | `/analytics/v2` | Legacy redirect to `/analytics` (bookmark back-compat) |
| `(app)/(site)/agents/[id]/` | `/agents/[id]` | Individual agent detail |
| `(app)/auth/` | `/auth/login`, `/auth/forgot`, `/auth/activate` | Authentication flows |
| `(app)/integrations/social/` | `/integrations/social/[provider]` | OAuth redirect handler for social providers |
| `(app)/(preview)/p/[id]/` | `/p/[id]` | Public post preview page |
| `(extension)/` | Extension pages | Browser extension UI |
| `(provider)/` | Provider pages | Provider bridge UI |
| `(app)/oauth/` | `/oauth/authorize` | OAuth authorization grant page |
| `(app)/setup/` | `/setup` | First-run setup wizard |
| `share/` | `/share/analytics/[token]`, `/share/campaign/[token]`, `/share/design/[token]`, `/share/calendar/[token]` | Public token-gated share pages (the calendar page is the client calendar link) |

### Shared layout

`apps/frontend/src/app/(app)/layout.tsx` wraps the authenticated app shell — sidebar navigation, top bar, context providers.

---

## Data fetching — SWR via `useFetch`

All API calls use **SWR** through the `useFetch` hook from `libraries/helpers/src/utils/custom.fetch.tsx`.

### Rules

1. **One SWR call per hook.** Each resource gets its own hook function:

   ```tsx
   // CORRECT — one hook per resource
   const usePosts = () => useSWR<PostListResponse>('posts', getPosts);

   // WRONG — nesting hooks inside returned objects (breaks rules-of-hooks)
   const useData = () => ({
     posts: () => useSWR<PostListResponse>('posts', getPosts),
     media: () => useSWR<MediaListResponse>('media', getMedia),
   });
   ```

2. **Never** add `// eslint-disable-next-line` to suppress `react-hooks/rules-of-hooks`.

3. Each hook lives in its component file or a dedicated hooks file in the same directory. There is no centralized hooks barrel file.

### `useFetch` architecture

The `FetchWrapperComponent` at the app root (in `layout.tsx`) provides a fetch instance through React context. The `useFetch` hook reads this context. The underlying `customFetch` function handles auth headers, automatic token refresh, and error normalization.

```tsx
function useCommunities() {
  const fetch = useFetch();
  return useSWR<CommunitiesResponse>('/communities', fetch);
}
```

`useFetch` is exported from `libraries/helpers/src/utils/custom.fetch.tsx`.

---

## Styling — Tailwind 4

Class-based dark mode (the `dark` custom variant in `apps/frontend/src/app/tailwind.css`, which bridges the JS config via `@config`). Utility classes only — no inline styles, no CSS modules for new components.

### Design tokens

CSS variables are defined in `apps/frontend/src/app/colors.scss` with their Tailwind mappings in `apps/frontend/tailwind.config.cjs`.

**Deprecated — do not use:**
- `--color-custom*` variables — all are replaced by `--new-*` tokens.

**Current tokens use the `--new-*` prefix.** Reference the existing component library to match the established design. Studio pages use the dedicated `studioBg`/`studioBorder` tokens.

### Global styles

`apps/frontend/src/app/global.scss` defines base element styles, scrollbar styling, and utility overrides.

---

## Component / design-system policy

### Default to shared bespoke primitives

These are the canonical building blocks — use them rather than re-rolling or pulling a new npm widget:

- **Button** → the shared `Button` primitive in `libraries/react-shared-libraries/src/form`.
- **Input / form fields** → the shared `Input` primitive in `libraries/react-shared-libraries/src/form`.
- **Modals** → the bespoke `useModals()` / `ModalManager` in `apps/frontend/src/components/layout/new-modal`.

### Mantine for sanctioned primitives

Mantine is the sanctioned base for the few primitives where bespoke would be wasteful, and stays:

- `@mantine/core` (e.g. `Autocomplete`).
- `@mantine/dates` (the date picker).
- `@mantine/hooks` (utility hooks like `useClickOutside`).

Reach for an existing Mantine primitive before hand-rolling one of these; do not rip Mantine out.

Mantine core CSS is imported from the layered build (`@mantine/core/styles.layer.css`) after `tailwind.css`, which declares the cascade-layer order (`mantine` above Tailwind's preflight, below `utilities`) so Tailwind utility classes still win on Mantine-reset buttons and inputs.

### Write bespoke only when nothing shared fits

Match the design tokens (`colors.scss` / `tailwind.config.cjs`); don't introduce a new npm UI kit (shadcn, MUI, Chakra, etc.).

### Deprecate ad-hoc duplicates

Don't add a new one-off button/input/modal that overlaps the canonical ones — consolidate onto them.

### UI components

Reusable low-level UI components live in `apps/frontend/src/components/ui/`. Examples:

- `logo-text.component.tsx`
- `check.icon.component.tsx`
- `translated-label.tsx`

### Feature components

Feature-specific components live in `apps/frontend/src/components/`:

| Directory | Purpose |
|---|---|
| `analytics/` | Multi-channel analytics dashboard components |
| `ai/` | AI-related components (CopilotKit runtime, generators) |
| `launches/` | Calendar, post detail modal, post editor |
| `layout/` | App shell — sidebar, top menu, user context, modals |
| `settings/` | Settings tab panels |
| `new-layout/` | Refactored layout components |
| `media-tools/` | Studio Kit, Designer, HeyGen, Deepgram, stock browsers |
| `campaigns/` | Campaign hub and Discussion |

---

## Capability-aware UI

The frontend reads provider capabilities from the `PROVIDER_CAPABILITIES` matrix in `@postmill-ai/provider-kernel/domains/social-capabilities` (`libraries/providers/kernel/src/domains/social-capabilities.ts`, re-exported by `libraries/nestjs-libraries/src/integrations/social/provider-capabilities.ts`). The matrix gates UI controls consistently. The same matrix is summarized for end users in the [Supported Channels](../user-guide/supported-channels.md) user guide.

| Capability | Gating effect |
|---|---|
| `analytics` | Shows/hides analytics tabs and cards |
| `comments` | Shows/hides comment sections and sync controls |
| `firstComment` | Enables first-comment configuration in composer |
| `poll` | Enables poll creation UI |
| `video` | Enables video upload controls |
| `carousel` | Enables multi-media carousel mode |
| `altText` | Shows alt-text fields on media |
| `maxMedia` | Caps the number of selectable media items |
| `linkPreview` | Shows link preview toggle |
| `refreshToken` | Shows refresh-token health indicators |
| `watchlist` | Enables competitor tracking UI |
| `richText` | Optional (absent = supported); `false` hides rich-text links/bullets/headings in the composer editor |

**Do not add ad-hoc capability gating** — read the `PROVIDER_CAPABILITIES` map.

---

## Navigation

`apps/frontend/src/components/layout/top.menu.tsx` defines two menu groups:

**Group 1 — Core features:** Home (`/dashboard`), Posts, Agent, Inbox (`/replies`), Analytics, Files, Media, Brand Studio (`/brands`), Campaigns

**Group 2 — Account:** Billing, Settings

Group 1 is sorted alphabetically by translated label, with Home pinned first. Menu items are permission-gated (`hide` from `usePermissions()`) and billing-gated (`requireBilling` items are hidden when billing is not enabled). The `isGeneral` flag only relabels the scheduling entry ("Posts" instead of "Launches").

---

## Error boundaries

- App Router segment boundaries: each main route group ships `error.tsx` + `not-found.tsx` (`(app)`, `(app)/(site)`, `(app)/(site)/media`, `(provider)`; `(app)/setup` has its own `error.tsx`), rendering the shared `RouteError` / `RouteNotFound` (`components/errors/`). `error.tsx` is a `'use client'` component receiving `{ error, reset }`.
- The `/media/*` canvas studios (Designer, HeyGen, Replicate, Deepgram, and every Studio Kit `StudioShell`) are wrapped at the media layout level in `StudioErrorBoundary` (`components/media-tools/studio-error-boundary.tsx`) so a studio crash shows a themed fallback with a reset instead of a blank screen.

Reuse the `StudioErrorBoundary` pattern for new canvas tools rather than adding ad-hoc try/catch.

---

## React conventions

- All components are functional components with hooks.
- Use `useT()` for translatable strings (provided by the React shared libraries). i18next HTML-escapes interpolated values by default; when interpolating user text, pass `interpolation: { escapeValue: false }` (React escapes on render).
- Every statically-used key must exist in `libraries/react-shared-libraries/src/translation/locales/en/translation.json`, with translations in all 15 other locales. `libraries/nestjs-libraries/src/ai/defaults/i18n-guard.spec.ts` runs the extractor `tools/codegen/collect-i18n-keys.mjs` over `apps/frontend/src`, `libraries/react-shared-libraries/src` and `apps/extension/src` and fails when a used key (or its plural variants) is missing from `en`, when a catalog has duplicate keys, or when a locale drops an `en` placeholder. Run `node tools/codegen/collect-i18n-keys.mjs` to audit locally; there is no committed key manifest.
- The UI language is persisted per user on `UserProfile.preferredLanguage`. `usePreferredLanguageSync` (`components/layout/use-preferred-language-sync.ts`) applies the saved language on login, or saves the current one when none is stored; language switches go through `savePreferredLanguage` (`POST /user/preferred-language`) in `preferred-language.client.ts`. Do not keep the language only in a cookie or local state.
- Use `useUser()` for the current user/org/role (in `apps/frontend/src/components/layout/user.context`).
- Use `useVariables()` for feature flags and deployment variables (provided by the React shared libraries).
- Modals use `useModals()` (in `apps/frontend/src/components/layout/new-modal`).
- **No `dangerouslySetInnerHTML` without DOMPurify sanitization.**
- Access `localStorage` / `sessionStorage` through `apps/frontend/src/lib/safe-storage.ts` (`storageGet` / `storageSet` / `storageRemove` / `getStorage`, keyed by `'local' | 'session'`) — storage can throw when site data is blocked or in private mode.

> Verified against v1.7.0
