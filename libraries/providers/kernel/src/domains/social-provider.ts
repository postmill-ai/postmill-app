import { Integration } from '@prisma/client';
import {
  SocialCommentDTO,
  SocialCommentReplyContext,
  SocialCommentUpdatesResult,
  SocialPublishedPost,
} from './social';

/**
 * Legacy-named social provider types, relocated into the kernel (step 7.5.2) so
 * provider packages import them from `@postmill-ai/provider-kernel` instead of
 * `@postmill-ai/nestjs-libraries/integrations/social/social.integrations.interface`.
 * The legacy interface file is now a re-export shim of these symbols, so the
 * ~8 nestjs-libraries consumers and the bridge are unchanged.
 *
 * The comment DTO types (`SocialCommentDTO`, `SocialCommentAuthor`) are reused
 * from `./social` (structurally identical) to avoid a duplicate kernel export.
 */
export interface ClientInformation {
  client_id: string;
  client_secret: string;
  instanceUrl: string;
  token?: string;
  // Meta "Facebook Login for Business" (FBfB) configuration id. When set, the
  // Facebook/Instagram OAuth dialog is built with `config_id` instead of
  // `scope` (FBfB bundles token type + assets + permissions in a dashboard
  // Configuration). Sourced from the org config's additionalConfig JSON, or
  // from the platform env app (FACEBOOK_CONFIG_ID).
  configId?: string;
  // The org's own Telegram comms webhook routing token, when a comms config
  // exists. Telegram allows either a webhook or getUpdates per bot, never both,
  // so a channel poll that hits a 409 must know whether the registered webhook
  // is this org's comms route (safe to detach and retry) or another org's (leave
  // it alone — detaching would silently break their chat). Only set for
  // providers that need it (Telegram).
  commsWebhookToken?: string;
}

