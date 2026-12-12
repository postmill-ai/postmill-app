import {
  AuthTokenDetails,
  ChannelSetupDescriptor,
  ClientInformation,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@postmill-ai/provider-kernel';
import { BadBody, makeId } from '@postmill-ai/provider-kernel';
import { SocialAbstract } from '@postmill-ai/provider-kernel';
import dayjs from 'dayjs';
import { Integration } from '@prisma/client';
import { KickDto } from '@postmill-ai/provider-kernel';
import { createHash, randomBytes } from 'crypto';

import { metadata as providerMetadata } from './metadata';
export class KickProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 3;
  identifier = 'kick';
  name = 'Kick';
  isBetweenSteps = false;
  editor = 'normal' as const;
  scopes = ['chat:write', 'user:read', 'channel:read'];
  dto = KickDto;

  // Beginner-friendly setup metadata for the per-tenant "Add channel" form.
  // The default callback URL is computed by the catalog
  // (IntegrationManager.getSocialProviderCatalog) — do NOT hardcode it here.
  override setupDescriptor: ChannelSetupDescriptor = {
    authType: 'oauth2',
    credentialFields: [
      {
        key: 'clientId',
        label: 'Client ID',
        help: 'Kick → Settings → Developer tab → your app',
      },
      {
        key: 'clientSecret',
        label: 'Client Secret',
        secret: true,
        help: 'Kick → Settings → Developer tab → your app',
      },
    ],
    portalUrl: 'https://kick.com/settings/developer',
    portalLabel: 'Kick Developer Settings',
    callbackInstructions:
      'In Kick → Settings → Developer tab → your app: add this URL to the app’s Redirect URLs and save.',
    setupSteps: [
      'Sign in to Kick and open Settings → Developer tab.',
      'Create an app (or pick an existing one) and add the callback URL shown below to its Redirect URLs.',
      'Copy the app’s Client ID and Client Secret into the fields below.',
    ],
  };

  maxLength() {
    return 500; // Kick chat message max length
  }

  private generatePKCE() {
    const codeVerifier = randomBytes(64).toString('base64url');
    const challenge = Buffer.from(
      createHash('sha256').update(codeVerifier).digest()
    )
      .toString('base64')
      .replace(/=*$/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');

    return { codeVerifier, codeChallenge: challenge };
  }

  async refreshToken(refreshToken: string, clientInformation?: ClientInformation): Promise<AuthTokenDetails> {
    const response = await this.fetch('https://id.kick.com/oauth/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: clientInformation?.client_id || '',
        client_secret: clientInformation?.client_secret || '',
        refresh_token: refreshToken,
      }),
    });

    const { access_token, refresh_token, expires_in } = await response.json();

    // Get user info
    const userInfo = await this.getUserInfo(access_token);

    return {
      refreshToken: refresh_token,
      expiresIn: expires_in,
      accessToken: access_token,
      id: userInfo.id,
      name: userInfo.name,
      picture: userInfo.picture || '',
      username: userInfo.username,
    };
  }

  async generateAuthUrl(clientInformation?: ClientInformation) {
    const state = makeId(32);
    const { codeVerifier, codeChallenge } = this.generatePKCE();

    const redirectUri = `${process.env.FRONTEND_URL}/integrations/social/kick`;

    const url =
      `https://id.kick.com/oauth/authorize` +
      `?response_type=code` +
      `&client_id=${clientInformation?.client_id || ''}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&scope=${encodeURIComponent(this.scopes.join(' '))}` +
      `&state=${state}` +
      `&code_challenge=${codeChallenge}` +
      `&code_challenge_method=S256`;

    return {
      url,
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
    const redirectUri = `${process.env.FRONTEND_URL}/integrations/social/kick${
      params.refresh ? `?refresh=${params.refresh}` : ''
    }`;

    const tokenResponse = await this.fetch('https://id.kick.com/oauth/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientInformation?.client_id || '',
        client_secret: clientInformation?.client_secret || '',
        redirect_uri: redirectUri,
        code: params.code,
        code_verifier: params.codeVerifier,
      }),
    });

    const { access_token, refresh_token, expires_in, scope } =
      await tokenResponse.json();

    this.checkScopes(this.scopes, (scope || '').split(' '));

    // Get user info
    const userInfo = await this.getUserInfo(access_token);

    return {
      id: userInfo.id,
      name: userInfo.name,
      accessToken: access_token,
      refreshToken: refresh_token,
      expiresIn: expires_in,
      picture: userInfo.picture || '',
      username: userInfo.username,
    };
  }

  private async getUserInfo(
    accessToken: string
  ): Promise<{ id: string; name: string; username: string; picture?: string }> {
    // Use token introspect to get basic info, then fetch user details
    // Try to get full user info from the API
    const userResponse = await this.fetch(
      'https://api.kick.com/public/v1/users',
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      },
      'kick user info'
    );

    const userData = await userResponse.json();
    const user = userData.data?.[0] || userData.data;
    return {
      id: String(user.user_id || user.id),
      name: user.name,
      username: user.name,
      picture: user.profile_picture || '',
    };
  }

  /**
   * Build the publish result only for a message Kick actually accepted. A 200
   * response can still carry `is_sent: false` (or omit `message_id`); treating
   * that as success would persist a fabricated release id and notify the user
   * that a rejected message was published.
   */
  private _acceptedChatResponse(
    data: any,
    postId: string,
    integration: Integration
  ): PostResponse {
    const item = Array.isArray(data?.data) ? data.data[0] : (data?.data ?? data);
    const isSent = item?.is_sent ?? data?.is_sent;
    const messageId = item?.message_id ?? data?.message_id;
    const reason = item?.message || item?.error || data?.message || data?.error;
    const detail =
      typeof reason === 'string' && reason.trim() ? `: ${reason.trim()}` : '';

    if (isSent !== true) {
      throw new BadBody(
        'kick',
        '{}',
        {},
        `Kick rejected the chat message${detail}`
      );
    }

    if (!messageId) {
      throw new BadBody(
        'kick',
        '{}',
        {},
        `Kick accepted the chat message but returned no message id${detail}`
      );
    }

    return {
      id: postId,
      postId: String(messageId),
      releaseURL: `https://kick.com/${integration.profile || 'channel'}`,
      status: 'posted',
    };
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;

    // Post chat message to Kick
    // Note: Kick chat doesn't support media attachments directly in messages
    const response = await this.fetch('https://api.kick.com/public/v1/chat', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: 'user',
        content: firstPost.message.substring(0, 500), // Ensure max length
        broadcaster_user_id: parseInt(id, 10),
      }),
    });

    const data = await response.json();

    return [this._acceptedChatResponse(data, firstPost.id, integration)];
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [commentPost] = postDetails;

    // Kick supports reply_to_message_id for replies
    const response = await this.fetch('https://api.kick.com/public/v1/chat', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: 'user',
        content: commentPost.message.substring(0, 500),
        broadcaster_user_id: parseInt(id, 10),
        reply_to_message_id: lastCommentId || postId,
      }),
    });

    const data = await response.json();

    return [this._acceptedChatResponse(data, commentPost.id, integration)];
  }
}

// ---- provider-kernel module (relocated step 7.5.1) ----
import {
  ProviderModule as __ProviderModule,
  SocialProviderKernelAdapter as __Bridge,
  PROVIDER_CAPABILITIES as __CAPS,
} from '@postmill-ai/provider-kernel';

const __adapter = new KickProvider();

export const kickSocialModule: __ProviderModule<any, any> = {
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
