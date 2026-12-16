import {
  AuthTokenDetails,
  ChannelSetupDescriptor,
  DeletePostDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@postmill-ai/provider-kernel';
import { makeId, makeOauthState } from '@postmill-ai/provider-kernel';
import {
  BadBody,
  SocialAbstract,
  SocialRateLimitError,
  ValidityMedia,
} from '@postmill-ai/provider-kernel';
import dayjs from 'dayjs';
import { Integration } from '@prisma/client';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { LemmySettingsDto } from '@postmill-ai/provider-kernel';
import { Tool } from '@postmill-ai/provider-kernel';
import { safeFetch, runSocialDelete, splitReleaseIds } from '@postmill-ai/provider-kernel';
import { Logger } from '@nestjs/common';
import net from 'node:net';

import { metadata as providerMetadata } from './metadata';

// Lemmy's `custom_thumbnail` takes the URL of the post's cover picture, so an
// attached image is the only media it can render there.
const IMAGE_FILE = /\.(png|jpe?g|gif|webp|avif)$/i;

// S-11: validate callback service URL before interpolating it into API calls.
function validateLemmyService(value: unknown): { ok: true; base: string } | { ok: false; error: string } {
  if (typeof value !== 'string' || !value.trim()) {
    return { ok: false, error: 'Invalid service URL' };
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: 'Invalid service URL' };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, error: 'Service URL must use HTTPS' };
  }
  const hostname = url.hostname.toLowerCase();
  if (!hostname || hostname === 'localhost') {
    return { ok: false, error: 'Invalid hostname' };
  }
  // Reject literal private/loopback IPs. Public hostnames are still protected by
  // the SSRF dispatcher at connect time.
  if (net.isIP(hostname)) {
    return { ok: false, error: 'IP addresses are not allowed' };
  }
  const base = url.toString().replace(/\/$/, '');
  return { ok: true, base };
}

function assertLemmyBody(body: unknown): { service: string; identifier: string; password: string } {
  if (!body || typeof body !== 'object') {
    throw new Error('Invalid credentials');
  }
  const record = body as Record<string, unknown>;
  if (
    typeof record.service !== 'string' ||
    typeof record.identifier !== 'string' ||
    typeof record.password !== 'string' ||
    !record.service.trim() ||
    !record.identifier.trim() ||
    !record.password.trim()
  ) {
    throw new Error('Invalid credentials');
  }
  const validation = validateLemmyService(record.service);
  if ('error' in validation) {
    throw new Error(validation.error);
  }
  return {
    service: validation.base,
    identifier: record.identifier,
    password: record.password,
  };
}

function parseLemmyCallback(token: string): { service: string; identifier: string; password: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(token, 'base64').toString());
  } catch {
    throw new Error('Invalid credentials');
  }
  return assertLemmyBody(parsed);
}
export class LemmyProvider extends SocialAbstract implements SocialProvider {
  private readonly logger = new Logger(LemmyProvider.name);
  override maxConcurrentJob = 3; // Lemmy instances typically have moderate limits
  identifier = 'lemmy';
  name = 'Lemmy';
  isBetweenSteps = false;
  scopes = [] as string[];
  editor = 'normal' as const;

  // Instance + account channel: no developer app, no callback — the channel
  // connects with the instance URL + username/password in the composer connect
  // flow (customFields); the config form shows guidance only.
  override setupDescriptor: ChannelSetupDescriptor = {
    authType: 'direct',
    credentialFields: [],
    setupSteps: [
      'Make sure you have an account on a Lemmy instance (e.g. lemmy.world).',
      'Back here, open Create new → New Channel and pick Lemmy.',
      'Enter your instance URL as the Service, and your Lemmy username as the Identifier and your account password as the Password, then click Connect.',
    ],
  };

  maxLength() {
    return 10000;
  }
  dto = LemmySettingsDto;

