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
import { Integration } from '@prisma/client';
import { TwitchDto } from '@postmill-ai/provider-kernel';
import { timer } from '@postmill-ai/helpers/utils/timer';

import { metadata as providerMetadata } from './metadata';

// Twitch announcements are not chat messages and never return a message id.
// Store the app's explicit "missing" release marker instead of inventing an id
// that a later thread item could try to reply to.
const ANNOUNCEMENT_RELEASE_ID = 'missing';

export class TwitchProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 1;
  identifier = 'twitch';
  name = 'Twitch';
  isBetweenSteps = false;
  editor = 'normal' as const;
  scopes = ['user:write:chat', 'user:read:chat', 'moderator:manage:announcements'];
  dto = TwitchDto;

  // Beginner-friendly setup metadata for the per-tenant "Add channel" form.
  // The default callback URL is computed by the catalog
  // (IntegrationManager.getSocialProviderCatalog) — do NOT hardcode it here.
  override setupDescriptor: ChannelSetupDescriptor = {
    authType: 'oauth2',
    credentialFields: [
      {
        key: 'clientId',
        label: 'Client ID',
        help: 'Twitch Developer Console → Applications → your app → Manage',
      },
      {
        key: 'clientSecret',
        label: 'Client Secret',
        secret: true,
        help: 'Twitch Developer Console → Applications → your app → Manage → New Secret',
      },
    ],
    portalUrl: 'https://dev.twitch.tv/console/apps',
    portalLabel: 'Twitch Developer Console',
    callbackInstructions:
      'In the Twitch Developer Console → Applications → your app → Manage: add this URL under OAuth Redirect URLs and save.',
    setupSteps: [
      'Open the Twitch Developer Console and sign in with the Twitch account that owns the channel.',
      'Click Register Your Application, choose a name, and add the callback URL shown below under OAuth Redirect URLs (Category: Other).',
      'Open the app (Manage), copy the Client ID, and generate a Client Secret (New Secret).',
      'Paste the Client ID and Client Secret into the fields below.',
    ],
  };

  maxLength() {
    return 500; // Twitch chat message max length
  }

  async refreshToken(refreshToken: string, clientInformation?: ClientInformation): Promise<AuthTokenDetails> {
    const clientId = clientInformation?.client_id || '';
    const clientSecret = clientInformation?.client_secret || '';
    const response = await this.fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
      }),
    });

    const { access_token, refresh_token, expires_in } = await response.json();

    // Get user info
    const userInfo = await this.getUserInfo(access_token, clientId);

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

    const redirectUri = `${process.env.FRONTEND_URL}/integrations/social/twitch`;

    const url =
      `https://id.twitch.tv/oauth2/authorize` +
      `?response_type=code` +
      `&client_id=${clientInformation?.client_id || ''}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&scope=${encodeURIComponent(this.scopes.join(' '))}` +
      `&state=${state}`;

    return {
      url,
      codeVerifier: makeId(10),
      state,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }, clientInformation?: ClientInformation) {
    const clientId = clientInformation?.client_id || '';
    const clientSecret = clientInformation?.client_secret || '';
    const redirectUri = `${process.env.FRONTEND_URL}/integrations/social/twitch${
      params.refresh ? `?refresh=${params.refresh}` : ''
    }`;

    const tokenResponse = await this.fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        code: params.code,
      }),
    });

    const tokenBody = await tokenResponse.json();
    const { access_token, refresh_token, expires_in, scope } = tokenBody;

    if (!access_token) {
      throw new Error(
        `Twitch token exchange failed: ${
          tokenBody.message ||
          tokenBody.error_description ||
          tokenBody.error ||
          JSON.stringify(tokenBody)
        }`
      );
    }

    // Twitch returns `scope` as an array of strings, not a space-delimited
    // string like most OAuth2 providers.
    this.checkScopes(
      this.scopes,
      Array.isArray(scope) ? scope : (scope || '').split(' ')
    );

    // Get user info
    const userInfo = await this.getUserInfo(access_token, clientId);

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
    accessToken: string,
    clientId?: string
  ): Promise<{ id: string; name: string; username: string; picture?: string }> {
    const userResponse = await this.fetch('https://api.twitch.tv/helix/users', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Client-Id': clientId || '',
      },
    });

    const userData = await userResponse.json();
    const user = userData.data?.[0];

    return {
      id: String(user.id),
      name: user.display_name,
      username: user.login,
      picture: user.profile_image_url || '',
    };
  }

  private async sendAnnouncement(
    broadcasterId: string,
    accessToken: string,
    message: string,
    clientId: string,
    color: string = 'primary'
  ): Promise<{ success: boolean }> {
    await this.fetch(
      `https://api.twitch.tv/helix/chat/announcements?broadcaster_id=${broadcasterId}&moderator_id=${broadcasterId}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Client-Id': clientId,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: message.substring(0, 500),
          color,
        }),
      }
    );

    // Announcements return 204 No Content on success
    return { success: true };
  }

  private async sendChatMessage(
    broadcasterId: string,
    accessToken: string,
    message: string,
    clientId: string,
    replyToMessageId?: string
  ): Promise<{ messageId?: string; isSent: boolean; dropReason?: string }> {
    const body: Record<string, string> = {
      broadcaster_id: broadcasterId,
      sender_id: broadcasterId,
      message: message.substring(0, 500),
    };

    if (replyToMessageId) {
      body.reply_parent_message_id = replyToMessageId;
    }

    const response = await this.fetch(
      'https://api.twitch.tv/helix/chat/messages',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Client-Id': clientId,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      }
    );

    const data = await response.json();
    const item = data.data?.[0];
    const drop = item?.drop_reason;

    return {
      // Never synthesize an id for a message Twitch did not accept: a random
      // value would be persisted as the platform release id.
      messageId: item?.message_id,
      isSent: item?.is_sent === true,
      dropReason:
        typeof drop?.message === 'string'
          ? drop.message
          : typeof drop?.code === 'string'
            ? drop.code
            : undefined,
    };
  }

  /**
   * Twitch returns HTTP 200 even when it drops a chat message. Surface that
   * rejection as a non-retryable failure so the post is marked ERROR instead of
   * PUBLISHED (and no fallback release id is stored).
   */
  private _acceptedChatResponse(
    result: { messageId?: string; isSent: boolean; dropReason?: string },
    postId: string,
    releaseURL: string
  ): PostResponse {
    const reason = result.dropReason ? `: ${result.dropReason}` : '';

    if (!result.isSent) {
      throw new BadBody(
        'twitch',
        '{}',
        {},
        `Twitch rejected the chat message${reason}`
      );
    }

    if (!result.messageId) {
      throw new BadBody(
        'twitch',
        '{}',
        {},
        `Twitch accepted the chat message but returned no message id${reason}`
      );
    }

    return {
      id: postId,
      postId: result.messageId,
      releaseURL,
      status: 'posted',
    };
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<PostResponse[]> {
    await timer(2000);
    const [firstPost] = postDetails;
    const messageType = firstPost.settings?.messageType || 'message';
    const announcementColor = firstPost.settings?.announcementColor || 'primary';
    const clientId = clientInformation?.client_id || '';

    if (messageType === 'announcement') {
      const result = await this.sendAnnouncement(
        id,
        accessToken,
        firstPost.message,
        clientId,
        announcementColor
      );

      return [
        {
          id: firstPost.id,
          postId: ANNOUNCEMENT_RELEASE_ID,
          releaseURL: `https://twitch.tv/${integration.profile || integration.providerIdentifier}`,
          status: result.success ? 'posted' : 'error',
        },
      ];
    }

    // Regular chat message
    const result = await this.sendChatMessage(id, accessToken, firstPost.message, clientId);

    return [
      this._acceptedChatResponse(
        result,
        firstPost.id,
        `https://twitch.tv/${integration.profile || integration.providerIdentifier}`
      ),
    ];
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
    await timer(2000);
    const [commentPost] = postDetails;
    const messageType = commentPost.settings?.messageType || 'message';
    const announcementColor = commentPost.settings?.announcementColor || 'primary';
    const clientId = clientInformation?.client_id || '';

    if (messageType === 'announcement') {
      const result = await this.sendAnnouncement(
        id,
        accessToken,
        commentPost.message,
        clientId,
        announcementColor
      );

      return [
        {
          id: commentPost.id,
          postId: ANNOUNCEMENT_RELEASE_ID,
          releaseURL: `https://twitch.tv/${integration.profile || integration.providerIdentifier}`,
          status: result.success ? 'posted' : 'error',
        },
      ];
    }

    // Regular chat message with reply. An announcement has no platform id, so
    // the item that follows one is a plain message rather than a reply to the
    // "missing" marker.
    const replyToMessageId = lastCommentId || postId;
    const result = await this.sendChatMessage(
      id,
      accessToken,
      commentPost.message,
      clientId,
      replyToMessageId === ANNOUNCEMENT_RELEASE_ID
        ? undefined
        : replyToMessageId
    );

    return [
      this._acceptedChatResponse(
        result,
        commentPost.id,
        `https://twitch.tv/${integration.profile || integration.providerIdentifier}`
      ),
    ];
  }
}

// ---- provider-kernel module (relocated step 7.5.1) ----
import {
  ProviderModule as __ProviderModule,
  SocialProviderKernelAdapter as __Bridge,
  PROVIDER_CAPABILITIES as __CAPS,
} from '@postmill-ai/provider-kernel';

const __adapter = new TwitchProvider();

export const twitchSocialModule: __ProviderModule<any, any> = {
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