export interface IAuthenticator {
  authenticate(
    params: {
      code: string;
      codeVerifier: string;
      refresh?: string;
    },
    clientInformation?: ClientInformation
  ): Promise<AuthTokenDetails | string>;
  refreshToken(refreshToken: string, clientInformation?: ClientInformation): Promise<AuthTokenDetails>;
  reConnect?(
    id: string,
    requiredId: string,
    accessToken: string
  ): Promise<Omit<AuthTokenDetails, 'refreshToken' | 'expiresIn'>>;
  generateAuthUrl(
    clientInformation?: ClientInformation
  ): Promise<GenerateAuthUrlResponse>;
  analytics?(
    id: string,
    accessToken: string,
    date: number,
    clientInformation?: ClientInformation,
    options?: AnalyticsWindowOptions
  ): Promise<AnalyticsDataList>;
  /**
   * Maximum number of days a provider can fetch in one analytics() call.
   * Adapters that issue one upstream request per day set this so callers can
   * split large windows into bounded, resumable batches. Omitted = unbounded.
   */
  analyticsMaxWindowDays?: number;
  postAnalytics?(
    integrationId: string,
    accessToken: string,
    postId: string,
    fromDate: number,
    clientInformation?: ClientInformation
  ): Promise<AnalyticsData[]>;
  changeNickname?(
    id: string,
    accessToken: string,
    name: string,
    integration?: Integration,
    clientInformation?: ClientInformation
  ): Promise<{ name: string }>;
  changeProfilePicture?(
    id: string,
    accessToken: string,
    url: string
  ): Promise<{ url: string }>;
  missing?(
    id: string,
    accessToken: string
  ): Promise<{ id: string; url: string }[]>;
  listPublishedPosts?(
    id: string,
    accessToken: string,
    since: Date,
    limit: number,
    integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<SocialPublishedPost[]>;
}

export interface AnalyticsData {
  label: string;
  data: Array<{ total: string; date: string }>;
  percentageChange?: number;
}

/**
 * Channel analytics result. Kept as an array so existing consumers keep
 * iterating it, with optional metadata marking a fetch that stopped at a
 * pagination cap before exhausting the requested window. Callers must not
 * persist an incomplete result (its unread days would be zero/no data) or
 * advance a backfill past it.
 */
export type AnalyticsDataList = AnalyticsData[] & {
  complete?: boolean;
  incompleteReason?: string;
};

export function incompleteAnalytics(
  reason: string,
  data: AnalyticsData[] = []
): AnalyticsDataList {
  return Object.assign(data, {
    complete: false,
    incompleteReason: reason,
  });
}

export function isAnalyticsIncomplete(
  result: AnalyticsDataList | null | undefined
): boolean {
  return result?.complete === false;
}

export interface AnalyticsWindowOptions {
  /**
   * Shift the window backward from today by this many days. Providers that
   * support bounded windows use it to fetch an older slice of history;
   * providers that do not support it ignore the option.
   */
  offsetDays?: number;
}

export type GenerateAuthUrlResponse = {
  url: string;
  codeVerifier: string;
  state: string;
};

export type AuthTokenDetails = {
  id: string;
  /**
   * The platform-level identity the provider knows this user by when it
   * differs from `id` — Instagram Login's app-scoped user id (`/me.id`) vs the
   * professional account id (`/me.user_id`) that API calls need. Persisted as
   * `Integration.rootInternalId`; Meta's deauthorize / data-deletion callbacks
   * carry the app-scoped id, so this is what they are matched against.
   */
  rootId?: string;
  name: string;
  error?: string;
  accessToken: string; // The obtained access token
  refreshToken?: string; // The refresh token, if applicable
  expiresIn?: number; // The duration in seconds for which the access token is valid
  picture?: string;
  username: string;
  additionalSettings?: {
    title: string;
    description: string;
    type: 'checkbox' | 'text' | 'textarea';
    value: any;
    regex?: string;
  }[];
};

export type DeletePostDetails = {
  id: string;
  releaseId: string;
  parentReleaseId?: string;
  rootReleaseId?: string;
  settings?: any;
  releaseURL?: string | null;
};

export type DeletePostResult = {
  status: 'deleted' | 'already_deleted';
};

export interface ISocialMediaIntegration {
  post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<PostResponse[]>; // Schedules a new post

