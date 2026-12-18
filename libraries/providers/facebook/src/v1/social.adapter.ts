import {
  AnalyticsData,
  AuthTokenDetails,
  ChannelSetupDescriptor,
  ClientInformation,
  DeletePostDetails,
  PostDetails,
  PostRelease,
  PostResponse,
  SocialCommentDTO,
  SocialProvider,
} from '@postmill-ai/provider-kernel';
import { makeId, makeOauthState } from '@postmill-ai/provider-kernel';
import dayjs from 'dayjs';
import {
  BadBody,
  SocialAbstract,
  ValidityMedia,
} from '@postmill-ai/provider-kernel';
import { FacebookDto } from '@postmill-ai/provider-kernel';
import { DribbbleDto } from '@postmill-ai/provider-kernel';
import { Integration } from '@prisma/client';
import { hasExtension } from '@postmill-ai/helpers/utils/has.extension';
import { timer } from '@postmill-ai/helpers/utils/timer';
import { Rules } from '@postmill-ai/provider-kernel';
import { Logger } from '@nestjs/common';
import {
  isMetaGraphTokenError,
  redactError,
  runSocialDelete,
} from '@postmill-ai/provider-kernel';

import { metadata as providerMetadata } from './metadata';
@Rules(
  "Facebook posts can be text only, or include photos or a video. If it's a story, it must have at least one attachment (photo or video), and each media is published as a separate story."
)
export class FacebookProvider extends SocialAbstract implements SocialProvider {
  identifier = 'facebook';
  name = 'Facebook Page';
  isBetweenSteps = true;
  scopes = [
    'pages_show_list',
    'business_management',
    'pages_manage_posts',
    'pages_manage_engagement',
    'pages_read_engagement',
    'read_insights',
  ];
  override maxConcurrentJob = 500; // Facebook has reasonable rate limits
  private readonly logger = new Logger(FacebookProvider.name);
  private readonly MAX_PAGE_DEPTH = 50; // cap pagination loops
  editor = 'normal' as const;
  maxLength() {
    return 63206;
  }
  dto = FacebookDto;

  // Beginner-friendly setup metadata for the per-tenant "Add channel" form.
  // The default callback URL is computed by the catalog
  // (IntegrationManager.getSocialProviderCatalog) — do NOT hardcode it here.
  override setupDescriptor: ChannelSetupDescriptor = {
    authType: 'oauth2',
    credentialFields: [
      {
        key: 'clientId',
        label: 'App ID',
        placeholder: 'e.g. 1234567890123456',
        help: 'Meta for Developers → your app → App settings → Basic',
      },
      {
        key: 'clientSecret',
        label: 'App Secret',
        secret: true,
        help: 'Meta for Developers → your app → App settings → Basic',
      },
      {
        // Extra keys (not clientId/clientSecret) persist into the org config's
        // encrypted additionalConfig JSON; optional = empty is not persisted.
        key: 'configId',
        label: 'Configuration ID',
        optional: true,
        help: 'Meta for Developers → your app → Facebook Login for Business → Configurations (only needed when your app uses Facebook Login for Business; leave empty for classic Facebook Login)',
      },
    ],
    portalUrl: 'https://developers.facebook.com/apps',
    portalLabel: 'Meta for Developers',
    callbackInstructions:
      'In Meta for Developers → your app, add the "Facebook Login" product, then open Facebook Login → Settings and paste this URL into "Valid OAuth Redirect URIs".',
    setupSteps: [
      'Open Meta for Developers and create an app (type "Business"), or pick an existing one.',
      'Add the "Facebook Login" product to the app (or "Facebook Login for Business" — the only option on new apps).',
      'Under Facebook Login → Settings, add the Callback URL shown below to "Valid OAuth Redirect URIs".',
      'Copy the App ID and App Secret from App settings → Basic into the fields below.',
      'Facebook Login for Business only: create a Configuration under Facebook Login for Business → Configurations and paste its ID into "Configuration ID" below (replaces the permission scopes).',
    ],
  };

  override async checkValidity(
    [firstPost]: Array<ValidityMedia[]>,
    settings: any
  ): Promise<string | true> {
    if (settings?.post_type === 'story') {
      if (!firstPost?.length) {
        return 'Story should have at least one media';
      }
    }
    return true;
  }

