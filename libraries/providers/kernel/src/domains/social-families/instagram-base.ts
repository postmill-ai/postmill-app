import {
  AnalyticsData,
  AnalyticsWindowOptions,
  AuthTokenDetails,
  ClientInformation,
  PostDetails,
  PostRelease,
  PostResponse,
  SocialProvider,
} from '../social-provider';
import { SocialCommentDTO } from '../social';
import { makeId, makeOauthState } from '../social-make-id';
import { timer } from '@postmill-ai/helpers/utils/timer';
import dayjs from 'dayjs';
import {
  BadBody,
  SocialAbstract,
  ValidityMedia,
  isRefreshTokenError,
} from '../social-base';
import { InstagramDto } from '../social-dtos';
import { Integration } from '@prisma/client';
import { Rules } from '../social-rules-decorator';
import { hasExtension } from '@postmill-ai/helpers/utils/has.extension';
import { Logger } from '@nestjs/common';
import { isMetaGraphTokenError } from '../meta-graph-errors';
import { redactError } from '../media-guards';

/** Maximum number of status checks while waiting for a single media upload to finish. */
export const INSTAGRAM_MAX_MEDIA_UPLOAD_POLL_ATTEMPTS = 60;
/** Maximum number of status checks while waiting for a carousel container to finish. */
export const INSTAGRAM_MAX_CAROUSEL_CONTAINER_POLL_ATTEMPTS = 60;
/** Maximum pagination depth for page / Business Manager discovery. */
export const INSTAGRAM_MAX_PAGES_PAGINATION_DEPTH = 100;
/**
 * Maximum days-back window a single analytics() call fetches. total_value
 * metrics require one Graph request per day, so callers fetch older history
 * through offset windows / durable backfill batches instead of one 90–400 day
 * sequential burst.
 */
export const INSTAGRAM_ANALYTICS_MAX_WINDOW_DAYS = 30;

/**
 * Facebook-login Instagram stores its credential as `pageToken___userToken`
 * (see `fetchPageInformation`). Comment APIs act on the Page's Instagram
 * account, so they must send the page-token component alone. Standalone
 * Instagram credentials have no delimiter and pass through unchanged.
 */
const instagramPageAccessToken = (token: string): string =>
  token.split('___')[0];

export const instagramOAuthErrorDetail = (body: string): string | undefined => {
  try {
    const payload = JSON.parse(body) as any;
    const nested = payload?.error;
    const candidates = [
      nested?.error_user_msg,
      nested?.message,
      payload?.error_message,
      payload?.error_description,
      typeof nested === 'string' ? nested : undefined,
    ];
    const detail = candidates.find(
      (value): value is string => typeof value === 'string' && !!value.trim()
    );
    if (!detail) return undefined;
    return detail
      .replace(/(access_?token|client_?secret|authorization|code)=([^&\s]+)/gi, '$1=[redacted]')
      .replace(/(access_?token|client_?secret|authorization|code)"?\s*:\s*"[^"]*"/gi, '$1:"[redacted]"')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240) || undefined;
  } catch {
    return undefined;
  }
};