  deletePost?(
    id: string,
    accessToken: string,
    postDetails: DeletePostDetails,
    integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<DeletePostResult>;

  comment?(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<PostResponse[]>; // Schedules a new post
}

export type PostRelease = {
  postId: string; // The ID of one platform object created by this publish
  releaseURL?: string | null; // The URL of that platform object, when known
};

/**
 * The provider accepted the publish but could not confirm the resulting
 * platform post id. The post may already be live, so callers must not treat it
 * as a definite failure (which invites a duplicate-posting retry); they route
 * it to the neutral "publish outcome unknown, verify the channel" path.
 */
export const SOCIAL_POST_STATUS_OUTCOME_UNKNOWN = 'outcome_unknown';

export type PostResponse = {
  id: string; // The db internal id of the post
  postId: string; // The ID of the scheduled post returned by the platform
  releaseURL: string; // The URL of the post on the platform
  status: string; // e.g. 'completed', or SOCIAL_POST_STATUS_OUTCOME_UNKNOWN
  error?: string; // Provider rejection reason when status is a failure, or look-up detail for outcome_unknown
  settings?: Record<string, any>; // Provider-resolved settings to persist with the post
  /**
   * Every other platform object created by this publish, when one local post
   * fans out to multiple remote objects (e.g. a multi-media Facebook or
   * Instagram story). `postId`/`releaseURL` describe the final/primary object.
   */
  additionalReleases?: PostRelease[];
};

export type PostDetails<T = any> = {
  id: string;
  message: string;
  settings: T;
  media?: MediaContent[];
  poll?: PollDetails;
  firstComment?: string;
  /**
   * Stable publish time for this occurrence (ISO date string). Providers that
   * derive or sign an id from the payload (Nostr) must use this instead of the
   * wall clock, so an Inngest retry re-sends the same event instead of a new
   * one. Repeat occurrences carry their own time, distinct from the Post row's
   * original publishDate.
   */
  publishedAt?: string;
};

export type PollDetails = {
  options: string[]; // Array of poll options
  duration: number; // Duration in hours for which the poll will be active
};

export type MediaContent = {
  type: 'image' | 'video'; // Type of the media content
  path: string;
  /**
   * Publicly reachable URL for platforms that fetch the media themselves
   * (e.g. Lemmy's post thumbnail). Set by `PostsService.updateMedia()`; absent
   * when it falls back to the raw media list.
   */
  url?: string;
  alt?: string;
  thumbnail?: string;
  thumbnailTimestamp?: number;
};

export interface ISocialMediaComments {
  commentsCapabilities?: {
    read: boolean;
    reply: boolean;
    like: boolean;
    /**
     * How many days of comment history the read API can return, counted back
     * from now (X's Recent Search, for example, only covers the last seven
     * days). When set, a conversation older than the window can never be
     * fully enumerated, so a successful response — including an empty or
     * short one — is not a complete snapshot and must not drive deletion
     * reconciliation. Omit for APIs that expose the full conversation.
     */
    readWindowDays?: number;
    /**
     * Whether a successful fetch is an authoritative full list of the post's
     * comments, so missing ids mean the comments were deleted on-platform.
     * Defaults to true. Queue-backed sources (Telegram `getUpdates`) set this
     * to false: an empty queue is "no new items", not "every comment is gone".
     */
    reconcileDeletions?: boolean;
  };

  // An empty list is authoritative only after a successful response. Fetch,
  // authentication, parsing, and malformed-response failures must throw so the
  // caller never reconciles stored comments against a failed fetch. A provider
  // that can only return a partial thread (pagination/depth/request budget)
  // sets `complete: false` so the caller skips deletion reconciliation.
  fetchComments?(
    id: string,
    accessToken: string,
    postId: string,
    cursor: string | undefined,
    integration: Integration,
    clientInformation?: ClientInformation,
    postSettings?: Record<string, any>
  ): Promise<{ comments: SocialCommentDTO[]; nextCursor?: string; complete?: boolean }>;

  /**
   * Queue-backed comment source (Telegram Bot API `getUpdates`). Reads pending
   * updates for the bot once and returns every comment with the post it replies
   * to. The caller persists the comments first and stores `nextCursor` after, so
   * the platform cursor only advances once nothing can be lost.
   */
  fetchCommentUpdates?(
    id: string,
    accessToken: string,
    integration: Integration,
    cursor: string | undefined,
    clientInformation?: ClientInformation
  ): Promise<SocialCommentUpdatesResult>;

  /**
   * Creates a top-level comment on the post itself. Providers whose API uses a
   * different endpoint or payload for root comments than for replies implement
   * this instead of passing the post id as a reply parent.
   */
  createComment?(
    id: string,
    accessToken: string,
    postId: string,
    message: string,
    integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<SocialCommentDTO | SocialCommentDTO[]>;

  replyToComment?(
    id: string,
    accessToken: string,
    postId: string,
    parentCommentId: string,
    message: string,
    integration: Integration,
    clientInformation?: ClientInformation,
    postSettings?: Record<string, any>,
    replyContext?: SocialCommentReplyContext
  ): Promise<SocialCommentDTO>;

  likeComment?(
    id: string,
    accessToken: string,
    postId: string,
    commentId: string,
    like: boolean,
    integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<{ liked: boolean; likeCount?: number }>;
}

export type FetchPageInformationResult = {
  id: string;
  name: string;
  access_token: string;
  picture: string;
  username: string;
};

/**
 * One credential the per-tenant "Add channel" config form must collect.
 * `clientId` / `clientSecret` map onto the existing saved-data DTO fields;
 * any other key is persisted (only when non-empty) inside the org config's
 * encrypted `additionalConfig` JSON under the same key (e.g. `configId`).
 * Lets a provider speak its own terminology ("API Key (Consumer Key)")
 * instead of the generic "Client ID" labels.
 */
export interface ChannelCredentialField {
  key: 'clientId' | 'clientSecret' | (string & {}); // see docblock above
  label: string; // provider terminology, e.g. 'API Key (Consumer Key)'
  placeholder?: string;
  help?: string; // where to find it in the provider portal
  secret?: boolean; // render as password input
  optional?: boolean; // empty value is accepted and not persisted
}

/**
 * Beginner-friendly setup metadata for the per-tenant channel config form.
 * Purely presentational: the saved-data contract (POST/PUT /channels/config)
 * is unchanged. The backend catalog attaches this as `setup` and computes the
 * default `callbackUrl` itself — descriptors must NOT hardcode the URL.
 */
export interface ChannelSetupDescriptor {
  // oauth1/oauth2: BYO developer app + callback registration. token: a single
  // user-issued credential (bot token, PAT) stored on the org config's clientId —
  // no callback is involved, so the callback block is hidden for these.
  // direct: no developer app at all — the channel connects with account
  // credentials in the composer connect flow (customFields); the config form
  // shows guidance only (no credential inputs, no callback).
  authType: 'oauth1' | 'oauth2' | 'token' | 'direct';
  credentialFields: ChannelCredentialField[]; // ordered; defaults to the generic pair
  portalUrl?: string;
  portalLabel?: string;
  callbackInstructions?: string; // where to paste the callback in the portal (oauth only)
  setupSteps?: string[]; // 3-5 short numbered steps
}

export interface SocialProvider
  extends IAuthenticator,
    ISocialMediaIntegration,
    ISocialMediaComments {
  identifier: string;
  refreshWait?: boolean;
  convertToJPEG?: boolean;
  stripLinks?: () => boolean;
  refreshCron?: boolean;
  dto?: any;
  maxConcurrentJob: number;
  maxLength: (additionalSettings?: any) => number;
  checkValidity(
    posts: Array<{ path: string; thumbnail?: string }[]>,
    settings: any,
    additionalSettings: any[]
  ): Promise<string | true>;
  isWeb3?: boolean;
  isChromeExtension?: boolean;
  // The web3/agent connect flow hands the parent a secret callback code (e.g.
  // Moltbook's agent API key or Warpcast's Neynar signer payload). When true the
  // frontend stages that code through POST /integrations/social/<id>/credentials
  // instead of putting it in the callback URL. Providers whose connect code is
  // not a secret (e.g. Telegram's chat id) leave this unset.
  usesStagedConnectCode?: boolean;
  extensionCookies?: { name: string; domain: string }[];
  editor: 'none' | 'normal' | 'markdown' | 'html';
  customFields?: () => Promise<
    {
      key: string;
      label: string;
      defaultValue?: string;
      validation: string;
      type: 'text' | 'password';
    }[]
  >;
  name: string;
  toolTip?: string;
  setupDescriptor?: ChannelSetupDescriptor;
  oneTimeToken?: boolean;
  isBetweenSteps: boolean;
  scopes: string[];
  externalUrl?: (
    url: string
  ) => Promise<{ client_id: string; client_secret: string }>;
  mention?: (
    token: string,
    data: { query: string },
    id: string,
    integration: Integration,
    clientInformation?: ClientInformation
  ) => Promise<
    | { id: string; label: string; image: string; doNotCache?: boolean }[]
    | { none: true }
  >;
  mentionFormat?(idOrHandle: string, name: string): string;
  fetchPageInformation?(
    accessToken: string,
    data: any
  ): Promise<FetchPageInformationResult>;
}
