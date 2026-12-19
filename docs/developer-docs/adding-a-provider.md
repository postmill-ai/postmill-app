# Adding a social channel provider

> Verified against v2.0.0

Social channel providers are now package-per-provider like every other domain. This guide walks through adding a new social provider to Postmill. The system currently supports 45 social providers. Recent reference implementations include **Tumblr**, **Pixelfed**, and **PeerTube**.

## Step 1: Create a provider package

Create a new workspace package at `libraries/providers/<id>/` with the standard layout:

```
libraries/providers/yourprovider/
  package.json
  src/
    index.ts
    v1/
      index.ts
      metadata.ts
      social.adapter.ts
```

A minimal `package.json`:

```json
{
  "name": "@postmill-ai/provider-yourprovider",
  "version": "1.0.0",
  "private": true,
  "main": "src/index.ts",
  "types": "src/index.ts",
  "dependencies": {
    "@postmill-ai/provider-kernel": "workspace:*"
  },
  "license": "AGPL-3.0",
  "engines": {
    "node": ">=24.0.0 <25.0.0"
  },
  "scripts": {
    "test": "vitest run"
  }
}
```

## Step 2: Implement the provider class

Create `src/v1/social.adapter.ts`. Your class must extend `SocialAbstract` and implement `SocialProvider` from `@postmill-ai/provider-kernel`:

```typescript
import {
  SocialAbstract,
  SocialProvider,
  ClientInformation,
  GenerateAuthUrlResponse,
  AuthTokenDetails,
  PostDetails,
  PostResponse,
} from '@postmill-ai/provider-kernel';
import { Integration } from '@prisma/client';
import { metadata as providerMetadata } from './metadata';

export class YourProvider extends SocialAbstract implements SocialProvider {
  identifier = 'yourprovider';
  name = 'Your Provider';
  editor = 'normal' as const;
  scopes = ['scope1', 'scope2'];
  isBetweenSteps = false;
  maxConcurrentJob = 1;

  maxLength(additionalSettings?: any): number {
    return 500;
  }

  async generateAuthUrl(
    clientInformation?: ClientInformation
  ): Promise<GenerateAuthUrlResponse> {
    return {
      url: 'https://provider.com/oauth/authorize?...',
      codeVerifier: '<random-verifier>',
      state: '<random-state>',
    };
  }

  async authenticate(
    params: { code: string; codeVerifier: string; refresh?: string },
    clientInformation?: ClientInformation
  ): Promise<AuthTokenDetails | string> {
    return {
      id: '<account-id>',
      name: '<account-name>',
      accessToken: '<token>',
      refreshToken: '<refresh>',
      expiresIn: 3600,
      picture: '<avatar-url>',
      username: '<handle>',
    };
  }

  async refreshToken(
    refreshToken: string,
    clientInformation?: ClientInformation
  ): Promise<AuthTokenDetails> {
    // Refresh the access token
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<PostResponse[]> {
    return [
      {
        id: postDetails[0].id,
        postId: '<platform-post-id>',
        releaseURL: '<platform-url>',
        status: 'published',
      },
    ];
  }

  async checkValidity(
    posts: Array<{ path: string; thumbnail?: string }[]>,
    settings: any,
    additionalSettings: any[]
  ): Promise<string | true> {
    // Validate media count, size, dimensions
    return true;
  }
}
```

### Required properties

| Property | Type | Purpose |
|---|---|---|
| `identifier` | `string` | Unique provider id. Must match the package id and `metadata.id`. |
| `name` | `string` | Display name in the UI. |
| `editor` | `'none' \| 'normal' \| 'markdown' \| 'html'` | Composer editor mode. |
| `scopes` | `string[]` | OAuth scopes requested during connect. |
| `isBetweenSteps` | `boolean` | Whether the provider uses a two-step (app → page) flow. |
| `maxConcurrentJob` | `number` | Publish concurrency limit for this provider. |
| `maxLength` | `(additionalSettings?) => number` | Character limit for the composer. |
| `checkValidity` | `async (posts, settings, additionalSettings) => string \| true` | Server-side media/content validation. |

