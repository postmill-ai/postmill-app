import { Integration } from '@prisma/client';

export interface SocialClientInformation {
  client_id: string;
  client_secret: string;
  instanceUrl: string;
  token?: string;
  // Meta "Facebook Login for Business" configuration id (see ClientInformation).
  configId?: string;
}

export interface SocialAuthTokenDetails {
  id: string;
  name: string;
  error?: string;
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  picture?: string;
  username: string;
  additionalSettings?: {
    title: string;
    description: string;
    type: 'checkbox' | 'text' | 'textarea';
    value: any;
    regex?: string;
  }[];
}

export interface SocialGenerateAuthUrlResponse {
  url: string;
  codeVerifier: string;
  state: string;
}

export interface SocialAnalyticsData {
  label: string;
  data: Array<{ total: string; date: string }>;
  percentageChange?: number;
}

export type SocialAnalyticsDataList = SocialAnalyticsData[] & {
  complete?: boolean;
  incompleteReason?: string;
};

export interface SocialAnalyticsWindowOptions {
  offsetDays?: number;
}

export interface SocialMediaContent {
  type: 'image' | 'video';
  /** Local storage path or remote URL the adapter reads the media from. */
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
}

export interface SocialPublishedPost {
  id: string;
  url: string;
  text: string;
  publishedAt: string;
  media: SocialMediaContent[];
}

export interface SocialPollDetails {
  options: string[];
  duration: number;
}

export interface SocialPostDetails {
  id: string;
  message: string;
  settings: any;
  media?: SocialMediaContent[];
  poll?: SocialPollDetails;
  firstComment?: string;
}

export type SocialPostRelease = {
  postId: string;
  releaseURL?: string | null;
};

export interface SocialPostResponse {
  id: string;
  postId: string;
  releaseURL: string;
  status: string;
  settings?: Record<string, any>;
  additionalReleases?: SocialPostRelease[];
}

export interface SocialCommentAuthor {
  id: string;
  name: string;
  username?: string;
  picture?: string;
  profileUrl?: string;
}

export interface SocialCommentDTO {
  platformCommentId: string;
  parentPlatformCommentId?: string;
  author: SocialCommentAuthor;
  content: string;
  createdAt: string;
  likeCount?: number;
  replyCount?: number;
  likedByMe?: boolean;
  /**
   * Provider-asserted ownership. Set when the provider can prove the comment
   * was authored by the connected account even though the platform author id
   * is not `Integration.internalId` (Discord stores the guild id there while
   * its messages carry the bot's user id). Sync treats this as authoritative:
   * own comments are never counted as unread, classified, or webhooked.
   */
  isOwn?: boolean;
  raw?: any;
}

export interface SocialCommentsResult {
  comments: SocialCommentDTO[];
  nextCursor?: string;
  /**
   * Set to `false` when the provider could not cover the whole comment thread
   * (pagination, nesting depth, or request budget). The reconciler must then
   * keep every stored comment instead of treating omitted ones as deleted.
   * Omitted/`true` means the returned set is authoritative for deletion
   * reconciliation.
   */
  complete?: boolean;
}

/**
 * Context for threading a reply under an existing comment. Some platforms keep
 * comments in a different chat from the post (Telegram channel posts with a
 * linked discussion group), so the parent comment's stored raw payload is
 * forwarded for the provider to resolve the chat that owns the comment.
 */
export interface SocialCommentReplyContext {
  parentCommentRaw?: string;
}

/**
 * One item drained from a bot-wide update queue (Telegram Bot API `getUpdates`).
 * `chatPlatformId` scopes the item to the chat it came from: platform message
 * ids are only unique within a chat (Telegram message ids restart at 1 in every
 * chat), so a bare `postPlatformId` cannot identify a post on its own.
 * `postPlatformId` is the platform id of the post message the update replies to
 * — the post's `releaseId` — so the sync service can dispatch the comment to the
 * right post instead of the one it happened to be syncing.
 */
export interface SocialCommentUpdate {
  chatPlatformId: string;
  postPlatformId: string;
  comment: SocialCommentDTO;
}

export interface SocialCommentUpdatesResult {
  updates: SocialCommentUpdate[];
  nextCursor?: string;
}

/**
 * Comment sources that return a *queue* (one bot-wide stream) rather than an
 * authoritative per-post list. The caller drains the queue, persists every
 * returned comment, and only then stores `nextCursor`; that is the only safe
 * point to acknowledge the platform, because earlier items are gone for good.
 */
export interface SocialCommentsQueueIntegration {
  fetchCommentUpdates?(
    id: string,
    accessToken: string,
    integration: any,
    cursor: string | undefined,
    clientInformation?: SocialClientInformation
  ): Promise<SocialCommentUpdatesResult>;
}

export interface SocialMentionResult {
  id: string;
  label: string;
  image: string;
  doNotCache?: boolean;
}

export interface SocialPageInformationResult {
  id: string;
  name: string;
  access_token: string;
  picture: string;
  username: string;
}

