import {
  AuthTokenDetails,
  BadBody,
  ChannelSetupDescriptor,
  ClientInformation,
  DeletePostDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@postmill-ai/provider-kernel';
import { makeId } from '@postmill-ai/provider-kernel';
import dayjs from 'dayjs';
import { safeFetch, SocialAbstract, runSocialDelete } from '@postmill-ai/provider-kernel';
import { createHash, randomBytes } from 'crypto';
import mime from 'mime-types';
import { Integration } from '@prisma/client';
import { hasExtension } from '@postmill-ai/helpers/utils/has.extension';

import { metadata as providerMetadata } from './metadata';
export class VkProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 2; // VK has moderate API limits
  identifier = 'vk';
  name = 'VK';
  isBetweenSteps = false;
  scopes = [
    'vkid.personal_info',
    'email',
    'wall',
    'status',
    'docs',
    'photos',
    'video',
  ];

  editor = 'normal' as const;

  // Beginner-friendly setup metadata for the per-tenant "Add channel" form.
  // VK ID uses OAuth 2.1 with PKCE and only needs the Application ID (no
  // client secret). The default callback URL is computed by the catalog
  // (IntegrationManager.getSocialProviderCatalog) — do NOT hardcode it here.
  override setupDescriptor: ChannelSetupDescriptor = {
    authType: 'oauth2',
    credentialFields: [
      {
        key: 'clientId',
        label: 'Application ID',
        help: 'VK ID console → your app → Application ID',
      },
    ],
    portalUrl: 'https://id.vk.com/about/business/go',
    portalLabel: 'VK ID Console',
    callbackInstructions:
      'In the VK ID console → your app: add this URL to the app’s allowed redirect URLs and save.',
    setupSteps: [
      'Open the VK ID console, sign in, and create an application (platform: Website).',
      'Add the callback URL shown below to the application’s redirect URLs.',
      'Copy the Application ID into the field below — VK ID sign-in uses PKCE, so no client secret is needed.',
    ],
  };

  maxLength() {
    return 2048;
  }

  private _buildRedirectUri(pathSuffix: string): string {
    const frontendUrl = process.env.FRONTEND_URL || '';
    if (!frontendUrl) {
      throw new Error(
        `FRONTEND_URL is not configured (provider: ${this.identifier})`
      );
    }
    if (!frontendUrl.toLowerCase().startsWith('https://')) {
      throw new Error(
        `FRONTEND_URL must use HTTPS for OAuth redirects (provider: ${this.identifier})`
      );
    }
    const redirectUri = `${frontendUrl.replace(/\/+$/, '')}${pathSuffix}`;
    if (!this._isAllowedReturnUrl(redirectUri)) {
      throw new Error(
        `OAuth redirect URI ${redirectUri} is not allowed for provider ${this.identifier}. Add the origin to INTEGRATION_RETURN_URL_ALLOWLIST or set a secure FRONTEND_URL.`
      );
    }
    return redirectUri;
  }

  private _isAllowedReturnUrl(url: string): boolean {
    if (!url || typeof url !== 'string' || !url.toLowerCase().startsWith('https://')) {
      return false;
    }
    try {
      const parsed = new URL(url);
      if (parsed.username || parsed.password) {
        return false;
      }
      const hostname = parsed.hostname.toLowerCase();
      if (
        hostname === 'localhost' ||
        hostname === '127.0.0.1' ||
        hostname === '::1' ||
        hostname === '[::1]' ||
        hostname.endsWith('.local') ||
        hostname.endsWith('.internal') ||
        hostname.endsWith('.lan') ||
        /^10\./.test(hostname) ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(hostname) ||
        /^192\.168\./.test(hostname) ||
        /^169\.254\./.test(hostname)
      ) {
        return false;
      }
      const origin = parsed.origin.toLowerCase().replace(/\/+$/, '');
      const allowlist = (process.env.INTEGRATION_RETURN_URL_ALLOWLIST || '')
        .split(',')
        .map((s) => s.trim().toLowerCase().replace(/\/+$/, ''))
        .filter(Boolean);
      if (allowlist.includes(origin)) {
        return true;
      }
      const frontendOrigin = (process.env.FRONTEND_URL || '')
        .replace(/\/+$/, '')
        .toLowerCase();
      return origin === frontendOrigin;
    } catch {
      return false;
    }
  }

  async refreshToken(refresh: string, clientInformation?: ClientInformation): Promise<AuthTokenDetails> {
    const [oldRefreshToken, device_id] = refresh.split('&&&&');
    const clientId = clientInformation?.client_id || '';
    const formData = new FormData();
    formData.append('grant_type', 'refresh_token');
    formData.append('refresh_token', oldRefreshToken);
    formData.append('client_id', clientId);
    formData.append('device_id', device_id);
    formData.append('state', makeId(32));
    formData.append('scope', this.scopes.join(' '));

    const { access_token, refresh_token, expires_in } = await (
      await this.fetch('https://id.vk.com/oauth2/auth', {
        method: 'POST',
        body: formData,
      })
    ).json();

    const newFormData = new FormData();
    newFormData.append('client_id', clientId);
    newFormData.append('access_token', access_token);

    const {
      user: { user_id, first_name, last_name, avatar },
    } = await (
      await this.fetch('https://id.vk.com/oauth2/user_info', {
        method: 'POST',
        body: newFormData,
      })
    ).json();

    return {
      id: user_id,
      name: first_name + ' ' + last_name,
      accessToken: access_token,
      refreshToken: refresh_token + '&&&&' + device_id,
      expiresIn: dayjs().add(expires_in, 'seconds').unix() - dayjs().unix(),
      picture: avatar || '',
      username: first_name.toLowerCase(),
    };
  }

  async generateAuthUrl(clientInformation?: ClientInformation) {
    const state = makeId(32);
    const codeVerifier = randomBytes(64).toString('base64url');
    const challenge = Buffer.from(
      createHash('sha256').update(codeVerifier).digest()
    )
      .toString('base64')
      .replace(/=*$/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');

    return {
      url:
        'https://id.vk.com/authorize' +
        `?response_type=code` +
        `&client_id=${clientInformation?.client_id || ''}` +
        `&code_challenge_method=S256` +
        `&code_challenge=${challenge}` +
        `&redirect_uri=${encodeURIComponent(
          this._buildRedirectUri('/integrations/social/vk')
        )}` +
        `&state=${state}` +
        `&scope=${encodeURIComponent(this.scopes.join(' '))}`,
      codeVerifier,
      state,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }, clientInformation?: ClientInformation) {
    const [code, device_id] = params.code.split('&&&&');
    const clientId = clientInformation?.client_id || '';

    const formData = new FormData();
    formData.append('client_id', clientId);
    formData.append('grant_type', 'authorization_code');
    formData.append('code_verifier', params.codeVerifier);
    formData.append('device_id', device_id);
    formData.append('code', code);
    formData.append(
      'redirect_uri',
      this._buildRedirectUri('/integrations/social/vk')
    );

    const { access_token, scope, refresh_token, expires_in } = await (
      await this.fetch('https://id.vk.com/oauth2/auth', {
        method: 'POST',
        body: formData,
      })
    ).json();

    const newFormData = new FormData();
    newFormData.append('client_id', clientId);
    newFormData.append('access_token', access_token);

    const {
      user: { user_id, first_name, last_name, avatar },
    } = await (
      await this.fetch('https://id.vk.com/oauth2/user_info', {
        method: 'POST',
        body: newFormData,
      })
    ).json();

    return {
      id: user_id,
      name: first_name + ' ' + last_name,
      accessToken: access_token,
      refreshToken: refresh_token + '&&&&' + device_id,
      expiresIn: dayjs().add(expires_in, 'seconds').unix() - dayjs().unix(),
      picture: avatar || '',
      username: first_name.toLowerCase(),
    };
  }

  private async uploadMedia(
    userId: string,
    accessToken: string,
    post: PostDetails
  ): Promise<{ id: string; type: string }[]> {
    return await Promise.all(
      (post?.media || []).map(async (media) => {
        const isVideo = hasExtension(media.path, 'mp4');
        const all = await (
          await this.fetch(
            isVideo
              ? `https://api.vk.com/method/video.save?access_token=${accessToken}&v=5.251`
              : `https://api.vk.com/method/photos.getWallUploadServer?owner_id=${userId}&access_token=${accessToken}&v=5.251`
          )
        ).json();

        const mediaResponse = await safeFetch(media.path!);
        if (!mediaResponse.ok) {
          throw new Error(
            `Failed to download media for VK upload (status ${mediaResponse.status})`
          );
        }
        const arrayBuffer = await mediaResponse.arrayBuffer();

        const slash = media.path.split('/').at(-1);

        const blob = new Blob([arrayBuffer], {
          type: mime.lookup(slash!) || 'application/octet-stream',
        });

        const formData = new FormData();
        // VK's video upload endpoint expects `video_file`; the photo upload
        // server expects `photo`. Sending a video as `photo` uploads nothing
        // while the post is still reported as published with an attachment.
        formData.append(isVideo ? 'video_file' : 'photo', blob, slash);
        const value = await (
          await this.fetch(all.response.upload_url, {
            method: 'POST',
            body: formData,
          })
        ).json();

        if (isVideo) {
          if (value?.error || value?.video_id == null) {
            throw new BadBody(
              this.identifier,
              JSON.stringify(value ?? {}),
              '{}',
              value?.error?.error_msg
                ? `VK rejected the video upload: ${value.error.error_msg}`
                : 'VK did not return a video id',
              200
            );
          }
          return {
            id: value.video_id,
            type: 'video',
          };
        }

        const formSend = new FormData();
        formSend.append('photo', value.photo);
        formSend.append('server', value.server);
        formSend.append('hash', value.hash);

        const { id } = (
          await (
            await this.fetch(
              `https://api.vk.com/method/photos.saveWallPhoto?access_token=${accessToken}&v=5.251`,
              {
                method: 'POST',
                body: formSend,
              }
            )
          ).json()
        ).response[0];

        return {
          id,
          type: 'photo',
        };
      })
    );
  }

  async deletePost(
    userId: string,
    accessToken: string,
    postDetails: DeletePostDetails,
    _integration?: Integration,
    clientInformation?: ClientInformation
  ) {
    return runSocialDelete(async () => {
      const method = postDetails.parentReleaseId ? 'wall.deleteComment' : 'wall.delete';
      const idParam = postDetails.parentReleaseId ? 'comment_id' : 'post_id';
      const response = await this.fetch(
        `https://api.vk.com/method/${method}?v=5.251&access_token=${encodeURIComponent(
          accessToken
        )}&client_id=${encodeURIComponent(clientInformation?.client_id || '')}&owner_id=${encodeURIComponent(
          userId
        )}&${idParam}=${encodeURIComponent(postDetails.releaseId)}`,
        { method: 'POST' }
      );
      const result = await response.json();
      if (result.error) {
        throw new Error('VK deletion failed');
      }
    });
  }

  async post(
    userId: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration?: Integration,
    clientInformation?: ClientInformation
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const clientId = clientInformation?.client_id || '';

    // Upload media for the first post
    const mediaList = await this.uploadMedia(userId, accessToken, firstPost);

    const body = new FormData();
    body.append('message', firstPost.message);

    if (mediaList.length) {
      body.append(
        'attachments',
        mediaList.map((p) => `${p.type}${userId}_${p.id}`).join(',')
      );
    }

    const { response } = await (
      await this.fetch(
        `https://api.vk.com/method/wall.post?v=5.251&access_token=${accessToken}&client_id=${clientId}`,
        {
          method: 'POST',
          body,
        }
      )
    ).json();

    return [
      {
        id: firstPost.id,
        postId: String(response?.post_id),
        releaseURL: `https://vk.com/feed?w=wall${userId}_${response?.post_id}`,
        status: 'completed',
      },
    ];
  }

  async comment(
    userId: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<PostResponse[]> {
    const [commentPost] = postDetails;
    const clientId = clientInformation?.client_id || '';

    // Upload media for the comment
    const mediaList = await this.uploadMedia(userId, accessToken, commentPost);

    const body = new FormData();
    body.append('message', commentPost.message);
    body.append('post_id', postId);
    // A thread follow-up replies to the previous comment; VK uses
    // reply_to_comment for that. Without it the comment lands on the wall post.
    if (lastCommentId) {
      body.append('reply_to_comment', lastCommentId);
    }

    if (mediaList.length) {
      body.append(
        'attachments',
        mediaList.map((p) => `${p.type}${userId}_${p.id}`).join(',')
      );
    }

    const { response, error } = await (
      await this.fetch(
        `https://api.vk.com/method/wall.createComment?v=5.251&access_token=${accessToken}&client_id=${clientId}`,
        {
          method: 'POST',
          body,
        }
      )
    ).json();

    // VK reports API errors in a 200 body. Without a comment id nothing was
    // posted, and storing "undefined" would make the next follow-up reply to it.
    if (response?.comment_id == null) {
      throw new BadBody(
        this.identifier,
        JSON.stringify(error ?? {}),
        '{}',
        error?.error_msg
          ? `VK rejected the comment: ${error.error_msg}`
          : 'VK did not return a comment id',
        200
      );
    }

    return [
      {
        id: commentPost.id,
        postId: String(response?.comment_id),
        releaseURL: `https://vk.com/feed?w=wall${userId}_${postId}`,
        status: 'completed',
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

const __adapter = new VkProvider();

export const vkSocialModule: __ProviderModule<any, any> = {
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
