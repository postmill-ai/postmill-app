import {
  AnalyticsData,
  AuthTokenDetails,
  ChannelSetupDescriptor,
  ClientInformation,
  DeletePostDetails,
  PostDetails,
  PostResponse,
  SocialCommentDTO,
  SocialProvider,
} from '@postmill-ai/provider-kernel';
import { makeId, makeOauthState } from '@postmill-ai/provider-kernel';
import dayjs from 'dayjs';
import { RedditSettingsDto } from '@postmill-ai/provider-kernel';
import { timer } from '@postmill-ai/helpers/utils/timer';
import { decodeHtmlEntities } from '@postmill-ai/helpers/utils/html.to.text';
import { groupBy } from 'lodash';
import {
  BadBody,
  isRefreshTokenError,
  RefreshToken,
  SOCIAL_POST_STATUS_OUTCOME_UNKNOWN,
  SocialAbstract,
  SocialCommentAmbiguousError,
  SocialCommentPartialError,
  SocialPostPartialError,
  SocialRateLimitError,
  ValidityMedia,
} from '@postmill-ai/provider-kernel';
import { lookup } from 'mime-types';
import { safeFetch, runSocialDelete, splitReleaseIds } from '@postmill-ai/provider-kernel';
import WebSocket from 'ws';
import { Logger } from '@nestjs/common';
import { Tool } from '@postmill-ai/provider-kernel';
import { Integration } from '@prisma/client';
import {
  hasExtension,
  stripUrlQuery,
} from '@postmill-ai/helpers/utils/has.extension';


import { metadata as providerMetadata } from './metadata';
// @ts-ignore
if (!global.WebSocket) global.WebSocket = WebSocket;

// Reddit's created_utc is integer seconds and its clock can differ slightly
// from ours. Only an item created at/after the submit attempt (minus this
// margin) can be attributed to that attempt; anything older may be a prior
// post with the same title and subreddit.
const SUBMIT_LOOKUP_CLOCK_SKEW_SECONDS = 60;

export class RedditProvider extends SocialAbstract implements SocialProvider {
  private readonly logger = new Logger(RedditProvider.name);
  override maxConcurrentJob = 1; // Reddit has strict rate limits (1 request per second)
  identifier = 'reddit';
  name = 'Reddit';
  isBetweenSteps = false;
  scopes = ['read', 'identity', 'submit', 'flair', 'edit'];
  editor = 'normal' as const;
  dto = RedditSettingsDto;

  // Beginner-friendly setup metadata for the per-tenant "Add channel" form.
  // The default callback URL is computed by the catalog
  // (IntegrationManager.getSocialProviderCatalog) — do NOT hardcode it here.
  override setupDescriptor: ChannelSetupDescriptor = {
    authType: 'oauth2',
    credentialFields: [
      {
        key: 'clientId',
        label: 'Client ID',
        placeholder: 'e.g. Ab1Cd2Ef3Gh4Ij…',
        help: 'Reddit Apps → your app → the string shown directly under the app name ("web app")',
      },
      {
        key: 'clientSecret',
        label: 'Client Secret',
        secret: true,
        help: 'Reddit Apps → your app → the "secret" field in the app details',
      },
    ],
    portalUrl: 'https://www.reddit.com/prefs/apps',
    portalLabel: 'Reddit Apps',
    callbackInstructions:
      'On Reddit Apps → your app (create or edit): set the "redirect uri" field to this Callback URL. The redirect uri must match exactly.',
    setupSteps: [
      'Open Reddit Apps and click "create app" (or "create another app").',
      'Pick a name and choose the "web app" type, then paste the Callback URL shown below into the "redirect uri" field.',
      'Create the app, then copy the Client ID (the string under the app name) and the "secret" value into the fields below.',
      'Save here and connect — you will be asked to log in to Reddit and approve the requested permissions.',
    ],
  };

  maxLength() {
    return 10000;
  }

  override async checkValidity(
    posts: Array<ValidityMedia[]>,
    settings: any
  ): Promise<string | true> {
    if (
      settings?.subreddit?.some(
        (p: any) => p?.value?.type === 'media' && posts?.[0]?.length !== 1
      )
    ) {
      return 'When posting a media post, you must attached exactly one media file.';
    }

    if (
      posts?.some((p) =>
        p?.some((a) => !a?.thumbnail && hasExtension(a?.path, 'mp4'))
      )
    ) {
      return 'You must attach a thumbnail to your video post.';
    }

    return true;
  }

