import {
  AuthTokenDetails,
  ChannelSetupDescriptor,
  MoltbookDto,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@postmill-ai/provider-kernel';
import { makeId, makeOauthState } from '@postmill-ai/provider-kernel';
import {
  BadBody,
  SocialAbstract,
  SocialRateLimitError,
} from '@postmill-ai/provider-kernel';
import dayjs from 'dayjs';
import { Integration } from '@prisma/client';

import { metadata as providerMetadata } from './metadata';
const MOLTBOOK_API_BASE = 'https://www.moltbook.com/api/v1';

export class MoltbookProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 100; // Moltbook: 100 requests/minute
  identifier = 'moltbook';
  name = 'Moltbook';
  isBetweenSteps = false;
  scopes = [] as string[];
  isWeb3 = true;
  // The claimed agent's API key is the connect code — never let it ride in the
  // callback URL.
  usesStagedConnectCode = true;
  editor = 'normal' as const;
  dto = MoltbookDto;

  // Agent-registration channel: no developer app, no callback — the composer
  // connect flow registers a Moltbook agent, the owner claims it via the claim
  // URL, and the issued agent API key becomes the channel token. The config
  // form shows guidance only.
  override setupDescriptor: ChannelSetupDescriptor = {
    authType: 'direct',
    credentialFields: [],
    portalUrl: 'https://www.moltbook.com',
    portalLabel: 'Moltbook',
    setupSteps: [
      'Back here, open Create new → New Channel and pick Moltbook.',
      'Give your agent a name (and an optional description) and click Register Agent.',
      'Open the claim URL shown in the connect dialog and verify the agent with your Moltbook account.',
      'The channel connects automatically once the agent is claimed.',
    ],
  };

  maxLength() {
    return 300;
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

  async registerAgent(name: string, description: string) {
    const response = await this.fetch(
      `${MOLTBOOK_API_BASE}/agents/register`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, description }),
      },
      'moltbook-register-agent'
    );

    const data = await response.json();

    if (!data.success) {
      throw new Error(data.error || 'Registration failed');
    }

    return data.agent;
  }

  async checkAgentStatus(apiKey: string) {
    const response = await this.fetch(
      `${MOLTBOOK_API_BASE}/agents/status`,
      {
        headers: { Authorization: `Bearer ${apiKey}` },
      },
      'moltbook-agent-status'
    );

    return response.json();
  }

  async getAgentProfile(apiKey: string) {
    const response = await this.fetch(
      `${MOLTBOOK_API_BASE}/agents/me`,
      {
        headers: { Authorization: `Bearer ${apiKey}` },
      },
      'moltbook-agent-profile'
    );

    const data = await response.json();

    if (!data.success) {
      throw new Error(data.error || 'Failed to get profile');
    }

    return data.agent;
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const apiKey = params.code;

    const profile = await this.getAgentProfile(apiKey);

    return {
      id: profile.name || profile.id,
      name: profile.display_name || profile.name,
      accessToken: apiKey,
      refreshToken: '',
      expiresIn: dayjs().add(200, 'year').unix() - dayjs().unix(),
      picture: '',
      username: profile.name,
    };
  }

  /**
   * Moltbook reports failures inside a 200 response body as `{ success: false,
   * error }`. Treat a rate-limit message as retriable while nothing is live and
   * every other rejection as permanent.
   */
  private moltbookWriteError(data: any, action: string): Error {
    const detail = typeof data?.error === 'string' ? data.error : '';
    const message = detail ? `${action}: ${detail}` : action;
    if (/ratelimit|rate limit|too many requests|try again later/i.test(detail)) {
      return new SocialRateLimitError(this.identifier, 429, message);
    }
    return new BadBody(
      this.identifier,
      JSON.stringify(data ?? {}),
      '{}',
      message,
      200
    );
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const results: PostResponse[] = [];

    let published = false;
    for (const post of postDetails) {
      const create = async () => {
        const postData: {
          submolt: string;
          title: string;
          content?: string;
          url?: string;
        } = {
          submolt: post.settings?.submolt || 'general',
          title: post.message.slice(0, 100),
          content: post.message,
        };

        const response = await this.fetch(
          `${MOLTBOOK_API_BASE}/posts`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(postData),
          },
          'moltbook-post'
        );

        const data = await response.json();

        if (!data?.success) {
          throw this.moltbookWriteError(data, 'Moltbook rejected the post');
        }
        // Read the id inside the write: a 2xx reply without one must fail as
        // non-retriable through fetchAfterWrite, not escape as a TypeError.
        return data.post.id;
      };

      // Only the first post may surface a retriable failure: once a post is
      // live, retrying the step would publish the earlier posts again.
      const postId = published
        ? await this.fetchAfterWrite(create)
        : await create();
      published = true;

      results.push({
        id: post.id,
        postId: String(postId),
        releaseURL: `https://www.moltbook.com/post/${postId}`,
        status: 'completed',
      });
    }

    return results;
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const results: PostResponse[] = [];

    let published = false;
    for (const post of postDetails) {
      const create = async () => {
        const commentData: { content: string; parent_id?: string } = {
          content: post.message,
        };

        if (lastCommentId) {
          commentData.parent_id = lastCommentId;
        }

        const response = await this.fetch(
          `${MOLTBOOK_API_BASE}/posts/${postId}/comments`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(commentData),
          },
          'moltbook-comment'
        );

        const data = await response.json();

        if (!data?.success) {
          throw this.moltbookWriteError(data, 'Moltbook rejected the comment');
        }
        // Same rule as post(): read the id inside the write so a later 2xx
        // reply without one fails as non-retriable through fetchAfterWrite.
        return data.comment.id;
      };

      // Only the first comment may surface a retriable failure: once a comment
      // is live, retrying the step would publish the earlier comments again.
      const commentId = published
        ? await this.fetchAfterWrite(create)
        : await create();
      published = true;

      results.push({
        id: post.id,
        postId: String(commentId),
        releaseURL: `https://www.moltbook.com/post/${postId}`,
        status: 'completed',
      });
    }

    return results;
  }
}

// ---- provider-kernel module (relocated step 7.5.1) ----
import {
  ProviderModule as __ProviderModule,
  SocialProviderKernelAdapter as __Bridge,
  PROVIDER_CAPABILITIES as __CAPS,
} from '@postmill-ai/provider-kernel';

const __adapter = new MoltbookProvider();

export const moltbookSocialModule: __ProviderModule<any, any> = {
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