### Auth models

**OAuth 2.0** (most common): implement `generateAuthUrl`, `authenticate`, and optionally `refreshToken`.

**Custom fields** (API key, instance URL, etc.): implement `customFields()`:

```typescript
async customFields(): Promise<
  { key: string; label: string; defaultValue?: string; validation: string; type: 'text' | 'password' }[]
> {
  return [
    { key: 'apiKey', label: 'API Key', type: 'password', validation: '/^.+$/' },
    { key: 'instanceUrl', label: 'Instance URL', type: 'text', validation: '/^https?:\\/\\/.+$/' },
  ];
}
```

**Two-step providers** (app auth → page/company selection): set `isBetweenSteps = true` and implement either `pages()` or `companies()`.

### Post details

`postDetails` contains:

- `message` — post text.
- `media` — array of `{ type: 'image' | 'video', path, alt?, thumbnail?, thumbnailTimestamp? }`.
- `poll` — `{ options: string[], duration: number }` if polls are supported.
- `firstComment` — optional first comment text.
- `settings` — provider-specific settings.

### Token refresh / error handling

If the provider supports token refresh, handle it in `handleErrors()`:

```typescript
override handleErrors(body: string, status: number) {
  if (status === 401) {
    return { type: 'refresh-token', value: 'Retrying with refreshed token' };
  }
  return undefined;
}
```

The publish pipeline automatically handles `RefreshTokenError` by refreshing the token and retrying. `RefreshTokenError` is non-retryable itself, so Inngest does not retry the dead token; the pipeline attempts the refresh, re-runs the post only when it gets a new token, and otherwise marks the channel for reconnect. Other non-retryable provider errors such as `BadBodyError` stop retries and fail the post.

A successful HTTP status is not proof that the platform accepted the post. If the response body reports a rejection (for example Kick/Twitch chat `is_sent: false` or a drop reason), throw `BadBodyError` with the provider's reason. Never fabricate a fallback platform id. The pipeline rejects `error`/`failed` responses, marks the post `ERROR`, and only accepted sends may set the post `PUBLISHED` or emit the published notification.

### Outbound HTTP

All outbound HTTP calls must use `this.fetch()` from `SocialAbstract` or `safeFetch` from `@postmill-ai/provider-kernel`. Never use bare `fetch()` — these provide SSRF protection and per-channel VPN egress support.

```typescript
import { safeFetch } from '@postmill-ai/provider-kernel';

const response = await safeFetch('https://api.provider.com/endpoint', {
  method: 'POST',
  headers: { Authorization: `Bearer ${accessToken}` },
  body: JSON.stringify(payload),
});
```

`this.fetch()` applies connect-time SSRF protection and the channel's VPN egress. Without VPN egress it does not require HTTPS or re-validate redirect hops. When the channel's VPN egress is active, it requires a public HTTPS destination and follows redirects manually, re-validating every hop (at most five). Check a user-influenced URL (for example a post media URL) with `isSafePublicHttpsUrl` from `@postmill-ai/provider-kernel` before fetching it through `this.fetch()`, as the Bluesky adapter does for media downloads. Vendor SDKs must use the same channel transport: the YouTube and Google My Business adapters pass a fetch implementation built on the protected `fetchRaw()` (same transport, but non-2xx responses are returned to the SDK instead of being handled) into their Google OAuth2/Gaxios clients. A per-call `timeoutMs` option (capped at 5 minutes) raises the default `OUTBOUND_HTTP_TIMEOUT_MS` budget for known-slow requests such as video uploads.

### Optional: delete and import published posts

- `deletePost(id, accessToken, postDetails, integration, clientInformation?)` removes a published release from the platform and returns `{ status: 'deleted' | 'already_deleted' }`. Wrap the request in `runSocialDelete` from `@postmill-ai/provider-kernel` (it maps a 404 or a thrown `SocialNotFoundError` to `already_deleted`), and split comma-joined release ids with `splitReleaseIds`. Set `deletePost: true` in the capabilities matrix (Step 5).
- `listPublishedPosts(id, accessToken, since, limit, integration, clientInformation?)` returns the account's own recent posts as `SocialPublishedPost[]`; the `post-import-published` Inngest function calls it after a connect or reconnect.