  async refreshToken(refreshToken: string, clientInformation?: ClientInformation): Promise<AuthTokenDetails> {
    const { access_token: accessToken, expires_in: expiresIn } = await (
      await this.fetch('https://www.reddit.com/api/v1/access_token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${Buffer.from(
            `${clientInformation?.client_id || ''}:${clientInformation?.client_secret || ''}`
          ).toString('base64')}`,
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
        }),
      })
    ).json();

    const { name, id, icon_img } = await (
      await this.fetch('https://oauth.reddit.com/api/v1/me', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      })
    ).json();

    return {
      id,
      name,
      accessToken,
      refreshToken: refreshToken,
      expiresIn,
      picture: icon_img?.split?.('?')?.[0] || '',
      username: name,
    };
  }

  async generateAuthUrl(clientInformation?: ClientInformation) {
    const state = makeOauthState();
    const codeVerifier = makeId(30);
    const url = `https://www.reddit.com/api/v1/authorize?client_id=${
      clientInformation?.client_id || ''
    }&response_type=code&state=${state}&redirect_uri=${encodeURIComponent(
      `${process.env.FRONTEND_URL}/integrations/social/reddit`
    )}&duration=permanent&scope=${encodeURIComponent(this.scopes.join(' '))}`;
    return {
      url,
      codeVerifier,
      state,
    };
  }

  async authenticate(
    params: { code: string; codeVerifier: string },
    clientInformation?: ClientInformation
  ) {
    const {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_in: expiresIn,
      scope,
    } = await (
      await this.fetch('https://www.reddit.com/api/v1/access_token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${Buffer.from(
            `${clientInformation?.client_id || ''}:${clientInformation?.client_secret || ''}`
          ).toString('base64')}`,
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: params.code,
          redirect_uri: `${process.env.FRONTEND_URL}/integrations/social/reddit`,
        }),
      })
    ).json();

    this.checkScopes(this.scopes, scope);

    const { name, id, icon_img } = await (
      await this.fetch('https://oauth.reddit.com/api/v1/me', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      })
    ).json();

    return {
      id,
      name,
      accessToken,
      refreshToken,
      expiresIn,
      picture: icon_img?.split?.('?')?.[0] || '',
      username: name,
    };
  }

  /**
   * Reddit reports submission failures inside a 200 response body:
   * `{ json: { errors: [[code, message, field], ...] } }`. Surface them as an
   * explicit outcome instead of the TypeError the old websocket lookup raised.
   * A rate-limit rejection stays retriable while nothing is live; every other
   * rejection is permanent.
   */
  private submitError(payload: any): Error | undefined {
    const errors = payload?.json?.errors;
    if (!Array.isArray(errors) || errors.length === 0) {
      return undefined;
    }
    const message = errors
      .map((entry: any) =>
        Array.isArray(entry)
          ? entry.slice(1).filter(Boolean).join(' ') || String(entry[0] ?? '')
          : String(entry ?? '')
      )
      .filter(Boolean)
      .join('; ');
    if (/ratelimit|rate limit|too many requests|try again later/i.test(message)) {
      return new SocialRateLimitError(
        this.identifier,
        429,
        `Reddit is rate-limiting requests: ${message}`
      );
    }
    // A provider-reported rejection is a definite pre-write refusal even
    // though it arrived in an HTTP 200 body. Use a 4xx status so the reply
    // idempotency layer releases its claim and a same-key retry can reach
    // Reddit again.
    return new BadBody(
      this.identifier,
      JSON.stringify(payload ?? {}),
      '{}',
      `Reddit rejected the post: ${message}`,
      400
    );
  }

  /**
   * Reddit's processing-failure frame is `{"type":"failed"}` and usually
   * carries no detail (PRAW's test fixture is `{"payload": {}, "type":
   * "failed"}`). Include any reason Reddit does send, and fall back to PRAW's
   * explanation of what a failed media upload means.
   */
  private submitFailedMessage(message: any): string {
    const reason = [
      message?.payload?.error,
      message?.payload?.message,
      message?.payload?.reason,
    ].find((value: unknown) => typeof value === 'string' && value.trim());
    return reason
      ? `Reddit failed to process the post: ${reason}`
      : 'Reddit failed to process the post; the media may be corrupt or unsupported';
  }

  /**
   * Reddit finishes a submission over a websocket and sends the post redirect
   * once it is live. The write has already happened, so silence, a socket
   * error, or an early close must not hang the Inngest step (a retry would
   * submit the post again) nor throw an unhandled `error` event (which can stop
   * the backend): those outcomes resolve with the empty fallback and log a
   * warning. `post()` then tries a best-effort read of the account's submitted
   * listing to recover the live post id before reporting an unknown outcome.
   *
   * A `{"type":"failed"}` message is not silence: it is Reddit rejecting the
   * media during processing (PRAW raises `MediaPostFailed` for the same shape).
   * That is a real publish failure, so it rejects with the non-retriable
   * `BadBodyError` and surfaces Reddit's reason instead of reporting success
   * with an empty URL.
   */
  private waitForSubmitRedirect(
    websocketUrl: string
  ): Promise<{ id: string; name: string; url: string }> {
    return new Promise((res, rej) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let ws: WebSocket | undefined;

      const close = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        try {
          ws?.close();
        } catch (err) {}
      };

      const finish = (result: { id: string; name: string; url: string }) => {
        if (settled) return;
        settled = true;
        close();
        res(result);
      };

      const rejectSubmit = (message: any) => {
        if (settled) return;
        settled = true;
        close();
        rej(
          new BadBody(
            this.identifier,
            JSON.stringify(message ?? {}),
            '{}',
            this.submitFailedMessage(message),
            200
          )
        );
      };

      const fallback = (reason: string) => {
        if (settled) return;
        this.logger.warn(
          `Reddit submit websocket ${reason}; checking the submitted listing for the live post`
        );
        finish({ id: '', name: '', url: '' });
      };

      try {
        ws = new WebSocket(websocketUrl);
      } catch (err) {
        fallback(`failed to open: ${(err as Error)?.message || 'unknown error'}`);
        return;
      }

      // Start the fallback before any event: a socket that never messages must
      // not leave the promise pending until the Inngest step times out.
      timer = setTimeout(() => fallback('timed out'), 30_000);

      ws.on('message', (data: any) => {
        if (settled) return;
        try {
          const parsedData = JSON.parse(data.toString());
          if (parsedData?.type === 'failed') {
            rejectSubmit(parsedData);
            return;
          }
          const redirect = parsedData?.payload?.redirect;
          if (redirect) {
            const onlyId = redirect.replace(
              /https:\/\/www\.reddit\.com\/r\/.*?\/comments\/(.*?)\/.*/g,
              '$1'
            );
            finish({ id: onlyId, name: `t3_${onlyId}`, url: redirect });
          }
        } catch (err) {}
      });

      // Always attach `error`/`close` listeners: an unhandled `error` event
      // throws as an uncaught exception.
      ws.on('error', (err: Error) => {
        fallback(`errored: ${err?.message || 'unknown error'}`);
      });

      ws.on('close', () => {
        fallback('closed before sending a redirect');
      });
    });
  }

  /**
   * The submit websocket can stay silent/close even though Reddit accepted and
   * published the post. Recover the live id by reading the authenticated
   * account's newest submitted item matching the post title and subreddit that
   * was created by this submit attempt (no older than the submit start minus a
   * small clock-skew margin). This runs after the write, so every failure is
   * swallowed as an unknown outcome — never thrown retriably (which would
   * re-submit the post) and never logged with raw transport details that may
   * carry credentials.
   */
  private async resolveSubmittedPost(
    accessToken: string,
    title: string,
    subreddit: string,
    submitStartedAtSeconds: number
  ): Promise<{ id: string; name: string; url: string } | undefined> {
    try {
      const me = await (
        await this.fetch('https://oauth.reddit.com/api/v1/me', {
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        })
      ).json();
      const username = me?.name;
      if (typeof username !== 'string' || !username) {
        this.logger.warn(
          'Reddit submit fallback lookup found no signed-in username'
        );
        return undefined;
      }

      const listing = await (
        await this.fetch(
          `https://oauth.reddit.com/user/${encodeURIComponent(
            username
          )}/submitted?sort=new&limit=25&raw_json=1`,
          {
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          }
        )
      ).json();

      const expectedSubreddit = String(subreddit || '')
        .replace(/^\/?r\//i, '')
        .toLowerCase();
      const earliestCreatedUtc =
        submitStartedAtSeconds - SUBMIT_LOOKUP_CLOCK_SKEW_SECONDS;
      const matches = (Array.isArray(listing?.data?.children)
        ? listing.data.children
        : []
      )
        .filter((child: any) => {
          if (child?.kind !== 't3') return false;
          if (
            String(child?.data?.title || '').trim() !==
            String(title || '').trim()
          ) {
            return false;
          }
          if (
            String(child?.data?.subreddit || '')
              .replace(/^\/?r\//i, '')
              .toLowerCase() !== expectedSubreddit
          ) {
            return false;
          }
          const createdUtc = Number(child?.data?.created_utc);
          return (
            Number.isFinite(createdUtc) && createdUtc >= earliestCreatedUtc
          );
        })
        .map((child: any) => child.data)
        .sort(
          (a: any, b: any) =>
            Number(b?.created_utc ?? 0) - Number(a?.created_utc ?? 0)
        );

      const newest = matches[0];
      if (!newest) {
        return undefined;
      }

      const rawName = typeof newest.name === 'string' ? newest.name : '';
      const id = String(newest.id || rawName.replace(/^t3_/, ''))
        .replace(/^t3_/, '')
        .trim();
      if (!id) {
        return undefined;
      }

      const permalink =
        typeof newest.permalink === 'string' ? newest.permalink : '';
      const url = permalink
        ? permalink.startsWith('http')
          ? permalink
          : `https://www.reddit.com${
              permalink.startsWith('/') ? '' : '/'
            }${permalink}`
        : `https://www.reddit.com/comments/${id}`;

      return { id, name: `t3_${id}`, url };
    } catch (err) {
      this.logger.warn(
        'Reddit submit fallback lookup failed; reporting an unknown publish outcome'
      );
      return undefined;
    }
  }

  private async uploadFileToReddit(accessToken: string, path: string) {
    // mime-types looks at the extension of the whole string, so a media URL
    // with a query string would fall back to application/octet-stream.
    const mediaPath = stripUrlQuery(path);
    const mimeType = lookup(mediaPath);
    const formData = new FormData();
    formData.append('filepath', mediaPath.split('/').pop());
    formData.append('mimetype', mimeType || 'application/octet-stream');

    const {
      args: { action, fields },
    } = await (
      await this.fetch(
        'https://oauth.reddit.com/api/media/asset',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
          body: formData,
        },
        'reddit',
        0,
        true
      )
    ).json();

    const mediaResponse = await safeFetch(path);
    const data = Buffer.from(await mediaResponse.arrayBuffer());

    const upload = (fields as { name: string; value: string }[]).reduce(
      (acc, value) => {
        acc.append(value.name, value.value);
        return acc;
      },
      new FormData()
    );

    upload.append('file', new Blob([data], { type: mimeType as string }));

    const d = await safeFetch('https:' + action, {
      method: 'POST',
      body: upload,
    });

    const match = [...(await d.text()).matchAll(/<Location>(.*?)<\/Location>/g)];
    if (!match?.[0]?.[1]) {
      throw new RefreshToken('reddit', 'No location header found in upload response', {} as BodyInit);
    }
    return match[0][1];
  }

  async deletePost(
    _id: string,
    accessToken: string,
    postDetails: DeletePostDetails
  ) {
    let alreadyDeleted = true;
    for (const releaseId of splitReleaseIds(postDetails.releaseId)) {
      const fullname = releaseId.startsWith('t3_') || releaseId.startsWith('t1_')
        ? releaseId
        : `${postDetails.parentReleaseId ? 't1' : 't3'}_${releaseId}`;
      const result = await runSocialDelete(() =>
        this.fetch('https://oauth.reddit.com/api/del', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({ id: fullname }),
        })
      );
      if (result.status === 'deleted') alreadyDeleted = false;
    }
    return { status: alreadyDeleted ? 'already_deleted' as const : 'deleted' as const };
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<RedditSettingsDto>[]
  ): Promise<PostResponse[]> {
    const [post] = postDetails;

    const valueArray: PostResponse[] = [];
    for (const firstPostSettings of post.settings.subreddit) {
      const submit = async () => {
        const kind =
          firstPostSettings.value.type === 'media'
            ? hasExtension(post?.media?.[0]?.path, 'mp4')
              ? 'video'
              : 'image'
            : firstPostSettings.value.type;
        const postData = {
          api_type: 'json',
          title: firstPostSettings.value.title || '',
          kind:
            ['link', 'self', 'image', 'video', 'videogif'].indexOf(kind) > -1
              ? kind
              : 'self',
          ...(firstPostSettings.value.flair
            ? { flair_id: firstPostSettings.value.flair.id }
            : {}),
          ...(firstPostSettings.value.type === 'link'
            ? {
                url: firstPostSettings.value.url,
              }
            : {}),
          ...(firstPostSettings.value.type === 'media'
            ? {
                url: await this.uploadFileToReddit(
                  accessToken,
                  post?.media?.[0]?.path
                ),
                ...(hasExtension(post?.media?.[0]?.path, 'mp4')
                  ? {
                      video_poster_url: await this.uploadFileToReddit(
                        accessToken,
                        post?.media?.[0]?.thumbnail
                      ),
                    }
                  : {}),
              }
            : {}),
          text: post.message,
          sr: firstPostSettings.value.subreddit.replace('/r/', '').toLowerCase(),
        };

        // Capture the attempt start immediately before the write so the
        // submitted-listing fallback can ignore older same-title posts.
        const submitStartedAtSeconds = Date.now() / 1000;
        const all = await (
          await this.fetch('https://oauth.reddit.com/api/submit', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams(postData),
          })
        ).json();

        const submitError = this.submitError(all);
        if (submitError) {
          throw submitError;
        }

        const submitted = all?.json?.data;
        // A successful submit can carry the post id directly; otherwise Reddit
        // finishes the write over a websocket and sends the redirect.
        if (submitted?.id) {
          return { redditId: submitted.id, url: submitted.url };
        }
        if (!submitted?.websocket_url) {
          throw new BadBody(
            this.identifier,
            JSON.stringify(all ?? {}),
            '{}',
            'Reddit did not return a published post',
            200
          );
        }

        const redirect = await this.waitForSubmitRedirect(
          submitted.websocket_url
        );
        if (redirect.id) {
          return { redditId: redirect.id, url: redirect.url };
        }

        // The websocket fallback means the submission may already be live.
        // Recover the id from the account's submitted listing before giving up;
        // if it still cannot be found, report an unknown outcome instead of a
        // definite failure so the pipeline never invites a duplicate retry.
        const resolved = await this.resolveSubmittedPost(
          accessToken,
          postData.title,
          postData.sr,
          submitStartedAtSeconds
        );
        return {
          redditId: resolved?.id ?? '',
          url: resolved?.url ?? '',
        };
      };

      // Only the first subreddit may surface a retriable throttle: once a post
      // is live, a later retriable error would make Inngest replay the loop and
      // submit the earlier subreddits again.
      const { redditId, url } = valueArray.length
        ? await this.fetchAfterWrite(submit)
        : await submit();

      valueArray.push({
        postId: redditId,
        releaseURL: url,
        id: post.id,
        status: redditId
          ? 'published'
          : SOCIAL_POST_STATUS_OUTCOME_UNKNOWN,
        ...(redditId
          ? {}
          : {
              error:
                'Publish outcome unknown: Reddit accepted the submission but did not return a post id. Verify the post on Reddit before rescheduling.',
            }),
      });

      if (post.settings.subreddit.length > 1) {
        await timer(5000);
      }
    }

    return Object.values(groupBy(valueArray, (p) => p.id)).map((p) => {
      const outcomeUnknown = p.some(
        (response) => response.status === SOCIAL_POST_STATUS_OUTCOME_UNKNOWN
      );
      return {
        id: p[0].id,
        postId: p
          .map((response) => response.postId)
          .filter(Boolean)
          .join(','),
        releaseURL: p
          .map((response) => response.releaseURL)
          .filter(Boolean)
          .join(','),
        status: outcomeUnknown
          ? SOCIAL_POST_STATUS_OUTCOME_UNKNOWN
          : 'published',
        ...(outcomeUnknown
          ? {
              error:
                p.find((response) => response.error)?.error ||
                'Publish outcome unknown: Reddit accepted the submission but did not return a post id. Verify the post on Reddit before rescheduling.',
            }
          : {}),
      };
    });
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails<RedditSettingsDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [commentPost] = postDetails;

    // A multi-subreddit publish stores its ids comma-joined (`aaa,bbb`). Comment
    // under every post, not a single invalid `t3_aaa,bbb` target.
    const postIds = splitReleaseIds(postId);
    if (!postIds.length) {
      // The submit websocket can fall back without an id. Splitting that empty
      // string yields no target, so reporting the comment as published without
      // calling Reddit would hide a follow-up that never went out.
      throw new BadBody(
        this.identifier,
        '{}',
        '{}',
        'Reddit did not return the post id, so the comment has nowhere to go',
        200
      );
    }
    // Follow-ups reply to the previous comment, as other providers do. A
    // multi-subreddit thread stores both lists in the same order, so pair them
    // by index; if they don't line up, fall back to the root post.
    const lastCommentIds = lastCommentId ? splitReleaseIds(lastCommentId) : [];
    const pairLastComments = lastCommentIds.length === postIds.length;
    const valueArray: PostResponse[] = [];

    for (const [index, singlePostId] of postIds.entries()) {
      // Reddit uses thing_id format like t3_xxx for posts / t1_xxx for comments.
      const previousCommentId = pairLastComments
        ? lastCommentIds[index]
        : undefined;
      const thingId = previousCommentId
        ? previousCommentId.startsWith('t1_') ||
          previousCommentId.startsWith('t3_')
          ? previousCommentId
          : `t1_${previousCommentId}`
        : singlePostId.startsWith('t3_')
          ? singlePostId
          : `t3_${singlePostId}`;

      const createComment = async () => {
        const response = await (
          await this.fetch('https://oauth.reddit.com/api/comment', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({
              text: commentPost.message,
              thing_id: thingId,
              api_type: 'json',
            }),
          })
        ).json();

        // Reddit reports comment failures inside a 200 body, like submit.
        // Nothing has been written yet, so a rate-limit rejection stays
        // retriable while every other rejection fails with the platform's
        // message.
        const commentError = this.submitError(response);
        if (commentError) {
          throw commentError;
        }

        const {
          json: {
            data: {
              things: [
                {
                  data: { id: commentId, permalink },
                },
              ],
            },
          },
        } = response;

        return {
          postId: commentId,
          releaseURL: 'https://www.reddit.com' + permalink,
          id: commentPost.id,
          status: 'published' as const,
        };
      };

      // Only the first comment may surface a retriable throttle. Once one is
      // live, a retry would comment on that subreddit again, so fence the rest
      // and carry the already-created comments on a partial failure.
      try {
        const created = valueArray.length
          ? await this.fetchAfterWrite(
              createComment,
              'Reddit published the comment on an earlier subreddit, but a later one failed'
            )
          : await createComment();
        valueArray.push(created);
      } catch (err) {
        if (!valueArray.length) {
          throw err;
        }
        const status =
          err instanceof SocialRateLimitError
            ? err.status
            : (err as { status?: number })?.status;
        const detail =
          err instanceof Error &&
          err.message &&
          err.message !== 'Unknown Error' &&
          !/published the comment on an earlier subreddit/i.test(err.message)
            ? `: ${err.message}`
            : '';
        throw new SocialPostPartialError(
          this.identifier,
          valueArray,
          postIds.length,
          status,
          `Reddit published the comment on an earlier subreddit, but a later one failed (${valueArray.length} of ${postIds.length} subreddits succeeded)${detail}`
        );
      }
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
    description: 'Get list of subreddits with information',
    dataSchema: [
      {
        key: 'word',
        type: 'string',
        description: 'Search subreddit by string',
      },
    ],
  })
  async subreddits(accessToken: string, data: any) {
    const {
      data: { children },
    } = await (
      await this.fetch(
        `https://oauth.reddit.com/subreddits/search?show=public&q=${data.word}&sort=activity&show_users=false&limit=10`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
        },
        'reddit',
        0,
        false
      )
    ).json();

    return children
      .filter(
        ({ data }: { data: any }) =>
          data.subreddit_type === 'public' && data.submission_type !== 'image'
      )
      .map(({ data: { title, url, id } }: any) => ({
        title,
        name: url,
        id,
      }));
  }

  private getPermissions(submissionType: string, allow_images: string) {
    const permissions = [];
    if (['any', 'self'].indexOf(submissionType) > -1) {
      permissions.push('self');
    }

    if (['any', 'link'].indexOf(submissionType) > -1) {
      permissions.push('link');
    }

    if (allow_images) {
      permissions.push('media');
    }

    return permissions;
  }

  @Tool({
    description: 'Get list of flairs and restrictions for a subreddit',
    dataSchema: [
      {
        key: 'subreddit',
        type: 'string',
        description:
          'Search flairs and restrictions by subreddit key should be "/r/[name]"',
      },
    ],
  })
  async restrictions(accessToken: string, data: { subreddit: string }) {
    const {
      data: { submission_type, allow_images, ...all2 },
    } = await (
      await this.fetch(
        `https://oauth.reddit.com/${data.subreddit}/about`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
        },
        'reddit',
        0,
        false
      )
    ).json();

    const { is_flair_required, ...all } = await (
      await this.fetch(
        `https://oauth.reddit.com/api/v1/${
          data.subreddit.split('/r/')[1]
        }/post_requirements`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
        },
        'reddit',
        0,
        false
      )
    ).json();

     
    const newData = await new Promise<{ id: string; name: string }[]>(
      async (res) => {
        try {
          const flair = await (
            await this.fetch(
              `https://oauth.reddit.com/${data.subreddit}/api/link_flair_v2`,
              {
                method: 'GET',
                headers: {
                  Authorization: `Bearer ${accessToken}`,
                  'Content-Type': 'application/x-www-form-urlencoded',
                },
              },
              'reddit',
              0,
              false
            )
          ).json();

          res(flair);
        } catch (err) {
          return res([]);
        }
      }
    );

    return {
      subreddit: data.subreddit,
      allow: this.getPermissions(submission_type, allow_images),
      is_flair_required: is_flair_required && newData.length > 0,
      flairs:
        newData?.map?.((p: any) => ({
          id: p.id,
          name: p.text,
        })) || [],
    };
  }

  override get commentsCapabilities() {
    return { read: true, reply: true, like: false };
  }

  private flattenRedditComments(
    children: any[],
    depth = 0,
    maxDepth = 100
  ): { comments: SocialCommentDTO[]; moreIds: string[]; truncated: boolean } {
    const comments: SocialCommentDTO[] = [];
    const moreIds: string[] = [];
    let truncated = false;

    const walk = (nodes: any[], level: number) => {
      for (const child of nodes || []) {
        // Reddit hides further comments behind "more" placeholders. Collect
        // their ids so fetchComments can expand them via /api/morechildren.
        if (child?.kind === 'more') {
          const ids = Array.isArray(child.data?.children)
            ? child.data.children
            : [];
          for (const id of ids) {
            if (typeof id === 'string' && id !== '_') moreIds.push(id);
          }
          if (
            child.data?.id === '_' ||
            !ids.length ||
            Number(child.data?.count || 0) > ids.length
          ) {
            // Reddit returns an id-less "_" stub below the listing's own depth
            // limit. Also treat any placeholder that hides unenumerated ids as
            // non-authoritative; the traversal cannot see the full thread.
            truncated = true;
          }
          continue;
        }

        if (child?.kind !== 't1') continue;
        const data = child.data || {};

        comments.push({
          platformCommentId: data.id,
          parentPlatformCommentId: data.parent_id?.startsWith('t1_')
            ? data.parent_id.slice(3)
            : undefined,
          author: {
            // author_fullname is the platform's `t2_` id; the integration stores
            // the bare id returned by `/api/v1/me`, and author is only the
            // (changeable) username.
            id: data.author_fullname || data.author || '',
            name: data.author || '',
            username: data.author,
            profileUrl: `https://www.reddit.com/user/${data.author}/`,
          },
          content: decodeHtmlEntities(data.body || ''),
          createdAt: new Date(data.created_utc * 1000).toISOString(),
          likeCount: data.score,
          replyCount: Array.isArray(data.replies?.data?.children)
            ? data.replies.data.children.length
            : 0,
          likedByMe: !!data.likes,
          raw: data,
        });

        const replies = data.replies?.data?.children;
        if (Array.isArray(replies) && replies.length) {
          if (level >= maxDepth) {
            truncated = true;
            continue;
          }
          walk(replies, level + 1);
        }
      }
    };

    walk(children, depth);
    return { comments, moreIds, truncated };
  }

  private async expandRedditMoreChildren(
    accessToken: string,
    linkId: string,
    moreIds: string[]
  ): Promise<{ comments: SocialCommentDTO[]; complete: boolean }> {
    const comments: SocialCommentDTO[] = [];
    const pending = [...new Set(moreIds)];
    const seen = new Set<string>();
    let complete = true;
    let rounds = 0;
    let processed = 0;
    const MAX_ROUNDS = 20;
    const MAX_IDS = 1000;
    const MAX_BATCH = 100;

    while (pending.length) {
      if (rounds >= MAX_ROUNDS || processed >= MAX_IDS) {
        complete = false;
        break;
      }
      rounds += 1;

      const batch = pending.splice(0, Math.min(MAX_BATCH, pending.length));
      for (const id of batch) {
        seen.add(id);
        processed += 1;
      }

      try {
        const response = (await (
          await this.fetch('https://oauth.reddit.com/api/morechildren', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({
              api_type: 'json',
              link_id: linkId,
              children: batch.join(','),
              limit_children: 'false',
            }),
          })
        ).json()) as any;

        const things = response?.json?.data?.things;
        if (response?.json?.errors?.length || !Array.isArray(things)) {
          // An HTTP-200 error payload (for example a rate limit) must not look
          // like an empty expansion; the listing is partial.
          complete = false;
          break;
        }
        const flattened = this.flattenRedditComments(things);
        comments.push(...flattened.comments);
        if (flattened.truncated) complete = false;

        for (const id of flattened.moreIds) {
          if (!seen.has(id)) pending.push(id);
        }
      } catch (err) {
        // The listing we already have is partial; never treat it as the full
        // thread. Returning it with complete:false skips deletion reconciliation.
        this.logger.warn(
          `Reddit morechildren expansion failed: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        complete = false;
        break;
      }
    }

    return { comments, complete };
  }

  async fetchComments(
    id: string,
    accessToken: string,
    postId: string,
    cursor: string | undefined,
    _integration: Integration
  ): Promise<{ comments: SocialCommentDTO[]; nextCursor?: string; complete?: boolean }> {
    try {
      // A multi-subreddit publish stores its ids comma-joined (`aaa,bbb`);
      // comment sync must read each post, not one invalid joined id.
      const postIds = splitReleaseIds(postId)
        .map((raw) => (raw.startsWith('t3_') ? raw.slice(3) : raw))
        .filter(Boolean);

      if (!postIds.length) {
        return { comments: [] };
      }

      // `cursor` is the per-post `after`-token map this method returned for the
      // previous page, so each post pages independently. A post whose listing
      // is exhausted drops out; an absent map means every post starts at its
      // first page.
      const afterByPost: Record<string, string> | undefined = cursor
        ? JSON.parse(cursor)
        : undefined;

      const requestedIds = afterByPost ? Object.keys(afterByPost) : postIds;
      if (!requestedIds.length) {
        return { comments: [] };
      }

      const info = await (
        await this.fetch(
          `https://oauth.reddit.com/api/info?id=${requestedIds
            .map((id) => `t3_${id}`)
            .join(',')}`,
          {
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          }
        )
      ).json() as any;

      const subreddits = new Map<string, string>();
      for (const child of info?.data?.children ?? []) {
        const data = child?.data;
        if (data?.id && data?.subreddit) {
          subreddits.set(String(data.id), data.subreddit);
        } else if (data?.subreddit && requestedIds.length === 1) {
          subreddits.set(requestedIds[0], data.subreddit);
        }
      }

      if (!subreddits.size) {
        // Match a single-post read on every page: an empty lookup is a malformed
        // response, never an authoritative empty comment listing. Returning an
        // empty list here would make sync treat a failed page as the end of the
        // listing and soft-delete comments it never fetched.
        throw new Error('Reddit post metadata response is malformed');
      }

      // A missing metadata entry means one requested post could not be read
      // (for example it was removed or /api/info returned a partial result).
      // Keep the comments from the posts that did resolve, but never report the
      // sweep as complete: the caller would otherwise reconcile the omitted
      // post's stored comments as deletions.
      const missingPostIds = requestedIds.filter(
        (id) => !subreddits.has(id)
      );
      if (missingPostIds.length) {
        this.logger.warn(
          `Reddit metadata lookup omitted ${missingPostIds.length} of ${requestedIds.length} requested post(s); comment sync is partial`
        );
      }

      const comments: SocialCommentDTO[] = [];
      const nextAfterByPost: Record<string, string> = {};
      let complete = missingPostIds.length === 0;

      for (const singlePostId of requestedIds) {
        const subreddit = subreddits.get(singlePostId);
        if (!subreddit) {
          continue;
        }

        const after = afterByPost?.[singlePostId];
        const afterParam = after
          ? `&after=${encodeURIComponent(after)}`
          : '';
        const commentsResponse = await (
          await this.fetch(
            `https://oauth.reddit.com/r/${subreddit}/comments/${singlePostId}?limit=100${afterParam}`,
            {
              headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/x-www-form-urlencoded',
              },
            }
          )
        ).json() as any[];

        const commentsListing = commentsResponse?.[1];
        if (!commentsListing?.data?.children) {
          throw new Error('Reddit comments response is malformed');
        }

        const listing = this.flattenRedditComments(
          commentsListing.data.children
        );
        let postComments = listing.comments;
        let postComplete = !listing.truncated;

        if (listing.moreIds.length) {
          const expanded = await this.expandRedditMoreChildren(
            accessToken,
            `t3_${singlePostId}`,
            listing.moreIds
          );
          postComments = postComments.concat(expanded.comments);
          postComplete = postComplete && expanded.complete;
        }
        comments.push(...postComments);
        complete = complete && postComplete;

        const nextAfter = commentsListing.data.after;
        if (nextAfter) {
          nextAfterByPost[singlePostId] = nextAfter;
        }
      }

      // /api/morechildren can re-emit comments already present in the listing.
      const byId = new Map<string, SocialCommentDTO>();
      for (const comment of comments) {
        if (comment.platformCommentId && !byId.has(comment.platformCommentId)) {
          byId.set(comment.platformCommentId, comment);
        }
      }

      return {
        comments: [...byId.values()],
        nextCursor: Object.keys(nextAfterByPost).length
          ? JSON.stringify(nextAfterByPost)
          : undefined,
        complete,
      };
    } catch (err) {
      throw err;
    }
  }

  async createComment(
    id: string,
    accessToken: string,
    postId: string,
    message: string,
    _integration: Integration
  ): Promise<SocialCommentDTO[]> {
    // A multi-subreddit publish stores its ids comma-joined (`aaa,bbb`). Post a
    // separate root comment on every link post, never a single invalid
    // `t3_aaa,bbb` target.
    const postIds = splitReleaseIds(postId);
    if (!postIds.length) {
      throw new BadBody(
        this.identifier,
        '{}',
        '{}',
        'Reddit did not return the post id, so the comment has nowhere to go',
        200
      );
    }

    const valueArray: SocialCommentDTO[] = [];
    for (const singlePostId of postIds) {
      const createRootComment = async (): Promise<SocialCommentDTO> => {
        // A root comment targets the link post (t3_), never a comment (t1_).
        const thingId = singlePostId.startsWith('t3_')
          ? singlePostId
          : `t3_${singlePostId}`;

        const response = await (
          await this.fetch('https://oauth.reddit.com/api/comment', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({
              text: message,
              thing_id: thingId,
              api_type: 'json',
            }),
          })
        ).json() as any;

        // Reddit reports comment failures inside a 200 body. Nothing has been
        // written for this target yet, so a rate-limit rejection stays
        // retriable while every other rejection fails with the platform's
        // message.
        const commentError = this.submitError(response);
        if (commentError) {
          throw commentError;
        }

        const commentData = response?.json?.data?.things?.[0]?.data;
        if (!commentData?.id) {
          // The POST may have created the comment but did not return its id.
          // Treat it as a write-boundary failure instead of fabricating an
          // empty-id DTO that downstream persistence could not identify.
          throw new BadBody(
            this.identifier,
            JSON.stringify(response ?? {}),
            '{}',
            'Reddit did not return the created comment id',
            200
          );
        }

        return {
          platformCommentId: commentData.id,
          author: {
            id: commentData.author || '',
            name: commentData.author || '',
            username: commentData.author,
            profileUrl: commentData.author
              ? `https://www.reddit.com/user/${commentData.author}/`
              : undefined,
          },
          content: message,
          createdAt: commentData.created_utc
            ? new Date(commentData.created_utc * 1000).toISOString()
            : new Date().toISOString(),
          likeCount: 0,
          replyCount: 0,
          likedByMe: false,
        };
      };

      // Only the first comment may surface a retriable throttle. Once one is
      // live, a retry would comment on that subreddit again, so fence the rest
      // and carry the already-created comments on a partial failure.
      try {
        const created = valueArray.length
          ? await this.fetchAfterWrite(
              createRootComment,
              'Reddit published the comment on an earlier subreddit, but a later one failed'
            )
          : await createRootComment();
        valueArray.push(created);
      } catch (err) {
        if (!valueArray.length) {
          throw err;
        }
        const status =
          err instanceof SocialRateLimitError
            ? err.status
            : (err as { status?: number })?.status;
        const detail =
          err instanceof Error &&
          err.message &&
          err.message !== 'Unknown Error' &&
          !/published the comment on an earlier subreddit/i.test(err.message)
            ? `: ${err.message}`
            : '';
        throw new SocialCommentPartialError(
          this.identifier,
          valueArray,
          postIds.length,
          status,
          `Reddit published the comment on an earlier subreddit, but a later one failed (${valueArray.length} of ${postIds.length} subreddits succeeded)${detail}`
        );
      }
    }

    return valueArray;
  }

  async replyToComment(
    id: string,
    accessToken: string,
    _postId: string,
    parentCommentId: string,
    message: string,
    _integration: Integration
  ) {
    const thingId = parentCommentId.startsWith('t1_')
      ? parentCommentId
      : `t1_${parentCommentId}`;
    const ambiguousMessage =
      'Reddit did not confirm whether the reply was posted. Check the comment on Reddit before trying again.';

    let response: any;
    try {
      response = await (
        await this.fetch('https://oauth.reddit.com/api/comment', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            text: message,
            thing_id: thingId,
            api_type: 'json',
          }),
        })
      ).json();
    } catch (err) {
      this.logger.error(
        `Reddit replyToComment error: ${(err as Error)?.message || 'unknown'}`
      );
      if (
        isRefreshTokenError(err) ||
        err instanceof SocialRateLimitError ||
        err instanceof SocialCommentAmbiguousError
      ) {
        throw err;
      }
      if (err instanceof Error && err.name === 'BadBodyError') {
        const status = (err as { status?: unknown }).status;
        if (typeof status === 'number' && status >= 500) {
          // A 5xx can arrive after Reddit accepted the reply.
          throw new SocialCommentAmbiguousError(
            this.identifier,
            ambiguousMessage,
            status
          );
        }
        // A definite 4xx rejection or a pre-dispatch failure did not create
        // the reply, so keep the provider's own failure intact.
        throw err;
      }
      // A lost response or malformed body may have happened after Reddit
      // accepted the reply.
      throw new SocialCommentAmbiguousError(this.identifier, ambiguousMessage);
    }

    // Reddit reports comment failures inside a 200 response body. Nothing has
    // been written yet, so a rate-limit rejection stays retriable while every
    // other rejection fails with the platform's message.
    const commentError = this.submitError(response);
    if (commentError) {
      throw commentError;
    }

    const commentData = response?.json?.data?.things?.[0]?.data;
    if (!commentData?.id) {
      // The POST may have created the reply but did not return its id.
      throw new SocialCommentAmbiguousError(this.identifier, ambiguousMessage);
    }

    return {
      platformCommentId: commentData.id,
      parentPlatformCommentId: parentCommentId,
      author: {
        id: commentData.author_fullname || commentData.author || '',
        name: commentData.author || '',
        username: commentData.author,
        profileUrl: commentData.author
          ? `https://www.reddit.com/user/${commentData.author}/`
          : undefined,
      },
      content: message,
      createdAt: commentData.created_utc
        ? new Date(commentData.created_utc * 1000).toISOString()
        : new Date().toISOString(),
      likeCount: 0,
      replyCount: 0,
      likedByMe: false,
    };
  }

  // Reddit exposes no per-account channel analytics, so there is no analytics();
  // per-post metrics come from the public /api/info listing (score / upvote
  // ratio / comment count), subreddit-agnostic — same fetch path as fetchComments.
  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number
  ): Promise<AnalyticsData[]> {
    try {
      // A multi-subreddit publish stores its `releaseId` comma-joined, so
      // prefix each id with `t3_` (if not already) and re-join for /api/info.
      const ids = postId
        .split(',')
        .map((raw) => raw.trim())
        .filter(Boolean)
        .map((raw) => (raw.startsWith('t3_') ? raw : `t3_${raw}`))
        .join(',');
      const info = (await (
        await this.fetch(
          `https://oauth.reddit.com/api/info?id=${ids}`,
          {
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          }
        )
      ).json()) as any;

      const children: any[] = (info?.data?.children ?? [])
        .map((c: any) => c?.data)
        .filter(Boolean);
      if (!children.length) {
        return [];
      }

      // Aggregate across all children: score / comments sum, ratio averages.
      let score = 0;
      let numComments = 0;
      let ratioSum = 0;
      let ratioCount = 0;
      for (const data of children) {
        if (data.score !== undefined && data.score !== null) {
          score += Number(data.score) || 0;
        }
        if (data.num_comments !== undefined && data.num_comments !== null) {
          numComments += Number(data.num_comments) || 0;
        }
        if (data.upvote_ratio !== undefined && data.upvote_ratio !== null) {
          ratioSum += Number(data.upvote_ratio) || 0;
          ratioCount += 1;
        }
      }

      const today = dayjs().format('YYYY-MM-DD');
      const result: AnalyticsData[] = [];
      const push = (label: string, value: unknown) => {
        if (value !== undefined && value !== null) {
          result.push({ label, data: [{ total: String(value), date: today }] });
        }
      };

      push('Score', score);
      // Reddit reports upvote_ratio as a 0–1 fraction; every percent consumer
      // (KPI tiles, charts, detail panels) expects a 0–100 value. Round to two
      // decimals so float multiplication noise stays out of the stored string.
      push(
        'Upvote Ratio',
        ratioCount
          ? Math.round((ratioSum / ratioCount) * 10000) / 100
          : undefined
      );
      push('Comments', numComments);

      return result;
    } catch (err) {
      this.logger.warn(`Reddit postAnalytics failed: ${(err as Error)?.message}`);
      return [];
    }
  }
}

// ---- provider-kernel module (relocated step 7.5.1) ----
import {
  ProviderModule as __ProviderModule,
  SocialProviderKernelAdapter as __Bridge,
  PROVIDER_CAPABILITIES as __CAPS,
} from '@postmill-ai/provider-kernel';

const __adapter = new RedditProvider();

export const redditSocialModule: __ProviderModule<any, any> = {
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