  override handleErrors(
    body: string,
    status: number
  ):
    | {
        type: 'refresh-token' | 'bad-body';
        value: string;
      }
    | undefined {
    // Access token validation errors - require re-authentication. Graph reports
    // these as code 190 with messages that vary, so match the code, not one
    // specific message.
    if (isMetaGraphTokenError(body)) {
      return {
        type: 'refresh-token' as const,
        value: 'Please re-authenticate your Facebook account',
      };
    }

    if (body.indexOf('REVOKED_ACCESS_TOKEN') > -1) {
      return {
        type: 'refresh-token' as const,
        value: 'Access token has been revoked, please re-authenticate',
      };
    }

    if (body.indexOf('1366046') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Photos should be smaller than 4 MB and saved as JPG, PNG',
      };
    }

    if (body.indexOf('1390008') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'You are posting too fast, please slow down',
      };
    }

    // Content policy violations
    if (body.indexOf('1346003') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Content flagged as abusive by Facebook',
      };
    }

    if (body.indexOf('1404006') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          "We couldn't post your comment, A security check in facebook required to proceed.",
      };
    }

    if (body.indexOf('2069019') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Invalid file',
      }
    }

    if (body.indexOf('1404102') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Content violates Facebook Community Standards',
      };
    }

    // Permission errors
    if (body.indexOf('1404078') > -1) {
      return {
        type: 'refresh-token' as const,
        value: 'Page publishing authorization required, please re-authenticate',
      };
    }

    if (body.indexOf('1366051') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'These photos were already posted.',
      };
    }

    if (body.indexOf('1609008') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Cannot post Facebook.com links',
      };
    }

    // Parameter validation errors
    if (body.indexOf('2061006') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Invalid URL format in post content',
      };
    }

    if (body.indexOf('1349125') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Invalid content format',
      };
    }

    if (body.indexOf('1404112') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'For security reasons, your account has limited access to the site for a few days',
      };
    }

    if (body.indexOf('Name parameter too long') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Post content is too long',
      };
    }

    // Service errors - checking specific subcodes first
    if (body.indexOf('1363047') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Facebook service temporarily unavailable',
      };
    }

    if (body.indexOf('1609010') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Facebook service temporarily unavailable',
      };
    }

    if (body.indexOf('4854002') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'Confirm your identity before you can publish as this Page. Open the Facebook app on your phone and follow the instructions',
      };
    }
    if (body.indexOf('(#100) No permission to publish the video') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Facebook return: No permission to publish the video',
      };
    }
    if (body.indexOf('490') > -1) {
      return {
        type: 'refresh-token' as const,
        value: 'Access token expired, please re-authenticate',
      };
    }

    if (status === 401) {
      return {
        type: 'bad-body' as const,
        value:
          'An unknown error occurred, please try again later or contact support',
      };
    }

    return undefined;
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
          `${process.env.FRONTEND_URL}/integrations/social/facebook`
        )}` +
        `&state=${state}` +
        (configId
          ? `&config_id=${encodeURIComponent(configId)}`
          : `&scope=${this.scopes.join(',')}`),
      codeVerifier: makeId(10),
      state,
    };
  }

  async reConnect(
    id: string,
    requiredId: string,
    accessToken: string
  ): Promise<Omit<AuthTokenDetails, 'refreshToken' | 'expiresIn'>> {
    const information = await this.fetchPageInformation(accessToken, {
      page: requiredId,
    });

    return {
      id: information.id,
      name: information.name,
      accessToken: information.access_token,
      picture: information.picture,
      username: information.username,
    };
  }

  async authenticate(
    params: {
      code: string;
      codeVerifier: string;
      refresh?: string;
    },
    clientInformation?: ClientInformation
  ) {
    const getAccessToken = await (
      await this.fetch(
        'https://graph.facebook.com/v20.0/oauth/access_token' +
          `?client_id=${clientInformation?.client_id || ''}` +
          `&redirect_uri=${encodeURIComponent(
            `${process.env.FRONTEND_URL}/integrations/social/facebook${
              params.refresh ? `?refresh=${params.refresh}` : ''
            }`
          )}` +
          `&client_secret=${clientInformation?.client_secret || ''}` +
          `&code=${params.code}`,
        {},
        this.identifier
      )
    ).json();

    const { access_token } = await (
      await this.fetch(
        'https://graph.facebook.com/v20.0/oauth/access_token' +
          '?grant_type=fb_exchange_token' +
          `&client_id=${clientInformation?.client_id || ''}` +
          `&client_secret=${clientInformation?.client_secret || ''}` +
          `&fb_exchange_token=${getAccessToken.access_token}&fields=access_token,expires_in`,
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

  async pages(accessToken: string) {
    const seenIds = new Set<string>();
    const allPages: any[] = [];

    const fetchPaginated = async (startUrl: string) => {
      let nextUrl: string | undefined = startUrl;
      let pageCount = 0;
      while (nextUrl && pageCount < this.MAX_PAGE_DEPTH) {
        pageCount++;
        const response = await (
          await this.fetch(nextUrl, {}, this.identifier)
        ).json();
        if (response.data) {
          for (const page of response.data) {
            if (!seenIds.has(page.id)) {
              seenIds.add(page.id);
              allPages.push(page);
            }
          }
        }
        nextUrl = response.paging?.next;
      }
    };

    // Fetch pages the user explicitly shared during the OAuth dialog
    await fetchPaginated(
      `https://graph.facebook.com/v20.0/me/accounts?fields=id,username,name,access_token,picture.type(large)&limit=100&access_token=${accessToken}`
    );

    // Also fetch pages via Business Manager API to discover pages
    // not selected during the OAuth page selection step
    try {
      let bizUrl:
        | string
        | undefined = `https://graph.facebook.com/v20.0/me/businesses?access_token=${accessToken}`;

      let bizPageCount = 0;
      while (bizUrl && bizPageCount < this.MAX_PAGE_DEPTH) {
        bizPageCount++;
        const bizResponse = await (
          await this.fetch(bizUrl, {}, this.identifier)
        ).json();
        if (bizResponse.data) {
          for (const business of bizResponse.data) {
            try {
              await fetchPaginated(
                `https://graph.facebook.com/v20.0/${business.id}/owned_pages?fields=id,username,name,access_token,picture.type(large)&limit=100&access_token=${accessToken}`
              );
            } catch {
              // Continue with other businesses
            }

            try {
              await fetchPaginated(
                `https://graph.facebook.com/v20.0/${business.id}/client_pages?fields=id,username,name,access_token,picture.type(large)&limit=100&access_token=${accessToken}`
              );
            } catch {
              // Continue with other businesses
            }
          }
        }
        bizUrl = bizResponse.paging?.next;
      }
    } catch {
      // Business Manager API not available for all users
    }

    return allPages;
  }

  async fetchPageInformation(accessToken: string, data: { page: string }) {
    const pageId = data.page;
    const fields = 'id,username,name,access_token,picture.type(large)';

    const searchPaginated = async (startUrl: string) => {
      let url: string | undefined = startUrl;
      let pageCount = 0;
      while (url && pageCount < this.MAX_PAGE_DEPTH) {
        pageCount++;
        const response = await (
          await this.fetch(url, {}, this.identifier)
        ).json();
        if (response.data) {
          const page = response.data.find(
            (p: any) => String(p.id) === String(pageId)
          );
          if (page) {
            return {
              id: page.id,
              name: page.name,
              access_token: page.access_token,
              picture: page.picture?.data?.url || '',
              username: page.username,
            };
          }
        }
        url = response.paging?.next;
      }
      return null;
    };

    // 1. Check /me/accounts
    const fromAccounts = await searchPaginated(
      `https://graph.facebook.com/v20.0/me/accounts?fields=${fields}&limit=100&access_token=${accessToken}`
    );
    if (fromAccounts) return fromAccounts;

    // 2. Check Business Manager owned_pages and client_pages
    try {
      let bizUrl:
        | string
        | undefined = `https://graph.facebook.com/v20.0/me/businesses?access_token=${accessToken}`;

      let bizPageCount = 0;
      while (bizUrl && bizPageCount < this.MAX_PAGE_DEPTH) {
        bizPageCount++;
        const bizResponse = await (
          await this.fetch(bizUrl, {}, this.identifier)
        ).json();
        if (bizResponse.data) {
          for (const business of bizResponse.data) {
            try {
              const fromOwned = await searchPaginated(
                `https://graph.facebook.com/v20.0/${business.id}/owned_pages?fields=${fields}&limit=100&access_token=${accessToken}`
              );
              if (fromOwned) return fromOwned;
            } catch {
              // Continue with other businesses
            }

            try {
              const fromClient = await searchPaginated(
                `https://graph.facebook.com/v20.0/${business.id}/client_pages?fields=${fields}&limit=100&access_token=${accessToken}`
              );
              if (fromClient) return fromClient;
            } catch {
              // Continue with other businesses
            }
          }
        }
        bizUrl = bizResponse.paging?.next;
      }
    } catch {
      // Business Manager API not available for all users
    }

    throw new Error('Page not found in your accounts');
  }

  async deletePost(
    _id: string,
    accessToken: string,
    postDetails: DeletePostDetails
  ) {
    return runSocialDelete(() =>
      this.fetch(
        `https://graph.facebook.com/v20.0/${encodeURIComponent(
          postDetails.releaseId
        )}?access_token=${encodeURIComponent(accessToken)}`,
        { method: 'DELETE' },
        this.identifier
      )
    );
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<FacebookDto>[]
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const isStory = firstPost?.settings?.post_type === 'story';

    let finalId = '';
    let finalUrl = '';
    let additionalReleases: PostRelease[] | undefined;
    if (isStory) {
      const storyReleases: PostRelease[] = [];
      let published = false;
      for (const media of firstPost?.media || []) {
        const isVideoStory = hasExtension(media.path, 'mp4');
        const publishStory = async () => {
          if (isVideoStory) {
            const { video_id, upload_url } = await (
              await this.fetch(
                `https://graph.facebook.com/v20.0/${id}/video_stories?upload_phase=start&access_token=${accessToken}`,
                {
                  method: 'POST',
                },
                this.identifier
              )
            ).json();

            await this.fetch(
              upload_url,
              {
                method: 'POST',
                headers: {
                  Authorization: `OAuth ${accessToken}`,
                  file_url: media.path,
                },
              },
              this.identifier
            );

            let videoStatus = 'in_progress';
            while (videoStatus !== 'ready') {
              const { status } = await (
                await this.fetch(
                  `https://graph.facebook.com/v20.0/${video_id}?fields=status&access_token=${accessToken}`,
                  undefined,
                  this.identifier,
                  0,
                  true
                )
              ).json();
              videoStatus = status?.video_status || 'in_progress';
              if (videoStatus === 'error') {
                throw new Error('Video processing failed');
              }
              if (videoStatus !== 'ready') {
                await timer(10000);
              }
            }

            const { post_id: storyPostId } = await (
              await this.fetch(
                `https://graph.facebook.com/v20.0/${id}/video_stories?upload_phase=finish&video_id=${video_id}&access_token=${accessToken}`,
                {
                  method: 'POST',
                },
                this.identifier
              )
            ).json();

            return storyPostId;
          }

          const { id: photoId } = await (
            await this.fetch(
              `https://graph.facebook.com/v20.0/${id}/photos?access_token=${accessToken}`,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  url: media.path,
                  published: false,
                }),
              },
              this.identifier
            )
          ).json();

          const { post_id: storyPostId } = await (
            await this.fetch(
              `https://graph.facebook.com/v20.0/${id}/photo_stories?photo_id=${photoId}&access_token=${accessToken}`,
              {
                method: 'POST',
              },
              this.identifier
            )
          ).json();

          return storyPostId;
        };

        // Only the first story may surface a retriable throttle: once a story
        // is live, a later retriable error would make Inngest replay the loop
        // and publish the earlier stories again.
        const createdPostId = published
          ? await this.fetchAfterWrite(publishStory)
          : await publishStory();
        published = true;
        storyReleases.push({
          postId: createdPostId,
          releaseURL: `https://www.facebook.com/stories/${createdPostId}`,
        });
      }

      const finalRelease = storyReleases[storyReleases.length - 1];
      finalId = finalRelease?.postId ?? '';
      finalUrl = finalRelease?.releaseURL ?? '';
      additionalReleases = storyReleases.slice(0, -1);
    } else if (hasExtension(firstPost?.media?.[0]?.path, 'mp4')) {
      const {
        id: videoId,
        permalink_url,
        ...all
      } = await (
        await this.fetch(
          `https://graph.facebook.com/v20.0/${id}/videos?access_token=${accessToken}&fields=id,permalink_url`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              file_url: firstPost?.media?.[0]?.path!,
              description: firstPost.message,
              published: true,
            }),
          },
          this.identifier
        )
      ).json();

      finalUrl = 'https://www.facebook.com/reel/' + videoId;
      finalId = videoId;
    } else {
      const uploadPhotos = !firstPost?.media?.length
        ? []
        : await Promise.all(
            firstPost.media.map(async (media) => {
              const { id: photoId } = await (
                await this.fetch(
                  `https://graph.facebook.com/v20.0/${id}/photos?access_token=${accessToken}`,
                  {
                    method: 'POST',
                    headers: {
                      'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({
                      url: media.path,
                      published: false,
                    }),
                  },
                  this.identifier
                )
              ).json();

              return { media_fbid: photoId };
            })
          );

      const {
        id: postId,
        permalink_url,
        ...all
      } = await (
        await this.fetch(
          `https://graph.facebook.com/v20.0/${id}/feed?access_token=${accessToken}&fields=id,permalink_url`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              ...(uploadPhotos?.length ? { attached_media: uploadPhotos } : {}),
              ...(firstPost?.settings?.url
                ? { link: firstPost.settings.url }
                : {}),
              message: firstPost.message,
              published: true,
            }),
          },
          this.identifier
        )
      ).json();

      finalUrl = permalink_url;
      finalId = postId;
    }

    return [
      {
        id: firstPost.id,
        postId: finalId,
        releaseURL: finalUrl,
        status: 'success',
        ...(additionalReleases?.length ? { additionalReleases } : {}),
      },
    ];
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails<FacebookDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [commentPost] = postDetails;
    const replyToId = lastCommentId || postId;

    const data = await (
      await this.fetch(
        `https://graph.facebook.com/v20.0/${replyToId}/comments?access_token=${accessToken}&fields=id,permalink_url`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            ...(commentPost.media?.length
              ? { attachment_url: commentPost.media[0].path }
              : {}),
            message: commentPost.message,
          }),
        },
        this.identifier
      )
    ).json();

    return [
      {
        id: commentPost.id,
        postId: data.id,
        releaseURL: data.permalink_url,
        status: 'success',
      },
    ];
  }

  async analytics(
    id: string,
    accessToken: string,
    date: number
  ): Promise<AnalyticsData[]> {
    const until = dayjs().endOf('day').unix();
    const since = dayjs().subtract(date, 'day').unix();

    const { data } = await (
      await this.fetch(
        `https://graph.facebook.com/v20.0/${id}/insights?metric=page_impressions_unique,page_posts_impressions_unique,page_post_engagements,page_daily_follows,page_video_views&access_token=${accessToken}&period=day&since=${since}&until=${until}`,
        {},
        this.identifier
      )
    ).json();

    return (
      data?.map((d: any) => ({
        label:
          d.name === 'page_impressions_unique'
            ? 'Page Impressions'
            : d.name === 'page_post_engagements'
            ? 'Posts Engagement'
            : d.name === 'page_daily_follows'
            ? 'Page followers'
            : d.name === 'page_video_views'
            ? 'Videos views'
            : 'Posts Impressions',
        data: d?.values?.map((v: any) => ({
          total: v.value,
          date: dayjs(v.end_time).format('YYYY-MM-DD'),
        })),
      })) || []
    );
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');

    try {
      // Fetch post insights from Facebook Graph API
      const { data } = await (
        await this.fetch(
          `https://graph.facebook.com/v20.0/${postId}/insights?metric=post_impressions_unique,post_reactions_by_type_total,post_clicks,post_clicks_by_type&access_token=${accessToken}`,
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
        let total = '';

        switch (metric.name) {
          case 'post_impressions_unique':
            label = 'Impressions';
            total = String(value);
            break;
          case 'post_clicks':
            label = 'Clicks';
            total = String(value);
            break;
          case 'post_clicks_by_type':
            // This returns an object with click types
            if (typeof value === 'object') {
              const totalClicks = Object.values(
                value as Record<string, number>
              ).reduce((sum: number, v: number) => sum + v, 0);
              label = 'Clicks by Type';
              total = String(totalClicks);
            }
            break;
          case 'post_reactions_by_type_total':
            // This returns an object with reaction types
            if (typeof value === 'object') {
              const totalReactions = Object.values(
                value as Record<string, number>
              ).reduce((sum: number, v: number) => sum + v, 0);
              label = 'Reactions';
              total = String(totalReactions);
            }
            break;
        }

        if (label) {
          result.push({
            label,
            data: [{ total, date: today }],
          });
        }
      }

      return result;
    } catch (err) {
      this.logger.warn('Error fetching Facebook post analytics');
      return [];
    }
  }

  override get commentsCapabilities() {
    return { read: true, reply: true, like: true };
  }

  async fetchComments(
    id: string,
    accessToken: string,
    postId: string,
    cursor: string | undefined,
    integration: Integration
  ): Promise<{ comments: SocialCommentDTO[]; nextCursor?: string }> {
    try {
      let url = `https://graph.facebook.com/v20.0/${postId}/comments?access_token=${accessToken}&fields=id,message,from{id,name,picture},created_time,like_count,comment_count,user_likes&limit=50`;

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
        const detail = typeof json.error?.message === 'string' && json.error.message.trim();
        throw new BadBody(
          this.identifier,
          JSON.stringify(json),
          '{}',
          detail || 'Facebook comment fetch failed'
        );
      }

      if (!Array.isArray(json?.data)) {
        throw new BadBody(
          this.identifier,
          JSON.stringify(json),
          '{}',
          'Facebook comment fetch returned a malformed response'
        );
      }

      const data = json.data;

      const comments: SocialCommentDTO[] = data.map((el: any) => ({
        platformCommentId: el.id,
        author: {
          id: el.from?.id || '',
          name: el.from?.name || '',
          picture: el.from?.picture?.data?.url,
        },
        content: el.message || '',
        createdAt: el.created_time,
        likeCount: el.like_count,
        replyCount: el.comment_count,
        likedByMe: el.user_likes,
        raw: el,
      }));

      const nextCursor = json?.paging?.cursors?.after;

      return { comments, nextCursor };
    } catch (err) {
      throw err;
    }
  }

  async replyToComment(
    id: string,
    accessToken: string,
    postId: string,
    parentCommentId: string,
    message: string,
    integration: Integration
  ) {
    try {
      // Both post-level and comment-level replies are created through the
      // target object's /comments edge. The /replies edge is read-only.
      const response = await this.fetch(
        `https://graph.facebook.com/v20.0/${parentCommentId}/comments?access_token=${accessToken}`,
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

      return {
        platformCommentId: json.id || '',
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
        `Facebook replyToComment error: ${redactError(
          (err as Error)?.message || 'unknown',
          500
        )}`
      );
      return {
        platformCommentId: '',
        parentPlatformCommentId: parentCommentId,
        author: {
          id: integration?.internalId || '',
          name: integration?.name || '',
          username: integration?.profile || '',
        },
        content: message,
        createdAt: new Date().toISOString(),
      };
    }
  }

  async likeComment(
    id: string,
    accessToken: string,
    postId: string,
    commentId: string,
    like: boolean,
    integration: Integration
  ) {
    try {
      if (like) {
        await this.fetch(
          `https://graph.facebook.com/v20.0/${commentId}/likes?access_token=${accessToken}`,
          { method: 'POST' },
          this.identifier
        );
        return { liked: true };
      } else {
        await this.fetch(
          `https://graph.facebook.com/v20.0/${commentId}/likes?access_token=${accessToken}`,
          { method: 'DELETE' },
          this.identifier
        );
        return { liked: false };
      }
    } catch (err) {
      this.logger.error(
        `Facebook likeComment error: ${redactError(
          (err as Error)?.message || 'unknown',
          500
        )}`
      );
      throw err;
    }
  }
}

// ---- provider-kernel module (relocated step 7.5.1) ----
import {
  ProviderModule as __ProviderModule,
  SocialProviderKernelAdapter as __Bridge,
  PROVIDER_CAPABILITIES as __CAPS,
} from '@postmill-ai/provider-kernel';

const __adapter = new FacebookProvider();

export const facebookSocialModule: __ProviderModule<any, any> = {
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