## Step 3: Export the provider module

At the bottom of `social.adapter.ts`, wrap the provider in a `ProviderModule` using `SocialProviderKernelAdapter`:

```typescript
import {
  ProviderModule,
  SocialProviderKernelAdapter,
  PROVIDER_CAPABILITIES,
} from '@postmill-ai/provider-kernel';

const adapter = new YourProvider();

export const yourproviderSocialModule: ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'social',
    providerId: adapter.identifier,
    version: 'v1',
    displayName: adapter.name,
    status: 'active',
    credentialFields: [],
    capabilities: (PROVIDER_CAPABILITIES as any)[adapter.identifier] || {},
  },
  create: (ctx) => new SocialProviderKernelAdapter(adapter, ctx),
};
```

Export it from `src/v1/index.ts`:

```typescript
export { yourproviderSocialModule, YourProvider } from './social.adapter';
```

And from `src/index.ts`:

```typescript
export * from './v1';
import { yourproviderSocialModule } from './v1';
const yourproviderProviderModules = [yourproviderSocialModule];
export default yourproviderProviderModules;
```

## Step 4: Add metadata

Create `src/v1/metadata.ts`:

```typescript
import { ProviderMetadata } from '@postmill-ai/provider-kernel';

export const metadata: ProviderMetadata = {
  id: 'yourprovider',
  displayName: 'Your Provider',
  kind: 'action',
  domains: [],
  hasModelList: false,
};
```

For social providers `kind` is `'action'` and `domains` is `[]` — only AI/media/payments modules declare a default surface, and a kernel spec enforces it.

## Step 5: Register in the provider capabilities matrix

Add an entry for the new provider in `libraries/providers/kernel/src/domains/social-capabilities.ts`:

```typescript
'yourprovider': {
  analytics: false,
  comments: false,
  firstComment: true,
  poll: false,
  video: false,
  carousel: false,
  altText: false,
  maxMedia: 4,
  linkPreview: false,
  refreshToken: false,
  watchlist: false,
  richText: true,
},
```

| Capability | Meaning |
|---|---|
| `analytics` | Provider supports fetching analytics data. |
| `comments` | Provider supports comment read/reply/like. |
| `firstComment` | Provider supports posting a first comment after the main post. |
| `poll` | Provider supports poll posts. |
| `video` | Provider supports video uploads. |
| `carousel` | Provider supports multi-image carousels. |
| `altText` | Provider supports alt text on images. |
| `maxMedia` | Maximum number of media items per post. |
| `linkPreview` | Provider generates link previews. |
| `refreshToken` | Provider supports token refresh. |
| `watchlist` | Provider supports public-metric probing for competitor tracking. |
| `deletePost` | Optional. Set to `true` only when the adapter implements `deletePost` (a conformance spec checks the two match). |
| `richText` | Provider's editor supports links, bullets, and headings (`false` when absent means supported). |

If the adapter implements `comment` (scheduled thread comments posted after the main post), also add its identifier to `SCHEDULED_COMMENT_PROVIDERS` in the same file; the composer uses that set to tell users which selected platforms cannot take scheduled comments, and a conformance spec checks it. The `comments` capability describes the separate comment read/reply surface, not scheduled comments.

## Step 6: Register in the kernel

Add the import to `apps/backend/src/providers.generated.ts`:

```typescript
import yourproviderModules from '@postmill-ai/provider-yourprovider';
```

And spread it into `providerModules`:

```typescript
export const providerModules: ProviderModule<any, any>[] = [
  // ...existing providers...
  ...yourproviderModules,
];
```

Also add the `@postmill-ai/provider-yourprovider` path mapping (and its `/*` twin) to `tsconfig.base.json` and the `"workspace:*"` dependency to `apps/backend/package.json`.

