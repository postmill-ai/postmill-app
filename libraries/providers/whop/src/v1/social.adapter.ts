import { createHash, randomBytes } from 'crypto';
import {
  AuthTokenDetails,
  ChannelSetupDescriptor,
  ClientInformation,
  MediaContent,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@postmill-ai/provider-kernel';
import { makeOauthState } from '@postmill-ai/provider-kernel';
import { timer } from '@postmill-ai/helpers/utils/timer';
import { SocialAbstract } from '@postmill-ai/provider-kernel';
import { WhopDto } from '@postmill-ai/provider-kernel';
import { Integration } from '@prisma/client';
import { Tool } from '@postmill-ai/provider-kernel';
import { safeFetch } from '@postmill-ai/provider-kernel';
import { stripUrlQuery } from '@postmill-ai/helpers/utils/has.extension';

import { metadata as providerMetadata } from './metadata';

// Hard stop for selector pagination: a provider that keeps issuing fresh
// cursors must not hold the request open forever.
const MAX_SELECTOR_PAGES = 100;

export class WhopProvider extends SocialAbstract implements SocialProvider {
  identifier = 'whop';
  name = 'Whop';
  isBetweenSteps = false;
  scopes = ['openid', 'profile', 'email', 'forum:post:create', 'forum:read', 'company:basic:read'];
  refreshCron = false;
  editor = 'markdown' as const;
  dto = WhopDto;
  toolTip = 'Schedule posts to forums';

  // Beginner-friendly setup metadata for the per-tenant "Add channel" form.
  // Whop OAuth uses PKCE with only the Client ID (no client secret in this
  // flow). The default callback URL is computed by the catalog
  // (IntegrationManager.getSocialProviderCatalog) — do NOT hardcode it here.
  override setupDescriptor: ChannelSetupDescriptor = {
    authType: 'oauth2',
    credentialFields: [
      {
        key: 'clientId',
        label: 'Client ID',
        placeholder: 'e.g. app_…',
        help: 'Whop Dashboard → Developer → Apps → your app → OAuth',
      },
    ],
    portalUrl: 'https://whop.com/dashboard/developer',
    portalLabel: 'Whop Developer Dashboard',
    callbackInstructions:
      'In the Whop Dashboard → Developer → Apps → your app → OAuth: add this URL as a redirect URL and save.',
    setupSteps: [
      'Open your Whop Dashboard, go to the Developer page, and create an app (or pick an existing one).',
      'In the app’s OAuth section, add the callback URL shown below as a redirect URL.',
      'Copy the app’s Client ID (starts with app_) into the field below — this flow uses PKCE, so no client secret is needed.',
    ],
  };

  maxLength() {
    return 50000;
  }

  private generateCodeChallenge(codeVerifier: string): string {
    return createHash('sha256').update(codeVerifier).digest('base64url');
  }

  override handleErrors(
    body: string
  ):
    | { type: 'refresh-token' | 'bad-body'; value: string }
    | undefined {
    if (body.includes('invalid_grant')) {
      return {
        type: 'refresh-token' as const,
        value: 'Invalid token, please re-authenticate',
      };
    }

    if (body.includes('insufficient_scope')) {
      return {
        type: 'refresh-token' as const,
        value:
          'Insufficient permissions, please re-authenticate with required scopes',
      };
    }

    if (body.includes('invalid_request')) {
      return {
        type: 'bad-body' as const,
        value: 'Invalid request parameters',
      };
    }

    if (body.includes('not_found')) {
      return {
        type: 'bad-body' as const,
        value: 'Forum or experience not found',
      };
    }

    return undefined;
  }

  async refreshToken(refreshToken: string, clientInformation?: ClientInformation): Promise<AuthTokenDetails> {
    const response = await (
      await this.fetch('https://api.whop.com/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: clientInformation?.client_id || '',
        }),
      })
    ).json();

    const userInfo = await (
      await this.fetch('https://api.whop.com/oauth/userinfo', {
        headers: { Authorization: `Bearer ${response.access_token}` },
      })
    ).json();

    return {
      id: userInfo.sub,
      name: userInfo.name || userInfo.preferred_username || '',
      accessToken: response.access_token,
      refreshToken: response.refresh_token,
      expiresIn: response.expires_in || 3600,
      picture: userInfo.picture || '',
      username: userInfo.preferred_username || '',
    };
  }

  async generateAuthUrl(clientInformation?: ClientInformation) {
    const state = makeOauthState();
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = this.generateCodeChallenge(codeVerifier);
    const nonce = makeOauthState();

    return {
      url:
        'https://api.whop.com/oauth/authorize' +
        `?response_type=code` +
        `&client_id=${clientInformation?.client_id || ''}` +
        `&redirect_uri=${encodeURIComponent(
          `${process.env.FRONTEND_URL}/integrations/social/whop`
        )}` +
        `&scope=${encodeURIComponent(this.scopes.join(' '))}` +
        `&state=${state}` +
        `&nonce=${nonce}` +
        `&code_challenge=${codeChallenge}` +
        `&code_challenge_method=S256`,
      codeVerifier,
      state,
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
    const redirectUri = `${process.env.FRONTEND_URL}/integrations/social/whop${
      params.refresh ? `?refresh=${params.refresh}` : ''
    }`;

    const tokenResponse = await (
      await this.fetch('https://api.whop.com/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code: params.code,
          redirect_uri: redirectUri,
          client_id: clientInformation?.client_id || '',
          code_verifier: params.codeVerifier,
        }),
      })
    ).json();

    if (tokenResponse.error) {
      return `Authentication failed: ${
        tokenResponse.error_description || tokenResponse.error
      }`;
    }

    const userInfo = await (
      await this.fetch('https://api.whop.com/oauth/userinfo', {
        headers: { Authorization: `Bearer ${tokenResponse.access_token}` },
      })
    ).json();

    return {
      id: userInfo.sub,
      name: userInfo.name || userInfo.preferred_username || '',
      accessToken: tokenResponse.access_token,
      refreshToken: tokenResponse.refresh_token,
      expiresIn: tokenResponse.expires_in || 3600,
      picture: userInfo.picture || '',
      username: userInfo.preferred_username || '',
    };
  }

  @Tool({ description: 'Companies', dataSchema: [] })
  async companies(accessToken: string, params: any, id: string) {
    try {
      // Whop pages list endpoints with `first` + `page_info` cursors. Follow
      // `page_info.end_cursor` until the last page so every company is
      // selectable, not only the first 50.
      const companies: any[] = [];
      const seenCursors = new Set<string>();
      const seenCompanyIds = new Set<string>();
      let after: string | undefined;
      let pages = 0;

      do {
        const query = new URLSearchParams({ first: '50' });
        if (after) query.set('after', after);

        const response = await this.fetch(
          `https://api.whop.com/api/v1/companies?${query.toString()}`,
          {
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          },
          'whop companies'
        );

        const { data, page_info } = await response.json();

        for (const company of data || []) {
          if (!company?.id || seenCompanyIds.has(company.id)) continue;
          seenCompanyIds.add(company.id);
          companies.push(company);
        }
        if (++pages >= MAX_SELECTOR_PAGES) break;
        const nextCursor = page_info?.has_next_page
          ? page_info.end_cursor || undefined
          : undefined;
        if (!nextCursor || nextCursor === after || seenCursors.has(nextCursor)) {
          break;
        }
        seenCursors.add(nextCursor);
        after = nextCursor;
      } while (after);

      return companies.map((company: any) => ({
        id: company.id,
        name: company.title,
      }));
    } catch {
      return [];
    }
  }

  @Tool({ description: 'Experiences', dataSchema: [] })
  async experiences(accessToken: string, params: any, id: string) {
    try {
      if (!params?.id) return [];

      // Forums paginate the same way as companies — walk every page so a forum
      // after the first 50 remains selectable.
      const experiences: any[] = [];
      const seenCursors = new Set<string>();
      const seenExperienceIds = new Set<string>();
      let after: string | undefined;
      let pages = 0;

      do {
        const query = new URLSearchParams({
          company_id: params.id,
          first: '50',
        });
        if (after) query.set('after', after);

        const response = await this.fetch(
          `https://api.whop.com/api/v1/forums?${query.toString()}`,
          {
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          },
          'whop experiences'
        );

        const { data, page_info } = await response.json();

        for (const forum of data || []) {
          const key = forum?.experience?.id || forum?.id;
          if (!key || seenExperienceIds.has(key)) continue;
          seenExperienceIds.add(key);
          experiences.push(forum);
        }
        if (++pages >= MAX_SELECTOR_PAGES) break;
        const nextCursor = page_info?.has_next_page
          ? page_info.end_cursor || undefined
          : undefined;
        if (!nextCursor || nextCursor === after || seenCursors.has(nextCursor)) {
          break;
        }
        seenCursors.add(nextCursor);
        after = nextCursor;
      } while (after);

      return experiences.map((forum: any) => ({
        id: forum.experience?.id || forum.id,
        name: forum.experience?.name || forum.id,
      }));
    } catch {
      return [];
    }
  }

  private async uploadMediaToWhop(
    media: MediaContent[],
    accessToken: string
  ): Promise<{ id: string }[]> {
    if (!media || media.length === 0) return [];

    const attachments: { id: string }[] = [];

    for (const item of media) {
      const fileResponse = await safeFetch(item.path);
      const fileBuffer = await fileResponse.arrayBuffer();
      const fileName = stripUrlQuery(item.path).split('/').pop() || 'file';

      const createFileResponse = await (
        await this.fetch(
          'https://api.whop.com/api/v1/files',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              filename: fileName,
            }),
          },
          'create file record'
        )
      ).json();

      if (createFileResponse.upload_url) {
        // The upload URL is provider-returned (a presigned storage URL) — treat
        // it as a user-influenced URL and route through safeFetch, which enforces
        // isSafePublicHttpsUrl + per-hop re-validation before PUTing file bytes.
        await safeFetch(createFileResponse.upload_url, {
          method: 'PUT',
          headers: createFileResponse.upload_headers || {},
          body: fileBuffer,
        });

        // Cap upload-status polling so a stuck upload cannot spin forever
        // (POSTS-06). 120 attempts × 5 s ≈ 10 min, plus a hard 10 min deadline.
        const maxAttempts = 120;
        const deadlineMs = 10 * 60 * 1000;
        const startTime = Date.now();
        let attempts = 0;
        let uploadStatus = 'pending';

        while (uploadStatus !== 'ready') {
          attempts += 1;
          if (attempts > maxAttempts) {
            throw new Error(
              `Whop file upload status polling exceeded ${maxAttempts} attempts`
            );
          }
          if (Date.now() - startTime > deadlineMs) {
            throw new Error(
              'Whop file upload status polling exceeded the 10 minute deadline'
            );
          }

          const fileStatus = await (
            await this.fetch(
              `https://api.whop.com/api/v1/files/${createFileResponse.id}`,
              {
                headers: {
                  Authorization: `Bearer ${accessToken}`,
                },
              },
              'check file status',
              0,
              true
            )
          ).json();
          uploadStatus = fileStatus.upload_status;
          if (uploadStatus === 'failed') {
            throw new Error('File upload failed');
          }
          if (uploadStatus !== 'ready') {
            await timer(5000);
          }
        }
      }

      attachments.push({ id: createFileResponse.id });
    }

    return attachments;
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<WhopDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [post] = postDetails;

    const attachments = await this.uploadMediaToWhop(
      post.media || [],
      accessToken
    );

    const data = await (
      await this.fetch(
        'https://api.whop.com/api/v1/forum_posts',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            experience_id: post.settings.experience,
            content: post.message,
            ...(post.settings.title ? { title: post.settings.title } : {}),
            ...(attachments.length ? { attachments } : {}),
          }),
        },
        'create forum post'
      )
    ).json();

    return [
      {
        id: post.id,
        postId: data.id,
        releaseURL: `https://whop.com/experiences/${post.settings.experience}/${data.id}`,
        status: 'success',
      },
    ];
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails<WhopDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [post] = postDetails;
    const replyToId = lastCommentId || postId;

    const attachments = await this.uploadMediaToWhop(
      post.media || [],
      accessToken
    );

    const data = await (
      await this.fetch(
        'https://api.whop.com/api/v1/forum_posts',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            experience_id: post.settings.experience,
            content: post.message,
            parent_id: replyToId,
            ...(attachments.length ? { attachments } : {}),
          }),
        },
        'create comment'
      )
    ).json();

    return [
      {
        id: post.id,
        postId: data.id,
        releaseURL: `https://whop.com/experiences/${post.settings.experience}/${postId}`,
        status: 'success',
      },
    ];
  }
}

// ---- provider-kernel module (relocated step 7.5.1) ----
import {
  ProviderModule as __ProviderModule,
  SocialProviderKernelAdapter as __Bridge,
  PROVIDER_CAPABILITIES as __CAPS,
} from '@postmill-ai/provider-kernel';

const __adapter = new WhopProvider();

export const whopSocialModule: __ProviderModule<any, any> = {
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
