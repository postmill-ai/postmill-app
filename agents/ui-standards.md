# UI standards: tokens, primitives, and component rules

The rulebook for writing any frontend UI in `apps/frontend` (Next.js App Router, Tailwind 4, class-based dark mode). Read before creating or modifying any component. Data-fetching rules live in `agents/frontend.md`; this file covers visual/style/component conventions only.

## Design tokens

Source of truth is `apps/frontend/src/app/colors.scss` — CSS custom properties declared twice, under `:root .dark` and `:root .light` — mapped to Tailwind color names in `apps/frontend/tailwind.config.cjs` (loaded via the v4 `@config` bridge in `apps/frontend/src/app/tailwind.css`; dark mode is `@custom-variant dark (&:where(.dark, .dark *))` there — the `dark`/`light` class on a root element selects the values). Use the **Tailwind name**, never the CSS var and never raw hex.

| Group | Tailwind names (→ CSS var) | Notes |
|---|---|---|
| Surfaces | `newBgColor` (--new-bgColor, page bg), `newBgColorInner` (card bg), `third` (alias of newBgColorInner), `newBackdrop` (--new-back-drop), `boxHover` (--new-box-hover), `newSettings` (--new-settings) | `primary`/`secondary` are legacy aliases of newBgColor/newBgColorInner |
| Borders / lines | `newBorder` (--new-border), `newSep` (--new-sep), `newBgLineColor`, `newTableBorder`, `tableBorder` (same var), `blockSeparator` | `newTableBorder` is the default card/table border |
| Text | `textColor` (--new-btn-text, primary text), `newTextColor` (RGB triplet — alpha-aware: `text-newTextColor/70`), `textItemFocused`, `textItemBlur`, `inputText`, `newTableText` (secondary), `newTableTextFocused`, `gray` | `newTableText` = muted/secondary text on cards |
| Headings | `headingTitle` (--heading-h1), `headingAccent` (--heading-accent) | Page titles and explicit eyebrow labels; other headings use their component-owned text color |
| Brand / action | `btnPrimary` (#2b5cd3), `btnPrimaryAccent` (theme-adjusted variant of btnPrimary for text on tinted chips — use it instead of `text-btnPrimary` on `bg-btnPrimary/15` surfaces for AA), `btnSimple`, `btnText`, `dangerText` (theme-adjusted error text), `ai`, `promo`, `badge` | `dangerText` flips light-red/deep-red per theme; do not use raw `text-red-*` for themed danger copy |
| Semantic metrics | `positive` / `negative` (theme-adjusted green/red for up/down metrics, AA-tuned per theme) | Chart/delta colors; also redeclared unthemed at `:root` — the themed `.dark`/`.light` values win |
| Priority | `priorityHigh`, `priorityMedium`, `priorityLow` | |
| Charts | `--chart-1` … `--chart-8`, `--chart-muted` | **Theme-independent**: declared once at bare `:root` in colors.scss, not inside `.dark`/`.light`; no Tailwind names — use `bg-[var(--chart-1)]` etc. |
| Studio / designer | `studioBg`, `studioBorder` (CSS-var backed, themed); `designerAccent` (#2B5CD3), `designerSurface`, `designerCanvas`, `designerGuide` (raw hex in tailwind.config.cjs, theme-independent) | Only for `/media/*` studios and the Designer canvas |

Rules:

- **Never raw hex in new UI.** `bg-btnPrimary`, not `bg-[#2B5CD3]`. (Legacy code contains hex — do not copy it.)
- **Avoid legacy aliases** `primary`, `secondary`, `third`, `forth`, `fifth`, `sixth`, `seventh`, `input` for new work; use the `new*`/`btn*` names they alias.
- **`--color-custom*` vars are deprecated/removed — never use.**
- **Every new token gets both a `.dark` and a `.light` value** in `colors.scss`, plus the mapping in `tailwind.config.cjs`.
- **Headings inherit Plus Jakarta Sans** from the layout body; do not add bare `h1`/`h2`/`h3` font or color overrides. Use the shared `.eyebrow-label` class for small uppercase accent labels instead of relying on heading selectors.
- **Standard card recipe** (used by `EmptyState`, `DataTable`, `SectionCard`):
  ```
  bg-newBgColorInner border border-newTableBorder rounded-[12px]
  ```

## Tailwind extensions (tailwind.config.cjs + src/app/tailwind.css)

Tailwind 4.3 runs CSS-first: `src/app/tailwind.css` holds `@import 'tailwindcss'`, the `@config`
bridge to `tailwind.config.cjs`, `@source '../../../libraries'` (v4 auto-detection doesn't cross the
workspace root), and the `@custom-variant`s. Sass cannot parse those at-rules, which is why the entry
is plain CSS — every App Router layout imports it **before** `global.scss`, and `global.scss` keeps
its `@apply` blocks working via `@reference './tailwind.css'`. PostCSS uses `@tailwindcss/postcss`
(`postcss.config.mjs`).

- **Custom screens** (all raw media queries): `mobile` ≤1025px (the app-wide phone breakpoint), `tablet` ≤1300px, `maxMedia` ≤1400px, `iconBreak` ≤1560px, `xs` ≤401px, `minCustom` min-height 800px, `custom` max-height 800px. DataTable reflows to stacked cards at `mobile`.
- **Shadows**: `shadow-menu` (themed), `shadow-previewShadow` (themed), `shadow-yellowToast`, `shadow-greenToast`, `shadow-yellow`; `drop-shadow-glow` (note: `glow` is a **dropShadow**, not boxShadow).
- **Animations**: `animate-fade`, `animate-fadeIn`, `animate-normalFadeIn`, `animate-normalFadeOut`, `animate-fadeDown` (toasts), `animate-normalFadeDown`, `animate-overflow`, `animate-overflowReverse`, `animate-newMessages`, `animate-marqueeUp`, `animate-marqueeDown`.
- **Plugins**: `tailwind-scrollbar` (v4) only. `tailwindcss-rtl` is gone — `rtl:`/`ltr:` are core v4 variants. Custom variants `child:` (`& > *`) and `child-hover:` live in `tailwind.css` as `@custom-variant`.
- **v4 spellings** (don't reintroduce the v3 names): `outline-hidden` (not `outline-none`), `shrink-*` (not `flex-shrink-*`), `rounded-xs`/`blur-xs`/`shadow-xs` for the old `*-sm`, bare `rounded`→`rounded-sm`, bare `shadow`→`shadow-sm`, `/opacity` modifiers instead of `bg-opacity-*`, and trailing `!` for important (`bg-red-700!`, not `!bg-red-700`). Function colors are not supported through the `@config` bridge — theme colors are plain `var(--x)` strings; v4 applies `/opacity` via `color-mix`.
- **RTL is supported.** Use logical utilities — `ps-`/`pe-`, `ms-`/`me-`, `start-`/`end-`, `text-start` — instead of `pl-`/`pr-`/`left-`/`right-` in anything user-facing.

## Primitive catalog

Import alias: `@postmill-ai/react/*` → `libraries/react-shared-libraries/src/*` (tsconfig.base.json paths). All form primitives self-register with React Hook Form via `useFormContext()` — **wrap every form in `<FormProvider {...form}>`** (`react-hook-form`), or pass `disableForm` for standalone use. Labels go through `TranslatedLabel`: `label` is the English fallback, `translationKey` / `translationParams` the optional explicit i18n key.

| Primitive | Import | Key props / contract |
|---|---|---|
| `Button` | `@postmill-ai/react/form/button` | Native `<button>` + `secondary`, `danger`, `loading` (built-in spinner, disables), `innerClassName`, `size` (`default` \| `compact` \| `compact-icon`). The variant's height/padding/font-size live in the components layer, so a caller's own size utility (e.g. `h-[34px]`) still wins when a one-off size is genuinely needed; prefer `size` for the standard variants. Defaults `type="button"`. |
| `Input` | `@postmill-ai/react/form/input` | `label`, `name` (both required), `icon`, `error`, `removeError`, `disableForm`, `customUpdate` (called when the RHF value changes), `translationKey`/`translationParams`. Reads RHF field error automatically. |
| `Select` | `@postmill-ai/react/form/select` | `label`, `name`, `extraForm` (RegisterOptions), `hideErrors`, `disableForm`. |
| `CustomSelect` | `@postmill-ai/react/form/custom.select` | `options: {value, label, icon?}[]`; stores the whole `{value,label}` object in RHF (`form.setValue`). **Requires FormProvider** — calls `form.watch`/`form.setValue` unconditionally; `disableForm` is declared but not implemented. |
| `Checkbox` | `@postmill-ai/react/form/checkbox` | `variant?: 'default' \| 'hollow'`, `label`, `disableForm`, `disabled`, synthetic `onChange({target:{name,value}})`. Renders `role="checkbox"` with `aria-checked`, a tab stop, Space/Enter toggling and a clickable, `aria-labelledby`-associated label. |
| `Textarea` | `@postmill-ai/react/form/textarea` | `label`, `name`, `disableForm`. |
| `Slider` | `@postmill-ai/react/form/slider` | Boolean toggle: `value: 'on'\|'off'`, `fill`, `onChange`. Not RHF-bound. Renders `role="switch"` with `aria-checked`, is Tab-focusable and toggles on Space/Enter; pass `ariaLabel` (or `ariaLabelledby`) so the switch has an accessible name. Also supports `disabled`, `ariaBusy`, `className`. |
| `ColorPicker` | `@postmill-ai/react/form/color.picker` | react-colorful `HexColorPicker`; `name`, `label`, `enabled`, `canBeCancelled`. |

### Tab bars and chip strips

**There is one tab bar.** `OverflowTabs`
(`apps/frontend/src/components/ui/overflow-tabs.tsx`) is the only way to render a horizontal
tab/chip/sub-nav row. By default, below `mobile:` (≤1025px) it keeps **three items inline and folds
the rest into a ⋮ menu**; at desktop widths everything stays inline. Narrow docked panels can opt into
container-width folding with `containerAware`, without changing the default behavior of other hosts.

```tsx
<OverflowTabs
  items={tabs.map((t) => ({ key: t.key, label: t.label, section: t.section }))}
  activeKey={tab}
  onSelect={setTab}
  variant="underline"        // 'underline' | 'pill' | 'outline'
  semantics="tabs"           // 'tabs' → tablist/tab · 'nav' → aria-current · 'toolbar' → aria-pressed
  ariaLabel={t('more_tabs', 'More tabs')}
  maxVisible={7}             // optional desktop cap; mobile always keeps 3
  containerAware             // opt-in: fold from this bar's inline size, not the viewport
  wrap                       // pill variant only: wrap every desktop chip onto additional rows
  renderItem={…}             // only for a bespoke selected style; apply `slotProps` and, for tabs, `tabProps`
/>
```

- Pick `semantics` by what the bar *does*: swaps an in-page panel (`tabs`), navigates (`nav`), or
  filters (`toolbar`). Don't put `role="tab"` on a `<Link>` that changes the route.
- Default-rendered `tabs` have roving focus: Left/Right arrows select the previous/next tab with
  wrapping, and Home/End select the first/last. The selected tab is scrolled fully into view. Set
  item `id` and `panelId` to connect each tab to its labelled `tabpanel` with
  `aria-controls`/`aria-labelledby`.
- **The active item is always one of the three visible** — the component swaps it forward. Never
  re-implement `items.slice(0, 3)` by hand; two copies of that had already drifted apart.
- Both viewport and `containerAware` folding are pure CSS; never add `matchMedia` or measurement
  hooks. Use `wrap` only for pill bars such as Designer Elements where every desktop category should
  remain visible on multiple rows; other variants keep the single-row scroll safety valve.
- `section` groups the item under a header in the overflow menu (used by `/media` and `/settings`,
  which can carry 14–47 entries). Pass an **already-translated** label.
- Using `renderItem`? You must spread `slotProps` (class + `data-overflow-slot`) or your overflow
  items stay visible on mobile and the component does nothing. For `semantics="tabs"`, also spread
  `tabProps` onto the `role="tab"` element — that is what wires up the roving tab stop and
  ArrowLeft/ArrowRight/Home/End selection and focus, including when the active tab moves out of or
  into the responsive fold.
- **Testing:** jsdom applies no CSS, so both the inline and desktop-only copies are queryable. Assert
  on `[data-overflow-slot="inline"]` or the exported pure `splitOverflowItems` — never mock
  `matchMedia`, the component deliberately doesn't use it.

Deliberately *not* using this pattern (each solves mobile another way): the bottom tab bar
(three navigation slots around a central Create action, with More/Create bottom sheets), the Designer menu bar (`☰`), the Designer output tabs (`…` past 6), and
the setup stepper (progress bar).

### Picking a file or media asset

**There is one picker.** `useMediaPicker()`
(`apps/frontend/src/components/media-tools/use-media-picker.tsx`) is the only sanctioned way to let
a user choose an existing file or stock asset — used by the composer, the Designer, every provider
studio, the AI Designer, campaigns and settings.

```tsx
const picker = useMediaPicker({
  title: t('background_image', 'Background image'), // default: "Select media"
  kinds: ['image'],          // restricts the tabs; 'My Files' always survives
  excludeTabs: ['Stock Icons'],
  multiple: true,            // batch mode + Confirm tray, use with onConfirm
  requireFile: true,         // import stock picks so you always get a fileId
  onSelect: (item) => …,     // single-select; the picker closes itself
});
return <><Button onClick={picker.open} />{picker.element}</>;
```

- **Never wrap it in `openModal`** (rule 8 below) and never render `MediaSelectorModal` yourself.
- **`requireFile`** replaces the hand-rolled "if `!fileId` → `POST /files/import`" block that had been
  copied into six surfaces. Use it whenever you persist a reference. Don't combine it with a caller
  that imports the batch itself (the AI Designer does). SVG stock assets are rasterized client-side
  and uploaded through `/files/upload-simple` instead of sending active SVG markup to `/files/import`;
  raster assets still use `/files/import`. Premium content-pack items always use `/files/import` with
  `downloadLocation` set to the provider **asset id** (the licensed asset is minted server-side);
  forward the stock browser kind (`stockType`: photo/vector/video/sticker/icon/audio) so the backend
  resolves the right pack capability. A licensed SVG download is rendered to PNG server-side
  (`importFromUrl` `rasterizeSvg`), never stored as SVG. Folder, attribution and AI-reference metadata are preserved.
  The same contract holds on the server: the AI Designer asset agent mints content-pack results by
  asset id, and `stockSearch` hands the chat agent `id` + `source` (never a preview URL) for
  `uploadFromUrlTool` to mint by id.
- The picker opens on **My Files**, not stock. `FileManager` embedded there renders no page chrome —
  that is gated on its `standalone` prop.
- Successful existing-file selections record org-scoped `insert` usage after `onSelect`/`onConfirm`
  resolves. `usageAction="replace"` records replacement instead; `usageAction="none"` leaves tracking to
  a specialized caller such as Designer insertion/drag handling. Callbacks may return `false` for a
  rejected action or a string array of only the successfully used file IDs for partial batches. Listing,
  selection highlighting, and previews never count; outbound drags record only after the target accepts
  the insert/replace.
- Designer's docked **Elements** tab is the intentional inline-browsing exception, not another modal picker. It reuses the six stock browser components and `use-designer-media-insertion.ts` for click and drag; do not create a parallel stock search/import path or render `MediaSelectorModal` inline. Content-pack items are minted through `useImportStockMedia` before insertion (and before "Open in Designer" navigates) so the canvas/timeline only ever receives the licensed file, never the preview URL.
- Designer media pickers may enable outbound metadata drags through `onMediaDragStart`. My Files grid/list and stock tiles emit the same validated payload with `copyMove` negotiation; the picker remains mounted and becomes pointer-transparent only in a macrotask after `dragstart`, so Chromium does not cancel the origin before the canvas can highlight and accept a target. A cancelled drag restores the picker, an accepted copy drop closes it, and drag never also fires click selection. While that outbound gesture routes to the canvas, the transparent picker cannot also be an in-dialog folder target; ordinary folder organization and standalone `/files` drag-to-folder are unchanged.

Name collisions to be aware of:

- `apps/frontend/src/components/ui/color-picker.tsx` exports a **different** `ColorPicker` (post-color swatch palette, `value?: string | null`) — for post heading colors, not RHF forms.
- `apps/frontend/src/components/ui/slider.component.tsx` exports `SliderComponent` (carousel with arrows/dots) — unrelated to the form `Slider` toggle.

**Mantine is sanctioned only for:** `Autocomplete` (`@mantine/core`), the date picker (`@mantine/dates`), and hooks (`@mantine/hooks`). All Mantine packages are v9 (`^9.5.1`). Reach for these before hand-rolling equivalents. **Never add a new UI kit** (no shadcn, MUI, Chakra, etc.).

Notes on the v9 line (very different from the old v5 behavior):

- **Styles are plain CSS, not emotion** — `@mantine/core/styles.layer.css` and `@mantine/dates/styles.css` are imported once in `apps/frontend/src/app/(app)/layout.tsx` (after `tailwind.css`, before `global.scss`). Keep Mantine core on the layered build so its form-element reset cannot override Tailwind utilities. The layer order (`theme, base, mantine, components, utilities`) is established at the top of `apps/frontend/src/app/tailwind.css` so it is parsed before any Mantine or Tailwind layer, placing Mantine above Tailwind's preflight but below utilities. No `MantineProvider` anywhere.
- **Date values are `'YYYY-MM-DD'` strings, not `Date`** — `DatePicker`/`TimeInput` `value`/`onChange` hand back strings (`TimeInput` is a native `input[type=time]`, `'HH:mm'`).
- **`RangeCalendar` and `dayClassName` are gone** — range picking is `<DatePicker type="range" allowSingleDateInRange />`; day states (selected/weekend/outside/in-range) are styled with Tailwind `data-[selected]:` / `data-[outside]:` / `data-[in-range]:` variant classes in `classNames.day`, not a callback.
- `@mantine/dates` needs `dayjs` as a peer — it is a declared `apps/frontend` dependency.

## App-level kit (`apps/frontend/src/components/ui/`)

| Component | File | Contract |
|---|---|---|
| `DataTable<T>` + `StatusPill` + `AvatarCell` | `data-table.tsx` | Generic table: `columns: Column<T>[]` (`key`, `header`, `align`, `width`, `sortable`, `render`), `data`, `keyExtractor`, optional `loading` (built-in skeleton), `error`+`onRetry`, sorting, row selection, pagination, `emptyState`, `onRowClick`, `leadingRows`, `rowProps`. Handles its own loading/error/empty states. `StatusPill`: `status: 'green'\|'blue'\|'amber'\|'red'`. |
| `EmptyState` | `empty-state.tsx` | **Canonical** empty state: `icon?`, `title`, `description?`, `action?`, `className?`. Standard-card styled. |
| `PageHeader` | `page-header.tsx` | `title`, `description?`, `action?`. The standard page top — use it (current adoption is low; it is still the standard). |
| `KebabMenu` / `KebabMenuItem` | `kebab-menu.tsx` | `items` (label/onClick, or `href`+`download`, `divider`, `danger`), `ariaLabel` (required), `align`, `openDirection` (`down` default; use `up` for bottom-pinned controls), `width`, `insideLink`, `active`, `size`, `triggerClassName`. Anchors to its own trigger — for pointer-anchored menus use `ContextMenu`. Opening focuses an item; Arrow Up/Down and Home/End navigate, Tab closes without stealing focus, and Escape/selection restore trigger focus. |
| `ContextMenu` / `ContextMenuItem` | `context-menu.tsx` | Pointer-anchored menu for right-click and long-press: `x`, `y`, `items` (label/onClick, `divider`, `danger`, `disabled`), `onClose`, `ariaLabel` (required), `width`. Portals to `document.body` (a `fixed` menu is otherwise clipped by scrolling or transformed ancestors), closes on outside **mousedown** (not click — click would swallow the first click of the action underneath), Escape, scroll and resize; clamps to the viewport on all four edges; `role="menu"` with arrow/Home/End roving focus and focus restored to the opener on close. |
| `useContextMenu<T>()` | `use-context-menu.ts` | `{ menu, openAt, close }` — tracks `{x, y, target}` for a `ContextMenu`. `openAt` falls back to the element's bounding rect when `clientX/Y` are 0, so keyboard invocation (Shift+F10 / Menu key) anchors correctly. |
| `useLongPress<T>()` | `use-long-press.ts` | Touch equivalent of right-click: `bind(payload)` returns the touch handlers for one element, so a single instance can serve a whole list. 500ms hold, cancelled by >10px drift. Its `onClickCapture` **swallows the synthetic click** touchend emits after firing — without it the underlying tile handler runs beneath the menu. Pair with `select-none` + `WebkitTouchCallout: 'none'` and `preventDefault()` in `onContextMenu` for iOS Safari. |
| `LoadingRows` | `loading-rows.tsx` | Skeleton rows: `rows?` (3), `columns?` (4). |
| `RouteError` / `RouteNotFound` | `components/errors/route-error.tsx`, `route-not-found.tsx` | Rendered by App Router `error.tsx` / `not-found.tsx` segment boundaries. `RouteNotFound` is async (server-safe, uses backend `getT`). |
| `TranslatedLabel` | `translated-label.tsx` | Duplicate of the one in react-shared-libraries — prefer the shared import in library code. |

There is a **second `EmptyState`** in `components/analytics/kit/states.tsx` (analytics-flavored: default chart icon, no `className`, centered-panel rather than card styling) alongside `TabSkeleton` (`variant: 'cards'|'list'|'chart'`) and `ErrorState` (`title?`, `message?`, `onRetry?`). Use the analytics kit inside analytics/dashboard surfaces (it is what `SectionCard` consumes); use `ui/empty-state.tsx` everywhere else.

## Modals

Single bespoke system: `apps/frontend/src/components/layout/new-modal.tsx` (zustand store). **`@mantine/modals` is not installed** — it was dropped with the Mantine v9 upgrade; never use it.

```tsx
const { openModal, closeAll, closeById, closeCurrent } = useModals();
openModal({
  title: 'Edit channel',
  size: 600,                       // width; also maxSize (maxWidth), height, top, center
  children: (close) => <MyForm onDone={close} />,  // ReactNode or render-prop
});
```

- `openModal` params: `title?`, `ariaLabel?` (accessible dialog name, especially with `removeLayout`), `children` (`ReactNode | ((close: () => void) => ReactNode)` — the render-prop `close` honors `askClose`), `size?`, `maxSize?`, `height?`, `top?`, `fullScreen?`, `center?`, `askClose?` (confirm before closing), `withCloseButton?` (default true), `closeOnEscape?`, `closeOnClickOutside?` (default true; `false` keeps backdrop clicks from closing), `onClose?`, `id?` (dedupes by id), `removeLayout?` (bare overlay, no card chrome), `classNames?.modal`.
- Modals **stack**: each layer renders at `zIndex = 200 + index`; only the topmost responds to Escape,
  including from focused form fields and content-editable controls. `closeOnEscape: false` opts out.
- A11y and chrome are built in: `role="dialog"` + `aria-modal`, `aria-labelledby` from `title`, focus trap (Tab cycles, focus restored on close), body scroll-lock, backdrop blur of `.blurMe` elements.
- `useHasOpenModals()` — true while any modal is open (e.g. to hide the mobile nav).
- `showModalEmitter(params)` — open a modal from non-React contexts (emitter).
- **Confirm dialogs**: `const decision = useDecisionModal(); const ok = await decision.open({ title?, description?, approveLabel?, cancelLabel?, onlyApprove?, approveDanger? })` → `Promise<boolean>` (resolves `false` on dismiss). Cancel/No is always secondary; set `approveDanger: true` for destructive approvals. `areYouSure({...})` is the same thing callable outside React via `decisionModalEmitter` (handled by `<DecisionEverywhere/>`). Every close route — approve, cancel, Escape, header close, backdrop — settles the promise the caller awaits; never gate a pending action on a decision that can be dismissed. Note `areYouSure` forwards `approveDanger` but does **not** forward `onlyApprove` — for an OK-only dialog use the hook.
- **Text input (the `prompt()` replacement)**: `const prompt = usePromptModal(); const value = await prompt.open({ title?, label?, placeholder?, initialValue?, approveLabel?, cancelLabel? })` → `Promise<string | null>`. Resolves the **trimmed** value on submit and **`null`** when cancelled or dismissed — the `null` vs `''` distinction is load-bearing (callers use it to tell "aborted" from "submitted empty", e.g. clearing a link vs. leaving it alone).
- **Native `alert`/`confirm`/`prompt` are banned and lint-enforced** — `no-alert` + `no-restricted-globals` in the frontend block of `eslint.config.mjs`. They block the event loop, ignore theme tokens, can't be translated, can't be focus-trapped alongside stacked modals, and are auto-dismissed by Playwright in `e2e/`.

## Feedback

- **Toasts**: `useToaster().show(text, 'success' | 'warning', href?, hrefLabel?, sticky = false)` from `@postmill-ai/react/toaster/toaster`. Renders through the single `<Toaster/>` mounted once in the app layout; auto-dismisses after ~4.2s with `animate-fadeDown`. The message is exposed through a persistent `role="status"` / `aria-live="polite"` region, so screen-reader users hear every toast. Opt into `sticky` only for a completed background job whose result must stay reachable (it adds a localized dismiss button and keeps any `href` action available) — including an upload that finished after its Files page/picker closed or that landed in a folder no longer on screen; normal feedback stays auto-dismissing. Sticky notices queue rather than replace each other and take precedence over transient toasts, which wait until the durable notice is dismissed. Prefer the existing `uploaded_n_files` / `saved_to_files` / `open_in_files` keys over new locale strings.
- **Tooltips**: one global `react-tooltip` instance (`components/layout/top.tip.tsx`, `<Tooltip id="tooltip"/>`). Attach with attributes on the element: `data-tooltip-id="tooltip"` + `data-tooltip-content="..."`. Do not mount additional `Tooltip` instances.

## State conventions per context

| State | Use |
|---|---|
| Full-page loading | `LoadingComponent` (or default-export `Spinner`) from `components/layout/loading.tsx` |
| In-section skeleton | `LoadingRows` (generic) or `TabSkeleton` (analytics/dashboard) |
| Empty | `EmptyState` (`ui/empty-state.tsx`; analytics variant in the analytics kit) |
| Recoverable error | `ErrorState` with `onRetry` (analytics kit), or pass `error`+`onRetry` to `DataTable` |
| Route crash | App Router `error.tsx` / `not-found.tsx` rendering `RouteError` / `RouteNotFound` |
| Canvas-studio crash | Wrap `/media/*` canvas tools in `StudioErrorBoundary` (`components/media-tools/studio-error-boundary.tsx`, optional `fallback` prop). Reuse for new canvas tools — no ad-hoc try/catch. |

## Icons

- **No icon npm package is installed** (verified: no lucide, react-icons, @tabler, @heroicons, react-feather, @phosphor, @iconify in any package.json). Do not add one.
- Bespoke SVGs live in `apps/frontend/src/components/ui/icons/index.tsx`. Reuse first; add new ones there following the existing shape: `FC<IconProps>` where `IconProps = SVGProps<SVGSVGElement> & { size?: number }`, `stroke="currentColor"` where possible so text-color utilities theme them.
- Platform/channel icons: static PNGs at `apps/frontend/public/icons/platforms/<identifier>.png` (38 files, e.g. `instagram.png`, `linkedin-page.png`).
- Connected-account labels: `ChannelIdentity` from `components/shared/channel-identity.tsx` renders the platform logo + `providerName` first, then the account name. Use its compact variant for dense rows and `formatChannelCompactLabel` for Chart.js labels; keep provider identifiers only as routing/filter keys, never as display fallbacks.
- Provider icons on settings surfaces: `ProviderIcon` (**default export**) from `components/shared/provider-icon.tsx` — `identifier`, `name?`, `size?` (28); inline SVG registry with letter-tile fallback (deterministic color from the identifier hash).

## Dates & i18n

- **dayjs everywhere** — never `moment`, never raw `Date` math for display.
- Date/time picking: `DatePicker` (`components/launches/helpers/date.picker.tsx`) wraps `@mantine/dates` `DatePicker` (single date) + `TimeInput`; it works in `newDayjs` values. Range picking (calendar filters, analytics filter bar) uses `@mantine/dates` `DatePicker type="range"`, which speaks `'YYYY-MM-DD'` strings.
- Timezone handling: `components/layout/set.timezone.tsx` — `getTimezone()` (user's stored timezone, `localStorage('timezone')`, falling back to `dayjs.tz.guess()`), `newDayjs()` (timezone-aware construction; date-only strings parse as midnight **in the user's timezone**), `getTimezoneAbbr()`.
- Calendar client zones: nullable `AIBrandProfile.timezone` is the per-brand override; `CalendarWeekProvider` resolves it before falling back to `getTimezone()`. Pass the effective zone explicitly through grid rendering, composer entry, and drag-and-drop instead of changing `dayjs.tz.setDefault`. Posts remain UTC instants; secondary “your time” labels use the exact instant in the user's zone.
- UTC→local rendering: `UtcToLocalDateRender` (`@postmill-ai/react/helpers/utc.date.render`) — `date`, `format`.
- **All user-facing strings** go through `useT()` from `@postmill-ai/react/translation/get.transation.service.client` (the filename typo `transation` is real — import it exactly). Pattern: `t('snake_case_key', 'English fallback', params?)`. Server components use `getT()` from `@postmill-ai/react/translation/get.translation.service.backend`. Form labels use `TranslatedLabel` (`label` = fallback, `translationKey` optional).
- **Designer history labels are keys, never display strings.** Store/panel code pushes stable keys (`pushHistory('add_text')`) from `HISTORY_LABEL_DEFAULTS` (`components/media-tools/designer/history-labels.ts`); the History panel renders `t('designer_history_' + key, historyLabelDefault(key))`. Catalogs carry `designer_history_<key>` in all 16 locales, and `history-labels-parity.spec` fails on any pushed literal missing from the map or any missing catalog entry.
- **Never add a `t()` key without its catalog entry.** A missing key silently renders the English fallback in every locale. Every new key must be added to `en` **and all 15 UI locales** in `libraries/react-shared-libraries/src/translation/locales/` (use `{{param}}` placeholders — single `{param}` is not interpolated). When the interpolated value is user text (a name, URL, or error), also pass `interpolation: { escapeValue: false }` so i18next does not render HTML entities such as `&#39;`. `i18n-guard.spec.ts` runs `tools/codegen/collect-i18n-keys.mjs` directly and fails CI when a used key has no `en` entry, when a catalog contains duplicate keys, or when a locale drops a placeholder. The extractor follows `t()`, `i18next.t()`, `i18n.t()`, and any local identifier bound to `useT()`/`getT()` or `useTranslation().t` (including `const { t: translate } = useTranslation()`). Label tables of `[key, fallback]` pairs are extractable too: `t(TABLE[id][0], TABLE[id][1])` and a local `const copy = TABLE[id]` followed by `t(copy.title[0], copy.title[1])` both resolve to their keys. Keys built by concatenation or template substitution (`'provider_field_' + spec.key`) still cannot be enumerated statically — keep such keys' catalogs complete by hand. Audit locally with `node tools/codegen/collect-i18n-keys.mjs` (`--list` prints every key). There is no committed key manifest — that keeps parallel UI PRs from conflicting.
- **Translation PRs land one at a time.** When several open PRs add keys to the same catalogs, merge them in sequence; rebase each later PR and drop keys already on `main`. The duplicate-key guard fails if two entries for one key slip through, because `JSON.parse` would silently keep only the last value.
- Optional literal-string audit: `I18N_LINT=1 pnpm exec eslint apps/frontend/src` enables `i18next/no-literal-string` at warn (off by default — see eslint.config.mjs).

## RBAC-aware rendering

`usePermissions()` (`components/layout/use-permissions.tsx`) fetches `GET /settings/roles/me` via SWR and returns:

- `hasPermission(resource, action)` — `manage` on a resource implies all actions; super-admins pass everything.
- `isOwner`, `isAdmin`, `isSuperAdmin`, `role`, `refresh()`.
- `isLoaded` (fetch settled, success or failure) and `isResolved` (fetch succeeded).

Pattern (see `SectionCard`, `components/dashboard/kit/section-card.tsx`): **render optimistically, hide once resolved** — only gate when `permissions.isResolved && !permissions.hasPermission(...)`, so UI doesn't flash-hide while the fetch is in flight. UI gating is UX only; the backend `OrgRbacGuard` (403) is the real gate — see `agents/backend.md`.

## Hard rules

1. No new UI kit — no shadcn/MUI/Chakra/etc. Bespoke primitives + sanctioned Mantine only.
2. No raw `<button>`/`<input>` where a canonical primitive fits (`Button`, `Input`, `Select`, …).
3. No `// eslint-disable-next-line` on hooks — every SWR/data call is its own hook (see `agents/frontend.md`).
4. No `--color-custom*` vars; no raw hex where a token exists; no legacy alias colors (`primary`…`seventh`, `input`) in new code.
5. No `@mantine/modals`; no new `react-tooltip` instances; no icon npm packages.
6. Modals only via `useModals()`; confirms only via `useDecisionModal()`/`areYouSure()`; text input
   via `usePromptModal()`. No native `alert`/`confirm`/`prompt` — enforced by `no-alert` +
   `no-restricted-globals` (frontend block of `eslint.config.mjs`).
7. Modal file/media picking only via `useMediaPicker()` — never render `MediaSelectorModal` directly and
   never wrap it in `openModal` (it renders its own dialog; wrapping stacks two chromes with
   different headers). The docked Designer Elements tab instead uses the documented inline stock-browser/shared-insertion path. Enforced by `media-tools/media-picker-single-chrome.spec.ts`.
8. Horizontal tab/chip/sub-nav rows only via `OverflowTabs` — never hand-roll a scroll track, and
   never let a row rely on `overflow-x-auto` alone (the scrollbar is suppressed app-wide, so the
   tail becomes unreachable).
9. Match the surrounding component's style (token usage, spacing scale in `px-[…]`, comment density) — check `apps/frontend/src/app/global.scss` and neighboring components before writing new UI.

## Checklist

Before shipping UI, verify:

- [ ] Tokens, not hex (`bg-btnPrimary`, not `bg-[#2B5CD3]`); new tokens have both `.dark` and `.light` values.
- [ ] Canonical primitives used (`Button`, `Input`, …) — no raw form elements where one fits.
- [ ] Forms wrapped in `<FormProvider>`; standalone controls pass `disableForm` (not `CustomSelect` — it requires FormProvider).
- [ ] All user-facing strings via `useT()` / `TranslatedLabel` with English fallbacks.
- [ ] Loading, empty, and error states covered (`LoadingRows`/`Spinner`, `EmptyState`, `ErrorState`/`RouteError`); canvas tools wrapped in `StudioErrorBoundary`.
- [ ] Feedback via `useToaster().show(...)`; tooltips via `data-tooltip-id="tooltip"`.
- [ ] Modals via `useModals().openModal(...)`; destructive confirms via `useDecisionModal()`.
- [ ] Verified in both dark and light mode (`textColor`, `newTableText`, `dangerText`, `positive`/`negative` are theme-adjusted — don't override them with fixed colors).
- [ ] RTL-safe: logical properties (`ps-`/`pe-`/`start-`/`end-`), not physical `pl`/`pr`/`left`/`right`.
- [ ] Permission-gated with `usePermissions()` using the optimistic-render pattern where the action is role-restricted.