export interface SocialAuthenticator {
  authenticate(params: { code: string; codeVerifier: string; refresh?: string }, clientInformation?: SocialClientInformation): Promise<SocialAuthTokenDetails | string>;
  refreshToken(refreshToken: string, clientInformation?: SocialClientInformation): Promise<SocialAuthTokenDetails>;
  reConnect?(id: string, requiredId: string, accessToken: string): Promise<Omit<SocialAuthTokenDetails, 'refreshToken' | 'expiresIn'>>;
  generateAuthUrl(clientInformation?: SocialClientInformation): Promise<SocialGenerateAuthUrlResponse>;
  analytics?(id: string, accessToken: string, date: number, clientInformation?: SocialClientInformation, options?: SocialAnalyticsWindowOptions): Promise<SocialAnalyticsDataList>;
  analyticsMaxWindowDays?: number;
  postAnalytics?(integrationId: string, accessToken: string, postId: string, fromDate: number, clientInformation?: SocialClientInformation): Promise<SocialAnalyticsData[]>;
  changeNickname?(
    id: string,
    accessToken: string,
    name: string,
    integration?: Integration,
    clientInformation?: SocialClientInformation
  ): Promise<{ name: string }>;
  changeProfilePicture?(id: string, accessToken: string, url: string): Promise<{ url: string }>;
  missing?(id: string, accessToken: string): Promise<{ id: string; url: string }[]>;
  listPublishedPosts?(id: string, accessToken: string, since: Date, limit: number, integration: any, clientInformation?: SocialClientInformation): Promise<SocialPublishedPost[]>;
}

export type SocialDeletePostDetails = {
  id: string;
  releaseId: string;
  parentReleaseId?: string;
  rootReleaseId?: string;
  settings?: any;
  releaseURL?: string | null;
};

export type SocialDeletePostResult = {
  status: 'deleted' | 'already_deleted';
};

export interface SocialMediaIntegration {
  post(id: string, accessToken: string, postDetails: SocialPostDetails[], integration: any, clientInformation?: SocialClientInformation): Promise<SocialPostResponse[]>;
  comment?(id: string, postId: string, lastCommentId: string | undefined, accessToken: string, postDetails: SocialPostDetails[], integration: any, clientInformation?: SocialClientInformation): Promise<SocialPostResponse[]>;
  deletePost?(id: string, accessToken: string, postDetails: SocialDeletePostDetails, integration: any, clientInformation?: SocialClientInformation): Promise<SocialDeletePostResult>;
}

export interface SocialCommentsIntegration extends SocialCommentsQueueIntegration {
  commentsCapabilities?: {
    read: boolean;
    reply: boolean;
    like: boolean;
    /**
     * Whether a successful fetch is an authoritative full list of the post's
     * comments, so missing ids mean the comments were deleted on-platform.
     * Defaults to true. Queue-backed sources (Telegram `getUpdates`) set this
     * to false: an empty queue is "no new items", not "every comment is gone".
     */
    reconcileDeletions?: boolean;
  };
  fetchComments?(id: string, accessToken: string, postId: string, cursor: string | undefined, integration: any, clientInformation?: SocialClientInformation, postSettings?: Record<string, any>): Promise<SocialCommentsResult>;
  createComment?(id: string, accessToken: string, postId: string, message: string, integration: any, clientInformation?: SocialClientInformation): Promise<SocialCommentDTO | SocialCommentDTO[]>;
  replyToComment?(id: string, accessToken: string, postId: string, parentCommentId: string, message: string, integration: any, clientInformation?: SocialClientInformation, postSettings?: Record<string, any>, replyContext?: SocialCommentReplyContext): Promise<SocialCommentDTO>;

  likeComment?(id: string, accessToken: string, postId: string, commentId: string, like: boolean, integration: any, clientInformation?: SocialClientInformation): Promise<{ liked: boolean; likeCount?: number }>;
}

export interface SocialCapability extends SocialAuthenticator, SocialMediaIntegration, SocialCommentsIntegration {
  identifier: string;
  name: string;
  toolTip?: string;
  editor: 'none' | 'normal' | 'markdown' | 'html';
  maxConcurrentJob: number;
  maxLength(additionalSettings?: any): number;
  checkValidity(posts: Array<{ path: string; thumbnail?: string }[]>, settings: any, additionalSettings: any[]): Promise<string | true>;
  scopes: string[];
  isWeb3?: boolean;
  isChromeExtension?: boolean;
  extensionCookies?: { name: string; domain: string }[];
  customFields?(): Promise<{ key: string; label: string; defaultValue?: string; validation: string; type: 'text' | 'password' }[]>;
  oneTimeToken?: boolean;
  isBetweenSteps: boolean;
  externalUrl?(url: string): Promise<{ client_id: string; client_secret: string }>;
  mention?(token: string, data: { query: string }, id: string, integration: any, clientInformation?: SocialClientInformation): Promise<SocialMentionResult[] | { none: true }>;
  mentionFormat?(idOrHandle: string, name: string): string;
  fetchPageInformation?(accessToken: string, data: any): Promise<SocialPageInformationResult>;
}