`providers.generated.ts` is hand-maintained despite its name (the one-shot scaffold that originally produced it was removed after the kernel migration); keep the imports and spreads in alphabetical order.

## Step 7: Optional — implement social comments

If the provider supports comment reading/reply/liking, implement the optional `ISocialMediaComments` methods:

```typescript
override get commentsCapabilities() {
  return { read: true, reply: true, like: true };
}

async fetchComments(
  id: string,
  accessToken: string,
  postId: string,
  cursor: string | undefined,
  integration: Integration,
  clientInformation?: ClientInformation
): Promise<{ comments: SocialCommentDTO[]; nextCursor?: string; complete?: boolean }> {
  return { comments: [], nextCursor: undefined };
}

async replyToComment(/* ... */): Promise<SocialCommentDTO> { /* ... */ }

async likeComment(/* ... */): Promise<{ liked: boolean; likeCount?: number }> { /* ... */ }
```

The capability flags are a contract, not just documentation: `fetchComments`, `replyToComment` and `likeComment` must exist exactly when `read`, `reply` and `like` are `true` respectively — the comments API exposes `canLike` and returns `400` for a reply or like the channel cannot perform, while comment sync skips providers with `read: false`.

Return an empty `comments` list only after a successful provider response. Fetch, authentication, parsing and malformed-response failures must **throw**: the comment sync reconciles stored `SocialComment` rows against the returned list, so returning `[]` on failure would be treated as "the platform has no comments" (contract comment on `ISocialMediaComments.fetchComments` in `libraries/providers/kernel/src/domains/social-provider.ts`).

If the platform's response is not a complete view of the thread — for example it embeds only the first few replies, caps traversal depth, leaves "more" placeholders, or pages each parent — expand it, or set `complete: false`. The sync service only soft-deletes stored comments that are absent from an authoritative run; `complete: false` skips that reconciliation so an omitted reply is not mistaken for a platform deletion.

## Step 8: Frontend composer component

Create a provider-specific editor component at `apps/frontend/src/components/composer/providers/<id>/<id>.provider.tsx`. The component should render any provider-specific settings fields and integrate with the shared composer form. Register it in `apps/frontend/src/components/composer/providers/show.all.providers.tsx` (the `Providers` array maps `identifier` → component; the shared wrapper lives in `high.order.provider.tsx` in the same directory).

## Step 9: Provider icon

Add the provider's icon as `apps/frontend/public/icons/platforms/<identifier>.png`. Channel lists and the composer reference it as `/icons/platforms/${identifier}.png` (see `platform-avatar.tsx`, `picks.socials.component.tsx`). (`apps/frontend/src/components/shared/provider-icon.tsx` is a separate brand-SVG registry used for AI/media/settings surfaces, not social channels.)

## Step 10: Tests

Add a test file such as `src/v1/social.adapter.spec.ts` inside the provider package:

- Export a mock config.
- Test the auth flow.
- Test posting with various media types.
- Verify error handling.
- Add a kernel conformance test that asserts the package exports a `social/v1` module.

Use `vitest run --root libraries/providers/yourprovider` to run the package tests.

## Summary checklist

1. [ ] Create provider package `libraries/providers/<id>/`.
2. [ ] Implement provider class extending `SocialAbstract` and implementing `SocialProvider`.
3. [ ] Export a `ProviderModule` through `SocialProviderKernelAdapter`.
4. [ ] Add `src/v1/metadata.ts`.
5. [ ] Add an entry to `PROVIDER_CAPABILITIES` in the kernel (and to `SCHEDULED_COMMENT_PROVIDERS` if the adapter implements `comment`).
6. [ ] Register the package in `apps/backend/src/providers.generated.ts`, `tsconfig.base.json` and `apps/backend/package.json`.
7. [ ] Optional: implement `ISocialMediaComments` for comment support.
8. [ ] Add frontend composer component and icon.
9. [ ] Use `this.fetch()` or `safeFetch` for all outbound HTTP.
10. [ ] Write tests.

See [Provider Framework](./provider-framework.md) for kernel architecture and [Provider Versions](./provider-versions.md) for the live catalog.