@Rules(
  "Instagram should have at least one attachment, if it's a story, it can have only one picture"
)
export class InstagramProvider
  extends SocialAbstract
  implements SocialProvider
{
  identifier = 'instagram';
  name = 'Instagram\n(Facebook Business)';
  isBetweenSteps = true;
  toolTip = 'Instagram must be business and connected to a Facebook page';
  scopes = [
    'instagram_basic',
    'pages_show_list',
    'pages_read_engagement',
    'business_management',
    'instagram_content_publish',
    'instagram_manage_comments',
    'instagram_manage_insights',
  ];
  override maxConcurrentJob = 400;
  analyticsMaxWindowDays = INSTAGRAM_ANALYTICS_MAX_WINDOW_DAYS;
  editor = 'normal' as const;
  dto = InstagramDto;
  private readonly logger = new Logger(InstagramProvider.name);
  maxLength() {
    return 2200;
  }

  override async checkValidity(
    [firstPost]: Array<ValidityMedia[]>,
    settings: any
  ): Promise<string | true> {
    if (!firstPost?.length) {
      return 'Should have at least one media';
    }
    if (firstPost.length > 10) {
      return 'Instagram carousel only supports up to 10 media attachments';
    }
    if (settings?.is_trial_reel) {
      if ((firstPost?.length ?? 0) > 1) {
        return 'Trial Reels can only have one video';
      }
      const hasVideo = firstPost?.some(
        (f) => hasExtension(f?.path, 'mp4')
      );
      if (!hasVideo) {
        return 'Trial Reels must be a video';
      }
    }
    return true;
  }

  async refreshToken(refresh_token: string): Promise<AuthTokenDetails> {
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

  public override handleErrors(
    body: string,
    status: number
  ):
    | {
        type: 'refresh-token' | 'bad-body' | 'retry';
        value: string;
      }
    | undefined {
    // Any Graph OAuthException with code 190 means the token is dead (expired,
    // revoked, or unparsable) — the channel must reconnect. Graph varies the
    // message, so match the code instead of a specific string.
    if (isMetaGraphTokenError(body)) {
      return {
        type: 'refresh-token' as const,
        value:
          'Your Instagram access token is invalid or has expired, please re-authenticate',
      };
    }

    if (body.indexOf('An unknown error occurred') > -1) {
      return {
        type: 'retry' as const,
        value: 'An unknown error occurred, please try again later',
      };
    }
    if (body.indexOf('2207081') > -1) {
      return {
        type: 'bad-body' as const,
        value: "This account doesn't support Trial Reels",
      };
    }

    // OAuth token-exchange errors (standalone Instagram login). Without these
    // the connect flow collapses every failure into "Unknown Error", which is
    // undiagnosable in logs and Sentry (POSTMILL-APP-S).
    if (
      body.indexOf('Invalid authorization code') > -1 ||
      body.indexOf('Matching code was not found') > -1
    ) {
      return {
        type: 'bad-body' as const,
        value:
          'The Instagram authorization code expired or was already used — please restart the connection and complete it without going back in the browser',
      };
    }

    if (body.toLowerCase().indexOf('redirect_uri') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          "Instagram OAuth redirect URI mismatch — the callback URL must be listed exactly in your Meta app's OAuth redirect URIs",
      };
    }

    if (
      body.indexOf('Invalid platform app') > -1 ||
      body.indexOf('Invalid client_id') > -1
    ) {
      return {
        type: 'bad-body' as const,
        value:
          'Instagram App ID is invalid — check the App ID and App Secret in the channel settings',
      };
    }

    if (body.indexOf('Invalid client_secret') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'Instagram App Secret is invalid — check the App ID and App Secret in the channel settings',
      };
    }

    if (
      body.indexOf('REVOKED_ACCESS_TOKEN') > -1 ||
      body.indexOf('"error_subcode":33') > -1
    ) {
      return {
        type: 'refresh-token' as const,
        value:
          'Something is wrong with your connected user, please re-authenticate',
      };
    }

    if (
      body.toLowerCase().indexOf('the user is not an instagram business') > -1
    ) {
      return {
        type: 'refresh-token' as const,
        value:
          'Your Instagram account is not a business account, please convert it to a business account',
      };
    }

    if (body.toLowerCase().indexOf('session has been invalidated') > -1) {
      return {
        type: 'refresh-token' as const,
        value:
          'You session has been invalidated, this can usually happen from frequent posting, please re-authenticate, and wait 1-2 days before posting again',
      };
    }

    if (body.indexOf('2207050') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Instagram user is restricted',
      };
    }

    // Media download/upload errors
    if (body.indexOf('2207003') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Timeout downloading media, please try again',
      };
    }

    if (body.indexOf('2207020') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Media expired, please upload again',
      };
    }

    if (body.indexOf('2207032') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Failed to create media, please try again',
      };
    }

    if (body.indexOf('2207053') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Unknown upload error, please try again',
      };
    }

    if (body.indexOf('2207052') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Media fetch failed, please try again',
      };
    }

    if (body.indexOf('2207057') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Invalid thumbnail offset for video',
      };
    }

    if (body.indexOf('2207026') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Unsupported video format',
      };
    }

    if (body.indexOf('2207023') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Unknown media type',
      };
    }

    if (body.indexOf('2207006') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Media not found, please upload again',
      };
    }

    if (body.indexOf('2207008') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Media builder expired, please try again',
      };
    }

    // Content validation errors
    if (body.indexOf('2207028') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Carousel validation failed',
      };
    }

    if (body.indexOf('2207010') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Caption is too long',
      };
    }

    // Product tagging errors
    if (body.indexOf('2207035') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Product tag positions not supported for videos',
      };
    }

    if (body.indexOf('2207036') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Product tag positions required for photos',
      };
    }

    if (body.indexOf('2207037') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Product tag validation failed',
      };
    }

    if (body.indexOf('2207040') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Too many product tags',
      };
    }

    // Image format/size errors
    if (body.indexOf('2207004') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Image is too large',
      };
    }

    if (body.indexOf('2207005') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Unsupported image format',
      };
    }

    if (body.indexOf('2207009') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Aspect ratio not supported, must be between 4:5 to 1.91:1',
      };
    }

    if (body.indexOf('Page request limit reached') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Page posting for today is limited, please try again tomorrow',
      };
    }

    if (body.indexOf('2207042') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'You have reached the maximum of 25 posts per day, allowed for your account',
      };
    }

    if (body.indexOf('Not enough permissions to post') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Not enough permissions to post',
      };
    }

    if (body.indexOf('36003') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Aspect ratio not supported, must be between 4:5 to 1.91:1',
      };
    }

    if (body.indexOf('36001') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Invalid Instagram image resolution max: 1920x1080px',
      };
    }

    if (body.indexOf('2207051') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Instagram blocked your request',
      };
    }

    if (body.indexOf('2207001') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'Instagram detected that your post is spam, please try again with different content',
      };
    }

    if (body.indexOf('2207082') > -1) {
      return {
        type: 'retry' as const,
        value: 'Could not upload your media',
      }
    }

    if (body.indexOf('2207077') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Instagram Video download failed',
      };
    }

    if (body.indexOf('too little or too many attachments') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Instagram carousel should have between 2 and 10 media attachments',
      }
    }

    if (body.indexOf('2207027') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Unknown error, please try again later or contact support',
      };
    }

    if (body.indexOf('param collaborators is not allowed') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Collaborators are not allowed for carousel',
      };
    }

    return undefined;
  }

  async reConnect(
    id: string,
    requiredId: string,
    token: string
  ): Promise<Omit<AuthTokenDetails, 'refreshToken' | 'expiresIn'>> {
    const [accessToken, userToken] = token.split('___');
    const findPage = (await this.pages(accessToken)).find(
      (p) => p.id === requiredId
    );

    if (!findPage?.pageId) {
      throw new Error('Page ID not found for reconnection');
    }

    const information = await this.fetchPageInformation(accessToken, {
      id: requiredId,
      pageId: findPage.pageId,
    });

    return {
      id: information.id,
      name: information.name,
      accessToken: information.access_token,
      picture: information.picture,
      username: information.username,
    };
  }

  async generateAuthUrl(clientInformation?: ClientInformation) {
    const state = makeOauthState();
    // Facebook Login for Business (FBfB) replaces the scope parameter with
    // config_id referencing a Configuration created in the Meta dashboard
    // (bundles token type + assets + permissions); Meta rejects scope= on
    // FBfB-only apps. Classic Facebook Login keeps the scope= URL unchanged.
    const configId = clientInformation?.configId;
    return {
      url:
        'https://www.facebook.com/v20.0/dialog/oauth' +
        `?client_id=${clientInformation?.client_id || ''}` +
        `&redirect_uri=${encodeURIComponent(
          `${process.env.FRONTEND_URL}/integrations/social/instagram`
        )}` +
        `&state=${state}` +
        (configId
          ? `&config_id=${encodeURIComponent(configId)}`
          : `&scope=${encodeURIComponent(this.scopes.join(','))}`),
      codeVerifier: makeId(10),
      state,
    };
  }

  async authenticate(
    params: {
      code: string;
      codeVerifier: string;
      refresh: string;
    },
    clientInformation?: ClientInformation
  ) {
    const getAccessToken = await (
      await this.fetch(
        'https://graph.facebook.com/v20.0/oauth/access_token' +
          `?client_id=${clientInformation?.client_id || ''}` +
          `&redirect_uri=${encodeURIComponent(
            `${process.env.FRONTEND_URL}/integrations/social/instagram${
              params.refresh ? `?refresh=${params.refresh}` : ''
            }`
          )}` +
          `&client_secret=${clientInformation?.client_secret || ''}` +
          `&code=${params.code}`,
        {},
        this.identifier
      )
    ).json();

    const { access_token, expires_in, ...all } = await (
      await this.fetch(
        'https://graph.facebook.com/v20.0/oauth/access_token' +
          '?grant_type=fb_exchange_token' +
          `&client_id=${clientInformation?.client_id || ''}` +
          `&client_secret=${clientInformation?.client_secret || ''}` +
          `&fb_exchange_token=${getAccessToken.access_token}`,
        {},
        this.identifier
      )
    ).json();

    const { data } = await (
      await this.fetch(
        `https://graph.facebook.com/v20.0/me/permissions?access_token=${access_token}`,
        {},
        this.identifier
      )
    ).json();

    const permissions = data
      .filter((d: any) => d.status === 'granted')
      .map((p: any) => p.permission);
    this.checkScopes(this.scopes, permissions);

    const { id, name, picture } = await (
      await this.fetch(
        `https://graph.facebook.com/v20.0/me?fields=id,name,picture&access_token=${access_token}`,
        {},
        this.identifier
      )
    ).json();

    return {
      id,
      name,
      accessToken: access_token,
      refreshToken: access_token,
      expiresIn: dayjs().add(59, 'days').unix() - dayjs().unix(),
      picture: picture?.data?.url || '',
      username: '',
    };
  }

  async pages(token: string) {
    const [accessToken, userToken] = token.split('___');
    const seenPageIds = new Set<string>();
    const allFacebookPages: any[] = [];

    const fetchPaginated = async (startUrl: string) => {
      let nextUrl: string | undefined = startUrl;
      let pageCount = 0;
      while (nextUrl && pageCount < INSTAGRAM_MAX_PAGES_PAGINATION_DEPTH) {
        const response = await (await this.fetch(nextUrl, {}, this.identifier)).json();
        if (response.data) {
          for (const page of response.data) {
            if (!seenPageIds.has(page.id)) {
              seenPageIds.add(page.id);
              allFacebookPages.push(page);
            }
          }
        }
        nextUrl = response.paging?.next;
        pageCount++;
      }
    };

    // Fetch pages the user explicitly shared during the OAuth dialog
    await fetchPaginated(
      `https://graph.facebook.com/v20.0/me/accounts?fields=id,instagram_business_account,username,name,picture.type(large)&limit=100&access_token=${accessToken}`
    );

    // Also fetch pages via Business Manager API to discover pages
    // not selected during the OAuth page selection step
    try {
      let bizUrl:
        | string
        | undefined = `https://graph.facebook.com/v20.0/me/businesses?access_token=${accessToken}`;
      let bizPageCount = 0;

      while (bizUrl && bizPageCount < INSTAGRAM_MAX_PAGES_PAGINATION_DEPTH) {
        const bizResponse = await (await this.fetch(bizUrl, {}, this.identifier)).json();
        if (bizResponse.data) {
          for (const business of bizResponse.data) {
            try {
              await fetchPaginated(
                `https://graph.facebook.com/v20.0/${business.id}/owned_pages?fields=id,instagram_business_account,username,name,picture.type(large)&limit=100&access_token=${accessToken}`
              );
            } catch {
              // Continue with other businesses
            }

            try {
              await fetchPaginated(
                `https://graph.facebook.com/v20.0/${business.id}/client_pages?fields=id,instagram_business_account,username,name,picture.type(large)&limit=100&access_token=${accessToken}`
              );
            } catch {
              // Continue with other businesses
            }
          }
        }
        bizUrl = bizResponse.paging?.next;
        bizPageCount++;
      }
    } catch {
      // Business Manager API not available for all users
    }

    const onlyConnectedAccounts = await Promise.all(
      allFacebookPages
        .filter((f: any) => f.instagram_business_account)
        .map(async (p: any) => {
          return {
            pageId: p.id,
            ...(await (
              await this.fetch(
                `https://graph.facebook.com/v20.0/${p.instagram_business_account.id}?fields=name,profile_picture_url&access_token=${accessToken}`,
                {},
                this.identifier
              )
            ).json()),
            id: p.instagram_business_account.id,
          };
        })
    );

    return onlyConnectedAccounts.map((p: any) => ({
      pageId: p.pageId,
      id: p.id,
      name: p.name,
      picture: { data: { url: p.profile_picture_url } },
    }));
  }

  async fetchPageInformation(
    token: string,
    data: { pageId: string; id: string }
  ) {
    const [accessToken, userToken] = token.split('___');
    const { access_token, ...all } = await (
      await this.fetch(
        `https://graph.facebook.com/v20.0/${data.pageId}?fields=access_token,name,picture.type(large)&access_token=${accessToken}`,
        {},
        this.identifier
      )
    ).json();

    const { id, name, profile_picture_url, username } = await (
      await this.fetch(
        `https://graph.facebook.com/v20.0/${data.id}?fields=username,name,profile_picture_url&access_token=${accessToken}`,
        {},
        this.identifier
      )
    ).json();

    return {
      id,
      name,
      picture: profile_picture_url,
      access_token: access_token + '___' + accessToken,
      username,
    };
  }

  /**
   * Read a permalink after a publish/comment has already succeeded. The write
   * is public at this point, so a failed or timed-out read must never fail the
   * step (Inngest would re-run the publish). Return an empty URL instead.
   */
  private async fetchPermalinkAfterPublish(url: string): Promise<string> {
    try {
      const { permalink } = await (await this.fetch(url, {}, this.identifier)).json();
      return permalink || '';
    } catch {
      // Do not log the raw error: a transport timeout includes the request URL,
      // and the URL carries the access token.
      this.logger.warn(
        'Instagram published content, but its permalink could not be read'
      );
      return '';
    }
  }

  async post(
    id: string,
    token: string,
    postDetails: PostDetails<InstagramDto>[],
    integration: Integration,
    clientInformation?: ClientInformation,
    type = 'graph.facebook.com'
  ): Promise<PostResponse[]> {
    const [accessToken, userToken] = token.split('___');
    const [firstPost] = postDetails;
    const isStory = firstPost.settings.post_type === 'story';
    const isTrialReel = !!firstPost.settings.is_trial_reel;
    const medias = await Promise.all(
      firstPost?.media?.map(async (m) => {
        const params = new URLSearchParams();
        if (hasExtension(m.path, 'mp4')) {
          params.set('video_url', m.path);
          params.set(
            'media_type',
            isStory
              ? 'STORIES'
              : firstPost?.media?.length === 1
              ? 'REELS'
              : 'VIDEO'
          );
          if (!isStory) {
            params.set('thumb_offset', String(m?.thumbnailTimestamp || 0));
          }
        } else {
          params.set('image_url', m.path);
          if (isStory) {
            params.set('media_type', 'STORIES');
          }
        }

        if ((firstPost?.media?.length || 0) > 1 && !isStory) {
          params.set('is_carousel_item', 'true');
        }

        if (firstPost?.settings?.collaborators?.length && !isStory) {
          params.set(
            'collaborators',
            JSON.stringify(
              firstPost.settings.collaborators.map((p) => p.label)
            )
          );
        }

        if (isTrialReel) {
          params.set(
            'trial_params',
            JSON.stringify({
              graduation_strategy:
                firstPost.settings.graduation_strategy || 'MANUAL',
            })
          );
        }

        params.set('access_token', accessToken);
        if (firstPost.media?.length === 1) {
          params.set('caption', firstPost.message);
        }

        const { id: photoId } = await (
          await this.fetch(
            `https://${type}/v20.0/${id}/media?${params.toString()}`,
            {
              method: 'POST',
            },
            this.identifier
          )
        ).json();

        let status = 'IN_PROGRESS';
        let pollAttempts = 0;
        while (
          status === 'IN_PROGRESS' &&
          pollAttempts < INSTAGRAM_MAX_MEDIA_UPLOAD_POLL_ATTEMPTS
        ) {
          const { status_code } = await (
            await this.fetch(
              `https://${type}/v20.0/${photoId}?access_token=${
                userToken || accessToken
              }&fields=status_code`,
              undefined,
              this.identifier,
              0,
              true
            )
          ).json();
          status = status_code;
          pollAttempts++;
          if (status === 'IN_PROGRESS') {
            await timer(30000);
          }
        }
        if (status === 'IN_PROGRESS') {
          throw new Error(
            `Instagram media upload status polling exceeded ${INSTAGRAM_MAX_MEDIA_UPLOAD_POLL_ATTEMPTS} attempts`
          );
        }
        return photoId;
      }) || []
    );

    if (isStory && medias.length > 1) {
      // Stories don't support carousels - publish each media as a separate story
      const storyReleases: PostRelease[] = [];
      let published = false;
      for (const mediaCreationId of medias) {
        const publishStory = async () => {
          const { id: mediaId } = await (
            await this.fetch(
              `https://${type}/v20.0/${id}/media_publish?creation_id=${mediaCreationId}&access_token=${accessToken}&field=id`,
              {
                method: 'POST',
              },
              this.identifier
            )
          ).json();
          return mediaId;
        };
        // Only the first story may surface a retriable throttle: once a story
        // is live, a later retriable error would make Inngest replay the loop
        // and publish the earlier stories again.
        const mediaId = published
          ? await this.fetchAfterWrite(publishStory)
          : await publishStory();
        published = true;

        // The story is already published. A failed permalink read must not
        // fail the step and replay media_publish.
        const permalink = await this.fetchPermalinkAfterPublish(
          `https://${type}/v20.0/${mediaId}?fields=permalink&access_token=${
            userToken || accessToken
          }`
        );
        storyReleases.push({ postId: mediaId, releaseURL: permalink ?? null });
      }

      const finalRelease = storyReleases[storyReleases.length - 1];
      return [
        {
          id: firstPost.id,
          postId: finalRelease?.postId ?? '',
          releaseURL: finalRelease?.releaseURL ?? '',
          status: 'success',
          ...(storyReleases.length > 1
            ? { additionalReleases: storyReleases.slice(0, -1) }
            : {}),
        },
      ];
    } else if (medias.length === 1) {
      const { id: mediaId } = await (
        await this.fetch(
          `https://${type}/v20.0/${id}/media_publish?creation_id=${medias[0]}&access_token=${accessToken}&field=id`,
          {
            method: 'POST',
          },
          this.identifier
        )
      ).json();

      const permalink = await this.fetchPermalinkAfterPublish(
        `https://${type}/v20.0/${mediaId}?fields=permalink&access_token=${
          userToken || accessToken
        }`
      );

      return [
        {
          id: firstPost.id,
          postId: mediaId,
          releaseURL: permalink,
          status: 'success',
        },
      ];
    } else {
      const { id: containerId, ...all3 } = await (
        await this.fetch(
          `https://${type}/v20.0/${id}/media?caption=${encodeURIComponent(
            firstPost?.message
          )}&media_type=CAROUSEL&children=${encodeURIComponent(
            medias.join(',')
          )}&access_token=${accessToken}`,
          {
            method: 'POST',
          },
          this.identifier
        )
      ).json();

      let status = 'IN_PROGRESS';
      let pollAttempts = 0;
      while (
        status === 'IN_PROGRESS' &&
        pollAttempts < INSTAGRAM_MAX_CAROUSEL_CONTAINER_POLL_ATTEMPTS
      ) {
        const { status_code } = await (
          await this.fetch(
            `https://${type}/v20.0/${containerId}?fields=status_code&access_token=${
              userToken || accessToken
            }`,
            undefined,
            this.identifier,
            0,
            true
          )
        ).json();
        status = status_code;
        pollAttempts++;
        if (status === 'IN_PROGRESS') {
          await timer(30000);
        }
      }
      if (status === 'IN_PROGRESS') {
        throw new Error(
          `Instagram carousel container status polling exceeded ${INSTAGRAM_MAX_CAROUSEL_CONTAINER_POLL_ATTEMPTS} attempts`
        );
      }

      const { id: mediaId, ...all4 } = await (
        await this.fetch(
          `https://${type}/v20.0/${id}/media_publish?creation_id=${containerId}&access_token=${accessToken}&field=id`,
          {
            method: 'POST',
          },
          this.identifier
        )
      ).json();

      const permalink = await this.fetchPermalinkAfterPublish(
        `https://${type}/v20.0/${mediaId}?fields=permalink&access_token=${
          userToken || accessToken
        }`
      );

      return [
        {
          id: firstPost.id,
          postId: mediaId,
          releaseURL: permalink,
          status: 'success',
        },
      ];
    }
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    token: string,
    postDetails: PostDetails<InstagramDto>[],
    integration: Integration,
    clientInformation?: ClientInformation,
    type = 'graph.facebook.com'
  ): Promise<PostResponse[]> {
    const [accessToken, userToken] = token.split('___');
    const [commentPost] = postDetails;

    // A thread follow-up replies to the previous comment; the first one
    // comments on the post itself.
    const endpoint = lastCommentId
      ? `https://${type}/v20.0/${lastCommentId}/replies`
      : `https://${type}/v20.0/${postId}/comments`;

    const { id: commentId } = await (
      await this.fetch(
        `${endpoint}?message=${encodeURIComponent(
          commentPost.message
        )}&access_token=${accessToken}`,
        {
          method: 'POST',
        },
        this.identifier
      )
    ).json();

    // Get the permalink from the parent post. The comment is already public, so
    // a failed read must not fail the step and duplicate it.
    const permalink = await this.fetchPermalinkAfterPublish(
      `https://${type}/v20.0/${postId}?fields=permalink&access_token=${
        userToken || accessToken
      }`
    );

    return [
      {
        id: commentPost.id,
        postId: commentId,
        releaseURL: permalink,
        status: 'success',
      },
    ];
  }

  private setTitle(name: string) {
    switch (name) {
      case 'likes': {
        return 'Likes';
      }

      case 'followers': {
        return 'Followers';
      }

      case 'reach': {
        return 'Reach';
      }

      case 'follower_count': {
        return 'Follower Count';
      }

      case 'views': {
        return 'Views';
      }

      case 'comments': {
        return 'Comments';
      }

      case 'shares': {
        return 'Shares';
      }

      case 'saves': {
        return 'Saves';
      }

      case 'replies': {
        return 'Replies';
      }
    }

    return '';
  }

  async analytics(
    id: string,
    token: string,
    date: number,
    clientInformation?: ClientInformation,
    options?: AnalyticsWindowOptions
  ): Promise<AnalyticsData[]> {
    const graphHost = clientInformation?.instanceUrl || 'graph.facebook.com';
    const [accessToken] = token.split('___');
    // Bound every call to a small window of day requests. Callers that need
    // older history pass options.offsetDays (durable backfill batches),
    // instead of one 90–400 day sequential Graph burst.
    const requestedDays = Number.isFinite(date) ? Math.max(0, Math.floor(date)) : 0;
    const days = Math.min(requestedDays, INSTAGRAM_ANALYTICS_MAX_WINDOW_DAYS);
    const offsetDays = Number.isFinite(options?.offsetDays)
      ? Math.max(0, Math.floor(options!.offsetDays!))
      : 0;
    const end = dayjs().startOf('day').subtract(offsetDays, 'day');
    const start = end.subtract(days, 'day');
    const until = end.unix();
    const since = start.unix();

    const analytics: AnalyticsData[] = [];
    try {
      const { data } = await (
        await this.fetch(
          `https://${graphHost}/v21.0/${id}/insights?metric=follower_count,reach&access_token=${accessToken}&period=day&since=${since}&until=${until}`,
          {},
          `instagram analytics series (${id})`
        )
      ).json();

      analytics.push(
        ...(data?.map((d: any) => ({
          label: this.setTitle(d.name),
          data: d.values.map((v: any) => ({
            total: v.value,
            date: dayjs(v.end_time).format('YYYY-MM-DD'),
          })),
        })) || [])
      );
    } catch (err) {
      // Auth failures must bubble up so the caller refreshes/reconnects the
      // channel. Non-auth failures return whatever was already collected.
      if (isRefreshTokenError(err)) throw err;
      this.logger.warn('Instagram analytics series request failed', {
        integrationId: id,
        error: redactError((err as Error)?.message ?? '', 240),
      });
      return analytics;
    }

    // likes/views/comments/shares/saves/replies are total_value-only metrics
    // on this endpoint: a multi-day request returns ONE aggregate for the whole
    // range. Ask for a one-day window per day instead, so each stored point is
    // the activity for that day rather than the whole range re-stamped on today.
    const dailyTotals = new Map<
      string,
      { label: string; data: { total: string; date: string }[] }
    >();
    let cursor = start;
    while (cursor.isBefore(end) || cursor.isSame(end, 'day')) {
      try {
        const { data: totals } = await (
          await this.fetch(
            `https://${graphHost}/v21.0/${id}/insights?metric_type=total_value&metric=likes,views,comments,shares,saves,replies&access_token=${accessToken}&period=day&since=${cursor
              .startOf('day')
              .unix()}&until=${cursor.endOf('day').unix()}`,
            {},
            `instagram analytics daily (${id}) ${cursor.format('YYYY-MM-DD')}`
          )
        ).json();

        const day = cursor.format('YYYY-MM-DD');
        for (const d of totals || []) {
          const label = this.setTitle(d.name);
          if (!label || d.total_value?.value === undefined) continue;
          const entry = dailyTotals.get(label) || { label, data: [] };
          entry.data.push({
            total: String(d.total_value.value),
            date: day,
          });
          dailyTotals.set(label, entry);
        }
      } catch (err) {
        if (isRefreshTokenError(err)) throw err;
        // Keep every day already fetched (and the series data) instead of
        // discarding the whole window because one day was throttled/failed.
        this.logger.warn('Instagram analytics daily request failed', {
          integrationId: id,
          day: cursor.format('YYYY-MM-DD'),
          error: redactError((err as Error)?.message ?? '', 240),
        });
        break;
      }

      cursor = cursor.add(1, 'day');
    }

    analytics.push(...dailyTotals.values());

    return analytics;
  }

  music(accessToken: string, data: { q: string }) {
    return this.fetch(
      `https://graph.facebook.com/v20.0/music/search?q=${encodeURIComponent(
        data.q
      )}&access_token=${accessToken}`,
      {},
      this.identifier
    );
  }

  async postAnalytics(
    integrationId: string,
    token: string,
    postId: string,
    date: number,
    clientInformation?: ClientInformation
  ): Promise<AnalyticsData[]> {
    const graphHost = clientInformation?.instanceUrl || 'graph.facebook.com';
    const [accessToken, userToken] = token.split('___');
    const today = dayjs().format('YYYY-MM-DD');

    try {
      // Fetch media insights from Instagram Graph API
      const { data } = await (
        await this.fetch(
          `https://${graphHost}/v21.0/${postId}/insights?metric=views,reach,saved,likes,comments,shares&access_token=${accessToken}`,
          {},
          this.identifier
        )
      ).json();

      if (!data || data.length === 0) {
        return [];
      }

      const result: AnalyticsData[] = [];

      for (const metric of data) {
        const value = metric.values?.[0]?.value;
        if (value === undefined) continue;

        let label = '';

        switch (metric.name) {
          case 'views':
            label = 'Views';
            break;
          case 'reach':
            label = 'Reach';
            break;
          case 'engagement':
            label = 'Engagement';
            break;
          case 'saved':
            label = 'Saves';
            break;
          case 'likes':
            label = 'Likes';
            break;
          case 'comments':
            label = 'Comments';
            break;
          case 'shares':
            label = 'Shares';
            break;
        }

        if (label) {
          result.push({
            label,
            data: [{ total: String(value), date: today }],
          });
        }
      }

      return result;
    } catch (err) {
      this.logger.error(
        `Error fetching Instagram post analytics: ${redactError(
          (err as Error)?.message || String(err),
          240
        )}`
      );
      return [];
    }
  }

  // Instagram comments expose no likes edge (unlike Facebook Page comments), so
  // the inbox must not offer a Like action that can only fail. Re-enable only if
  // Meta documents a supported comment-like endpoint.
  override get commentsCapabilities() {
    return { read: true, reply: true, like: false };
  }

  async fetchComments(
    id: string,
    accessToken: string,
    postId: string,
    cursor: string | undefined,
    _integration: Integration,
    _clientInformation?: ClientInformation,
    graphHost: string | Record<string, any> = 'graph.facebook.com'
  ): Promise<{ comments: SocialCommentDTO[]; nextCursor?: string }> {
    const host = typeof graphHost === 'string' ? graphHost : 'graph.facebook.com';
    try {
      const pageAccessToken = instagramPageAccessToken(accessToken);
      // Instagram comments expose the IG Comment shape, not the Facebook
      // Comment shape: text/timestamp/from{id,username}/replies. Requesting
      // Facebook-only fields (message, created_time, reply_count, user_likes)
      // makes Graph reject the whole request with error #100.
      let url = `https://${host}/v20.0/${postId}/comments?access_token=${pageAccessToken}&fields=id,text,timestamp,like_count,replies,from{id,username}&limit=50`;

      if (cursor) {
        url += `&after=${cursor}`;
      }

      const response = await this.fetch(url, {}, this.identifier);
      const json = await response.json() as any;

      // An empty list is authoritative for comment reconciliation, so only a
      // real data array may produce one. A 2xx error envelope or a body without
      // `data` must throw, otherwise the sync treats it as proof that every
      // stored comment was deleted (agents/providers/social.md §7).
      if (json?.error) {
        const raw = JSON.stringify(json);
        throw new BadBody(
          this.identifier,
          raw,
          '{}',
          instagramOAuthErrorDetail(raw) || 'Instagram comment fetch failed'
        );
      }

      if (!Array.isArray(json?.data)) {
        throw new BadBody(
          this.identifier,
          JSON.stringify(json),
          '{}',
          'Instagram comment fetch returned a malformed response'
        );
      }

      const data = json.data;

      const comments: SocialCommentDTO[] = data.map((item: any) => {
        const username = item.from?.username || '';
        const replies = Array.isArray(item.replies)
          ? item.replies
          : item.replies?.data;

        return {
          platformCommentId: item.id,
          parentPlatformCommentId: undefined as string | undefined,
          author: {
            id: item.from?.id || '',
            name: username,
            username: username || undefined,
            profileUrl: username
              ? `https://www.instagram.com/${username}`
              : undefined,
          },
          content: item.text || '',
          createdAt: item.timestamp || '',
          likeCount: item.like_count || 0,
          replyCount: replies?.length ?? 0,
        };
      });

      const nextCursor = json?.paging?.cursors?.after;

      return { comments, nextCursor };
    } catch (err) {
      throw err;
    }
  }

  async createComment(
    id: string,
    accessToken: string,
    postId: string,
    message: string,
    integration: Integration,
    _clientInformation?: ClientInformation,
    type = 'graph.facebook.com'
  ) {
    try {
      // Facebook-login tokens are stored as `pageToken___userToken`; the comment
      // APIs need the page token. Standalone tokens have no delimiter and pass
      // through unchanged.
      const [pageAccessToken] = accessToken.split('___');

      // Root comments are created on the media object. The /{commentId}/replies
      // endpoint only accepts an actual comment id.
      const response = await this.fetch(
        `https://${type}/v20.0/${postId}/comments?message=${encodeURIComponent(
          message
        )}&access_token=${pageAccessToken}`,
        {
          method: 'POST',
        },
        this.identifier
      );

      const json = await response.json() as any;
      if (!json?.id) {
        throw new BadBody(
          this.identifier,
          JSON.stringify(json),
          '{}',
          'Instagram createComment returned no comment id'
        );
      }

      return {
        platformCommentId: json.id,
        author: {
          id: integration.internalId,
          name: integration.name,
          username: integration.profile,
          picture: integration.picture,
        },
        content: message,
        createdAt: new Date().toISOString(),
      };
    } catch (err) {
      this.logger.error(
        `Instagram createComment error: ${redactError(
          (err as Error)?.message || String(err),
          240
        )}`
      );
      throw err;
    }
  }

  async replyToComment(
    id: string,
    accessToken: string,
    postId: string,
    parentCommentId: string,
    message: string,
    integration: Integration,
    _clientInformation?: ClientInformation,
    graphHost: string | Record<string, any> = 'graph.facebook.com'
  ) {
    const host = typeof graphHost === 'string' ? graphHost : 'graph.facebook.com';
    try {
      const pageAccessToken = instagramPageAccessToken(accessToken);
      const response = await this.fetch(
        `https://${host}/v20.0/${parentCommentId}/replies?access_token=${pageAccessToken}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ message }),
        },
        this.identifier
      );

      const json = await response.json() as any;
      if (!json?.id) {
        throw new BadBody(
          this.identifier,
          JSON.stringify(json),
          '{}',
          'Instagram replyToComment returned no comment id'
        );
      }

      return {
        platformCommentId: json.id,
        parentPlatformCommentId: parentCommentId,
        author: {
          id: integration.internalId,
          name: integration.name,
          username: integration.profile,
          picture: integration.picture,
        },
        content: message,
        createdAt: new Date().toISOString(),
      };
    } catch (err) {
      this.logger.error(
        `Instagram replyToComment error: ${redactError(
          (err as Error)?.message || String(err),
          240
        )}`
      );
      throw err;
    }
  }
}