  override async checkValidity(
    items: Array<ValidityMedia[]>
  ): Promise<string | true> {
    const [firstItems] = items ?? [];
    if (!firstItems?.length) {
      return true;
    }
    // Lemmy uses the first attachment as the post's cover picture
    // (`custom_thumbnail`), so it must be an image. Strip a remote URL's
    // query/hash before matching the filename extension.
    const file = (firstItems[0]?.path ?? '').split(/[?#]/)[0];
    if (!IMAGE_FILE.test(file)) {
      return 'You can set only one picture for a cover';
    }
    return true;
  }

  async customFields() {
    return [
      {
        key: 'service',
        label: 'Service',
        defaultValue: 'https://lemmy.world',
        validation: `/^https?:\\/\\/(www\\.)?[-a-zA-Z0-9@:%._\\+~#=]{1,256}\\.[a-zA-Z0-9()]{1,63}\\b([-a-zA-Z0-9()@:%_\\+.~#?&//=]*)$/`,
        type: 'text' as const,
      },
      {
        key: 'identifier',
        label: 'Identifier',
        validation: `/^.{3,}$/`,
        type: 'text' as const,
      },
      {
        key: 'password',
        label: 'Password',
        validation: `/^.{3,}$/`,
        type: 'password' as const,
      },
    ];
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

  async generateAuthUrl() {
    const state = makeOauthState();
    return {
      url: state,
      codeVerifier: makeId(10),
      state,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    let body: { service: string; identifier: string; password: string };
    try {
      body = parseLemmyCallback(params.code);
    } catch (err) {
      this.logger.warn('Lemmy callback validation failed');
      return 'Invalid credentials';
    }

    const load = await safeFetch(body.service + '/api/v3/user/login', {
      body: JSON.stringify({
        username_or_email: body.identifier,
        password: body.password,
      }),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
    });

    if (load.status === 401) {
      return 'Invalid credentials';
    }

    const { jwt } = await load.json();

    try {
      const user = await (
        await safeFetch(body.service + `/api/v3/user?username=${body.identifier}`, {
          headers: {
            Authorization: `Bearer ${jwt}`,
          },
        })
      ).json();

      return {
        refreshToken: jwt!,
        expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
        accessToken: jwt!,
        id: String(user.person_view.person.id),
        name:
          user.person_view.person.display_name ||
          user.person_view.person.name ||
          '',
        picture: user?.person_view?.person?.avatar || '',
        username: body.identifier || '',
      };
    } catch (e) {
      this.logger.warn('Lemmy authentication failed');
      return 'Invalid credentials';
    }
  }

  private async getJwtAndService(integration: Integration): Promise<{ jwt: string; service: string }> {
    const stored = JSON.parse(
      AuthService.fixedDecryption(integration.customInstanceDetails!)
    );
    const body = assertLemmyBody(stored);

    const { jwt } = await (
      await safeFetch(body.service + '/api/v3/user/login', {
        body: JSON.stringify({
          username_or_email: body.identifier,
          password: body.password,
        }),
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
      })
    ).json();

    return { jwt, service: body.service };
  }

  async deletePost(
    _id: string,
    _accessToken: string,
    postDetails: DeletePostDetails,
    integration: Integration
  ) {
    const { jwt, service } = await this.getJwtAndService(integration);
    let alreadyDeleted = true;
    for (const releaseId of splitReleaseIds(postDetails.releaseId)) {
      const result = await runSocialDelete(() =>
        this.fetch(`${service}/api/v3/${postDetails.parentReleaseId ? 'comment' : 'post'}/delete`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${jwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            [postDetails.parentReleaseId ? 'comment_id' : 'post_id']: Number(releaseId),
            deleted: true,
          }),
        })
      );
      if (result.status === 'deleted') alreadyDeleted = false;
    }
    return { status: alreadyDeleted ? 'already_deleted' as const : 'deleted' as const };
  }

  /**
   * Lemmy returns non-2xx responses as ordinary JSON (safeFetch does not throw),
   * and the old code destructured them into a retriable TypeError. Map them to
   * explicit outcomes: throttles/5xx stay retriable so the first write can be
   * retried safely, while a permanent rejection is non-retriable.
   */
  private lemmyWriteError(status: number, body: any, action: string): Error {
    const detail =
      typeof body?.error === 'string'
        ? body.error
        : typeof body?.message === 'string'
          ? body.message
          : '';
    const message = detail ? `${action}: ${detail}` : action;
    // Lemmy's own rate limiter answers with HTTP 400 and
    // `{ error: 'rate_limit_error' }`; treat it as a throttle so a rejection
    // before the first write stays retriable.
    if (status === 429 || status >= 500 || body?.error === 'rate_limit_error') {
      return new SocialRateLimitError(
        this.identifier,
        status === 400 ? 429 : status,
        message
      );
    }
    return new BadBody(
      this.identifier,
      JSON.stringify(body ?? {}),
      '{}',
      message,
      status || undefined
    );
  }

  private async lemmyWrite<T>(
    url: string,
    init: any,
    action: string
  ): Promise<T> {
    const response = await safeFetch(url, init);
    const body = await response.json().catch(() => null);
    if (response.ok === false || response.status >= 300 || !body) {
      throw this.lemmyWriteError(response.status, body, action);
    }
    return body as T;
  }

  private publishedPostView(body: any) {
    const postView = body?.post_view;
    if (postView?.post?.id == null) {
      throw new BadBody(
        this.identifier,
        JSON.stringify(body ?? {}),
        '{}',
        'Lemmy did not return a published post',
        200
      );
    }
    return postView;
  }

  private publishedCommentView(body: any) {
    const commentView = body?.comment_view;
    if (commentView?.comment?.id == null) {
      throw new BadBody(
        this.identifier,
        JSON.stringify(body ?? {}),
        '{}',
        'Lemmy did not return a published comment',
        200
      );
    }
    return commentView;
  }

  private customThumbnail(
    media: PostDetails<LemmySettingsDto>['media']
  ): { custom_thumbnail?: string } {
    // Lemmy fetches the cover itself, so it needs a publicly reachable URL,
    // never a server-local storage path.
    const thumbnail = media?.[0]?.url ?? media?.[0]?.path;
    return thumbnail && /^https?:\/\//i.test(thumbnail)
      ? { custom_thumbnail: thumbnail }
      : {};
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<LemmySettingsDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const { jwt, service } = await this.getJwtAndService(integration);

    const valueArray: PostResponse[] = [];

    let published = false;
    for (const lemmy of firstPost.settings.subreddit) {
      const create = async () =>
        this.publishedPostView(
          await this.lemmyWrite(
            service + '/api/v3/post',
            {
              body: JSON.stringify({
                community_id: +lemmy.value.id,
                name: lemmy.value.title,
                body: firstPost.message,
                ...(lemmy.value.url
                  ? {
                      url:
                        lemmy.value.url.indexOf('http') === -1
                          ? `https://${lemmy.value.url}`
                          : lemmy.value.url,
                    }
                  : {}),
                ...this.customThumbnail(firstPost.media),
                nsfw: false,
              }),
              method: 'POST',
              headers: {
                Authorization: `Bearer ${jwt}`,
                'Content-Type': 'application/json',
              },
            },
            'Lemmy rejected the post'
          )
        );

      // Only the first community may surface a retriable failure: once a post
      // is live, retrying the step would post it to the earlier communities again.
      const post_view = published
        ? await this.fetchAfterWrite(create)
        : await create();
      published = true;

      valueArray.push({
        postId: post_view.post.id,
        releaseURL: service + '/post/' + post_view.post.id,
        id: firstPost.id,
        status: 'published',
      });
    }

    return [
      {
        id: firstPost.id,
        postId: valueArray.map((p) => String(p.postId)).join(','),
        releaseURL: valueArray.map((p) => p.releaseURL).join(','),
        status: 'published',
      },
    ];
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails<LemmySettingsDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [commentPost] = postDetails;
    const { jwt, service } = await this.getJwtAndService(integration);

    // postId can be comma-separated if posted to multiple communities
    const postIds = splitReleaseIds(postId);
    // Thread follow-ups reply to the previous comment. A multi-community post
    // stores both lists in the same order, so pair them by index; if they don't
    // line up, fall back to a top-level comment on each post.
    const lastCommentIds = lastCommentId ? splitReleaseIds(lastCommentId) : [];
    const pairLastComments = lastCommentIds.length === postIds.length;
    const valueArray: PostResponse[] = [];

    let published = false;
    for (const [index, singlePostId] of postIds.entries()) {
      const previousCommentId = pairLastComments
        ? lastCommentIds[index]
        : undefined;
      const create = async () =>
        this.publishedCommentView(
          await this.lemmyWrite(
            service + '/api/v3/comment',
            {
              body: JSON.stringify({
                post_id: +singlePostId,
                ...(previousCommentId
                  ? { parent_id: +previousCommentId }
                  : {}),
                content: commentPost.message,
              }),
              method: 'POST',
              headers: {
                Authorization: `Bearer ${jwt}`,
                'Content-Type': 'application/json',
              },
            },
            'Lemmy rejected the comment'
          )
        );

      // Only the first comment may surface a retriable failure: once a comment
      // is live, retrying the step would comment on the earlier posts again.
      const comment_view = published
        ? await this.fetchAfterWrite(create)
        : await create();
      published = true;

      valueArray.push({
        postId: String(comment_view.comment.id),
        releaseURL: service + '/comment/' + comment_view.comment.id,
        id: commentPost.id,
        status: 'published',
      });
    }

    return [
      {
        id: commentPost.id,
        postId: valueArray.map((p) => p.postId).join(','),
        releaseURL: valueArray.map((p) => p.releaseURL).join(','),
        status: 'published',
      },
    ];
  }

  @Tool({
    description: 'Search for Lemmy communities by keyword',
    dataSchema: [
      {
        key: 'word',
        type: 'string',
        description: 'Keyword to search for',
      },
    ],
  })
  async subreddits(
    accessToken: string,
    data: any,
    id: string,
    integration: Integration
  ) {
    const { jwt, service } = await this.getJwtAndService(integration);

    const { communities } = await (
      await safeFetch(
        service + `/api/v3/search?type_=Communities&sort=Active&q=${data.word}`,
        {
          headers: {
            Authorization: `Bearer ${jwt}`,
          },
        }
      )
    ).json();

    return communities.map((p: any) => ({
      title: p.community.title,
      name: p.community.title,
      id: p.community.id,
    }));
  }
}

// ---- provider-kernel module (relocated step 7.5.1) ----
import {
  ProviderModule as __ProviderModule,
  SocialProviderKernelAdapter as __Bridge,
  PROVIDER_CAPABILITIES as __CAPS,
} from '@postmill-ai/provider-kernel';

const __adapter = new LemmyProvider();

export const lemmySocialModule: __ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'social',
    providerId: __adapter.identifier,
    version: 'v1',
    displayName: __adapter.name,
    status: 'active',
    credentialFields: [],
    capabilities: (__CAPS as any)[__adapter.identifier] || {},
  },
  create: (ctx) => new __Bridge(__adapter, ctx),
};
