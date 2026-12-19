import {
  AnalyticsData,
  AuthTokenDetails,
  ClientInformation,
  DeletePostDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '../social-provider';
import { SocialCommentDTO, SocialPublishedPost } from '../social';
import { makeId, makeOauthState } from '../social-make-id';
import {
  BadBody,
  isRefreshTokenError,
  SocialAbstract,
  SocialRateLimitError,
} from '../social-base';
import { normalizeExternalInstanceUrl } from '../social-external-url';
import dayjs from 'dayjs';
import { Integration } from '@prisma/client';
import { number, string } from 'yup';
import { htmlToText } from '@postmill-ai/helpers/utils/html.to.text';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { Logger } from '@nestjs/common';
import { safeFetch } from '../social-base';
import { runSocialDelete } from '../social-delete';

export class MastodonProvider extends SocialAbstract implements SocialProvider {
  private readonly logger = new Logger(MastodonProvider.name);
  override maxConcurrentJob = 5; // Mastodon instances typically have generous limits
  identifier = 'mastodon';
  name = 'Mastodon';
  isBetweenSteps = false;
  // Granular scopes: strict-scope servers (GoToSocial) enforce these
  // per-endpoint — read:accounts for follower analytics, write:favourites for
  // likeComment. Mastodon itself accepts the umbrella scopes, but the granular
  // set is the portable one.
  scopes = [
    'read:statuses',
    'read:accounts',
    'write:statuses',
    'write:favourites',
    'profile',
    'write:media',
  ];
  editor = 'normal' as const;

  override get commentsCapabilities() {
    return { read: true, reply: true, like: true };
  }
  maxLength() {
    return 500;
  }

  override handleErrors(
    body: string,
    status: number
  ):
    | { type: 'refresh-token' | 'bad-body' | 'retry'; value: string }
    | undefined {
    if (body.includes('Your login is currently disabled')) {
      return {
        type: 'refresh-token',
        value: 'Your login is currently disabled',
      };
    }

    return undefined;
  }

  async refreshToken(refreshToken: string): Promise<AuthTokenDetails> {
    return {
      refreshToken: '',
      expiresIn: 0,
      accessToken: '',
      id: '',
      name: '',
      picture: '',
      username: '',
    };
  }
  protected generateUrlDynamic(
    customUrl: string,
    state: string,
    clientId: string,
    url: string
  ) {
    return `${customUrl}/oauth/authorize?client_id=${clientId}&response_type=code&redirect_uri=${encodeURIComponent(
      `${url}/integrations/social/${this.identifier}`
    )}&scope=${this.scopes.join('+')}&state=${state}`;
  }

  // Dynamic client registration, implemented on the shared family base (not
  // the mastodon package subclass) because it is a Mastodon-API capability:
  // any Mastodon-API provider connecting to a user-chosen host needs the
  // identical POST /api/v1/apps flow. The user-supplied instance URL is
  // normalized (https, bare host) and the outbound call goes through the
  // kernel safeFetch port (SSRF-hardened, per-hop revalidation) — never bare
  // fetch. The IntegrationManager stashes the returned credentials plus the
  // instanceUrl in Redis (`external:<state>`) for the callback.
  async externalUrl(url: string): Promise<{ client_id: string; client_secret: string }> {
    const instanceUrl = normalizeExternalInstanceUrl(url);
    const frontendUrl = (
      process.env.FRONTEND_URL || 'http://localhost:5000'
    ).replace(/\/+$/, '');

    const response = await safeFetch(`${instanceUrl}/api/v1/apps`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Postmill',
        redirect_uris: `${frontendUrl}/integrations/social/${this.identifier}`,
        // Mastodon's /api/v1/apps wants the scope list space-separated (unlike
        // the authorize URL, which takes '+'-joined scopes).
        scopes: this.scopes.join(' '),
        website: frontendUrl,
      }),
    });

    if (!response.ok) {
      throw new Error(
        `Failed to register the Postmill app on ${instanceUrl} (HTTP ${response.status})`
      );
    }

    const data = (await response.json()) as {
      client_id?: string;
      client_secret?: string;
    };
    if (!data.client_id || !data.client_secret) {
      throw new Error(
        `Instance ${instanceUrl} did not return OAuth app credentials`
      );
    }

    return { client_id: data.client_id, client_secret: data.client_secret };
  }

  // Resolve the instance a connected channel actually lives on. Channels
  // connected through the dynamic externalUrl flow carry their instance (plus
  // the per-instance app credentials) encrypted on
  // Integration.customInstanceDetails; that stored value is authoritative —
  // org/env clientInformation and the mastodon.social default can belong to a
  // different host. Same decrypt-on-read pattern as bluesky/lemmy/pixelfed.
  protected resolveInstanceUrl(
    integration?: Integration,
    clientInformation?: ClientInformation
  ): string {
    if (integration?.customInstanceDetails) {
      try {
        const details = JSON.parse(
          AuthService.fixedDecryption(integration.customInstanceDetails)
        );
        if (details?.instanceUrl) {
          return details.instanceUrl;
        }
      } catch {
        // Not an externalUrl-shaped blob (or undecryptable) — fall through.
      }
    }
    return clientInformation?.instanceUrl || 'https://mastodon.social';
  }

  async generateAuthUrl(clientInformation?: ClientInformation) {
    const state = makeOauthState();
    const instanceUrl = clientInformation?.instanceUrl || 'https://mastodon.social';
    const clientId = clientInformation?.client_id || '';
    const url = this.generateUrlDynamic(
      instanceUrl,
      state,
      clientId,
      process.env.FRONTEND_URL || 'http://localhost:5000'
    );
    return {
      url,
      codeVerifier: makeId(10),
      state,
    };
  }

  protected async dynamicAuthenticate(
    clientId: string,
    clientSecret: string,
    url: string,
    code: string
  ) {
    const form = new FormData();
    form.append('client_id', clientId);
    form.append('client_secret', clientSecret);
    form.append('code', code);
    form.append('grant_type', 'authorization_code');
    form.append(
      'redirect_uri',
      `${process.env.FRONTEND_URL}/integrations/social/${this.identifier}`
    );
    form.append('scope', this.scopes.join(' '));

    const tokenInformation = await (
      await this.fetch(`${url}/oauth/token`, {
        method: 'POST',
        body: form,
      })
    ).json();

    const personalInformation = await (
      await this.fetch(`${url}/api/v1/accounts/verify_credentials`, {
        headers: {
          Authorization: `Bearer ${tokenInformation.access_token}`,
        },
      })
    ).json();

    return {
      id: personalInformation.id,
      name: personalInformation.display_name || personalInformation.acct,
      accessToken: tokenInformation.access_token,
      refreshToken: 'null',
      expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
      picture: personalInformation?.avatar || '',
      username: personalInformation.username,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }, clientInformation?: ClientInformation) {
    return this.dynamicAuthenticate(
      clientInformation?.client_id || '',
      clientInformation?.client_secret || '',
      clientInformation?.instanceUrl || 'https://mastodon.social',
      params.code
    );
  }

  async uploadFile(
    instanceUrl: string,
    fileUrl: string,
    accessToken: string,
    alt?: string
  ) {
    const form = new FormData();
    form.append('file', await safeFetch(fileUrl).then((r) => r.blob()));
    if (alt) {
      form.append('description', alt);
    }
    const media = await (
      await this.fetch(`${instanceUrl}/api/v1/media`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
        body: form,
      })
    ).json();
    return media.id;
  }

  async dynamicPost(
    id: string,
    accessToken: string,
    url: string,
    postDetails: PostDetails[]
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;

    const uploadFiles = await Promise.all(
      firstPost?.media?.map((media) =>
        this.uploadFile(url, media.path, accessToken, media.alt)
      ) || []
    );

    const form = new FormData();
    form.append('status', firstPost.message);
    form.append('visibility', 'public');
    if (uploadFiles.length) {
      for (const file of uploadFiles) {
        form.append('media_ids[]', file);
      }
    }

    const post = await (
      await this.fetch(`${url}/api/v1/statuses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
        body: form,
      })
    ).json();

    return [
      {
        id: firstPost.id,
        postId: post.id,
        releaseURL: `${url}/statuses/${post.id}`,
        status: 'completed',
      },
    ];
  }

  async deletePost(
    _id: string,
    accessToken: string,
    postDetails: DeletePostDetails,
    integration?: Integration,
    clientInformation?: ClientInformation
  ) {
    const instanceUrl = this.resolveInstanceUrl(integration, clientInformation);
    return runSocialDelete(() =>
      this.fetch(
        `${instanceUrl}/api/v1/statuses/${encodeURIComponent(postDetails.releaseId)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${accessToken}` },
        },
        this.identifier
      )
    );
  }

  async dynamicComment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    url: string,
    postDetails: PostDetails[]
  ): Promise<PostResponse[]> {
    const [commentPost] = postDetails;
    const replyToId = lastCommentId || postId;

    const uploadFiles = await Promise.all(
      commentPost?.media?.map((media) =>
        this.uploadFile(url, media.path, accessToken, media.alt)
      ) || []
    );

    const form = new FormData();
    form.append('status', commentPost.message);
    form.append('visibility', 'public');
    form.append('in_reply_to_id', replyToId);
    if (uploadFiles.length) {
      for (const file of uploadFiles) {
        form.append('media_ids[]', file);
      }
    }

    const post = await (
      await this.fetch(`${url}/api/v1/statuses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
        body: form,
      })
    ).json();

    return [
      {
        id: commentPost.id,
        postId: post.id,
        releaseURL: `${url}/statuses/${post.id}`,
        status: 'completed',
      },
    ];
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration?: Integration,
    clientInformation?: ClientInformation
  ): Promise<PostResponse[]> {
    const instanceUrl = this.resolveInstanceUrl(integration, clientInformation);
    return this.dynamicPost(
      id,
      accessToken,
      instanceUrl,
      postDetails
    );
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<PostResponse[]> {
    const instanceUrl = this.resolveInstanceUrl(integration, clientInformation);
    return this.dynamicComment(
      id,
      postId,
      lastCommentId,
      accessToken,
      instanceUrl,
      postDetails
    );
  }

  async fetchComments(
    id: string,
    accessToken: string,
    postId: string,
    _cursor: string | undefined,
    integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<{ comments: SocialCommentDTO[]; nextCursor?: string }> {
    try {
      const instanceUrl = this.resolveInstanceUrl(integration, clientInformation);

      const context = await (
        await this.fetch(`${instanceUrl}/api/v1/statuses/${postId}/context`, {
          headers: { Authorization: `Bearer ${accessToken}` },
        })
      ).json() as { ancestors: any[]; descendants: any[]; error?: unknown };

      // An empty list is authoritative for comment reconciliation, so only a
      // real descendants array may produce one. A 2xx error envelope or a body
      // without `descendants` must throw, otherwise the sync treats it as proof
      // that every stored comment was deleted (agents/providers/social.md §7).
      if (!Array.isArray(context?.descendants)) {
        const detail = typeof context?.error === 'string' && context.error.trim();
        throw new BadBody(
          this.identifier,
          JSON.stringify(context),
          '{}',
          detail || 'Mastodon comment fetch returned a malformed response'
        );
      }

      const comments: SocialCommentDTO[] = context.descendants.map((s: any) => ({
        platformCommentId: s.id,
        // A direct reply to the post carries the post's id as in_reply_to_id;
        // that is top-level, not a child of a comment.
        parentPlatformCommentId:
          s.in_reply_to_id && s.in_reply_to_id !== postId ? s.in_reply_to_id : undefined,
        author: {
          id: s.account?.id || '',
          name: s.account?.display_name || s.account?.acct || '',
          username: s.account?.acct || s.account?.username,
          picture: s.account?.avatar,
          profileUrl: s.account?.url,
        },
        content: htmlToText(s.content),
        createdAt: s.created_at,
        likeCount: s.favourites_count,
        replyCount: s.replies_count,
        likedByMe: !!s.favourited,
        raw: s,
      }));

      return { comments, nextCursor: undefined };
    } catch (err) {
      throw err;
    }
  }

  async replyToComment(
    id: string,
    accessToken: string,
    _postId: string,
    parentCommentId: string,
    message: string,
    integration: Integration,
    clientInformation?: ClientInformation
  ) {
    const instanceUrl = this.resolveInstanceUrl(integration, clientInformation);
    const providerName = this.name || 'Mastodon';
    const ambiguousMessage =
      `${providerName} did not confirm whether the reply was posted. Check the post on ${providerName} before trying again to avoid posting a duplicate.`;

    const form = new FormData();
    form.append('status', message);
    form.append('in_reply_to_id', parentCommentId);

    let response: Response;
    try {
      response = await this.fetch(`${instanceUrl}/api/v1/statuses`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}` },
        body: form,
      });
    } catch (err) {
      this.logger.error(`${this.name || 'Mastodon'} replyToComment error: ${(err as Error)?.message || String(err)}`);
      if (
        isRefreshTokenError(err) ||
        err instanceof SocialRateLimitError
      ) {
        throw err;
      }
      if (err instanceof Error && err.name === 'BadBodyError') {
        const status = (err as { status?: unknown }).status;
        if (typeof status === 'number' && status >= 500) {
          throw new BadBody(this.identifier, '{}', '{}', ambiguousMessage, status);
        }
        // A definite rejection (4xx) or a pre-dispatch failure did not create
        // the status, so keep the provider's own failure intact.
        throw err;
      }
      throw new BadBody(this.identifier, '{}', '{}', ambiguousMessage);
    }

    let payload: any;
    try {
      payload = await response.json();
    } catch {
      throw new BadBody(this.identifier, '{}', '{}', ambiguousMessage);
    }

    const replyId = typeof payload?.id === 'string' ? payload.id.trim() : '';
    if (!replyId) {
      throw new BadBody(this.identifier, '{}', '{}', ambiguousMessage);
    }

    return {
      platformCommentId: replyId,
      parentPlatformCommentId: payload.in_reply_to_id || undefined,
      author: {
        id: payload.account?.id || '',
        name: payload.account?.display_name || payload.account?.acct || '',
        username: payload.account?.acct || payload.account?.username,
        picture: payload.account?.avatar,
        profileUrl: payload.account?.url,
      },
      content: htmlToText(payload.content) || message,
      createdAt: payload.created_at,
    };
  }

  async likeComment(
    id: string,
    accessToken: string,
    _postId: string,
    commentId: string,
    like: boolean,
    integration: Integration,
    clientInformation?: ClientInformation
  ) {
    const instanceUrl = this.resolveInstanceUrl(integration, clientInformation);
    const endpoint = like ? 'favourite' : 'unfavourite';

    try {
      const response = await (
        await this.fetch(`${instanceUrl}/api/v1/statuses/${commentId}/${endpoint}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}` },
        })
      ).json() as any;

      return { liked: like, likeCount: response.favourites_count };
    } catch (err: any) {
      // Surface the failure so the caller (service → UI) can revert the
      // optimistic toggle and tell the user, rather than reporting a fake state.
      this.logger.error(`Mastodon likeComment error: ${err?.message || String(err)}`);
      throw err;
    }
  }

  async listPublishedPosts(
    id: string,
    accessToken: string,
    since: Date,
    limit: number,
    integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<SocialPublishedPost[]> {
    const instanceUrl = this.resolveInstanceUrl(integration, clientInformation);
    const statuses: any[] = [];
    let maxId: string | undefined;

    while (statuses.length < limit) {
      const pageLimit = Math.min(40, limit - statuses.length);
      const params = new URLSearchParams({
        limit: String(pageLimit),
        exclude_replies: 'true',
        exclude_reblogs: 'true',
        ...(maxId ? { max_id: maxId } : {}),
      });
      const page = await (
        await this.fetch(`${instanceUrl}/api/v1/accounts/${encodeURIComponent(id)}/statuses?${params}`, {
          headers: { Authorization: `Bearer ${accessToken}` },
        })
      ).json() as any[];
      if (!Array.isArray(page) || page.length === 0) break;
      statuses.push(...page);
      maxId = page[page.length - 1]?.id;
      if (page.length < pageLimit || !maxId) break;
      if (dayjs(page[page.length - 1]?.created_at).isBefore(dayjs(since))) break;
    }

    return statuses
      .filter((status) => {
        const publishedAt = dayjs(status.created_at);
        return (
          status.id &&
          status.url &&
          !status.reblog &&
          !status.in_reply_to_id &&
          publishedAt.isValid() &&
          !publishedAt.isBefore(dayjs(since))
        );
      })
      .slice(0, limit)
      .map((status) => ({
        id: status.id,
        url: status.url,
        text: htmlToText(status.content || ''),
        publishedAt: dayjs(status.created_at).toISOString(),
        media: (status.media_attachments || [])
          .filter((item: any) => ['image', 'video', 'gifv'].includes(item.type))
          .map((item: any) => ({
            type: item.type === 'image' ? ('image' as const) : ('video' as const),
            path: item.remote_url || item.url,
            alt: item.description || undefined,
            thumbnail: item.type === 'image' ? undefined : item.preview_url || undefined,
          }))
          .filter((item: any) => item.path),
      }));
  }

  async analytics(
    id: string,
    accessToken: string,
    date: number,
    clientInformation?: ClientInformation
  ): Promise<AnalyticsData[]> {
    try {
      const instanceUrl =
        clientInformation?.instanceUrl || 'https://mastodon.social';
      const account = (await (
        await this.fetch(`${instanceUrl}/api/v1/accounts/${id}`, {
          headers: { Authorization: `Bearer ${accessToken}` },
        })
      ).json()) as any;

      const followers = account?.followers_count;
      if (followers === undefined || followers === null) {
        return [];
      }
      return [
        {
          label: 'Followers',
          data: [
            { total: String(followers), date: dayjs().format('YYYY-MM-DD') },
          ],
        },
      ];
    } catch (err) {
      this.logger.warn(`Mastodon analytics failed: ${(err as Error)?.message}`);
      return [];
    }
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number,
    clientInformation?: ClientInformation
  ): Promise<AnalyticsData[]> {
    try {
      const instanceUrl =
        clientInformation?.instanceUrl || 'https://mastodon.social';
      const status = (await (
        await this.fetch(`${instanceUrl}/api/v1/statuses/${postId}`, {
          headers: { Authorization: `Bearer ${accessToken}` },
        })
      ).json()) as any;

      const today = dayjs().format('YYYY-MM-DD');
      const result: AnalyticsData[] = [];
      const push = (label: string, value: unknown) => {
        if (value !== undefined && value !== null) {
          result.push({ label, data: [{ total: String(value), date: today }] });
        }
      };

      push('Favourites', status?.favourites_count);
      push('Reblogs', status?.reblogs_count);
      push('Replies', status?.replies_count);

      return result;
    } catch (err) {
      this.logger.warn(`Mastodon postAnalytics failed: ${(err as Error)?.message}`);
      return [];
    }
  }
}
