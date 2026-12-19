import {
  AuthTokenDetails,
  ChannelSetupDescriptor,
  PostDetails,
  PostResponse,
  SocialCommentDTO,
  SocialProvider,
} from '@postmill-ai/provider-kernel';
import { SocialAbstract } from '@postmill-ai/provider-kernel';
import { tags } from './hashnode.tags';
import { jsonToGraphQLQuery } from 'json-to-graphql-query';
import { HashnodeSettingsDto } from '@postmill-ai/provider-kernel';
import dayjs from 'dayjs';
import { Integration } from '@prisma/client';
import {
  BadBody,
  isRefreshTokenError,
  makeId,
  makeOauthState,
  SocialCommentAmbiguousError,
  SocialRateLimitError,
} from '@postmill-ai/provider-kernel';
import { Tool } from '@postmill-ai/provider-kernel';
import { htmlToText } from '@postmill-ai/helpers/utils/html.to.text';

import { metadata as providerMetadata } from './metadata';
export class HashnodeProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 3; // Hashnode has lenient publishing limits
  identifier = 'hashnode';
  name = 'Hashnode';
  isBetweenSteps = false;
  scopes = [] as string[];
  editor = 'markdown' as const;
  maxLength() {
    return 10000;
  }
  dto = HashnodeSettingsDto;

  // Direct-credentials channel: no developer app, no callback — the channel
  // connects with the Hashnode API key in the composer connect flow
  // (customFields); the config form shows guidance only.
  override setupDescriptor: ChannelSetupDescriptor = {
    authType: 'direct',
    credentialFields: [],
    portalUrl: 'https://hashnode.com/settings/developer',
    portalLabel: 'Hashnode Developer Settings',
    setupSteps: [
      'Open Hashnode Developer Settings (profile picture → Account Settings → Developer).',
      'Click "Generate New Token" and give it a descriptive name (e.g. Postmill).',
      'Copy the generated Personal Access Token — you will paste it as the API key.',
      'In Postmill, connect from the composer: Create new → New Channel → Hashnode, and paste the token into the API key field.',
    ],
  };

  async generateAuthUrl() {
    const state = makeOauthState();
    return {
      url: state,
      codeVerifier: makeId(10),
      state,
    };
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

  override get commentsCapabilities() {
    return { read: true, reply: true, like: false };
  }

  async fetchComments(
    id: string,
    accessToken: string,
    postId: string,
    cursor: string | undefined,
    integration: Integration
  ): Promise<{ comments: SocialCommentDTO[]; nextCursor?: string }> {
    try {
      const query = `
        query GetComments($postId: ID!, $first: Int!, $after: String) {
          post(id: $postId) {
            comments(first: $first, after: $after) {
              edges {
                node {
                  id
                  content {
                    markdown
                    html
                  }
                  author {
                    id
                    name
                    username
                    profilePicture
                  }
                  dateAdded
                  totalReactions
                  replies(first: 1) {
                    totalDocuments
                  }
                }
              }
              pageInfo {
                hasNextPage
                endCursor
              }
            }
          }
        }
      `;

      const response = await this.fetch('https://gql.hashnode.com', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: accessToken,
        },
        body: JSON.stringify({
          query,
          variables: { postId, first: 50, after: cursor || null },
        }),
      });
      const json = await response.json() as any;
      if (Array.isArray(json?.errors) && json.errors.length > 0) {
        throw new Error('Hashnode comment fetch failed');
      }
      const edges = json?.data?.post?.comments?.edges || [];

      const comments: SocialCommentDTO[] = edges.map(({ node }: any) => ({
        platformCommentId: node.id,
        author: {
          id: node.author?.id || '',
          name: node.author?.name || '',
          username: node.author?.username,
          picture: node.author?.profilePicture,
        },
        // Hashnode exposes both rendered HTML and markdown; the plain-text inbox
        // and post thread must not show raw tags, so prefer HTML converted to text.
        content: node.content?.html
          ? htmlToText(node.content.html, { preserveAnchorText: true })
          : node.content?.markdown || '',
        createdAt: node.dateAdded,
        likeCount: node.totalReactions,
        replyCount: node.replies?.totalDocuments ?? 0,
        raw: node,
      }));

      const pageInfo = json?.data?.post?.comments?.pageInfo;
      const nextCursor = pageInfo?.hasNextPage ? pageInfo.endCursor : undefined;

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
    integration: Integration
  ): Promise<SocialCommentDTO> {
    const mutation = `
      mutation AddComment($input: AddCommentInput!) {
        addComment(input: $input) {
          comment {
            id
            content {
              html
              markdown
            }
            dateAdded
          }
        }
      }
    `;

    const ambiguousMessage =
      'Hashnode did not confirm whether the comment was posted. Check the post on Hashnode before trying again.';
    let response: Response;
    try {
      response = await this.fetch('https://gql.hashnode.com', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: accessToken,
        },
        body: JSON.stringify({
          query: mutation,
          variables: {
            input: {
              postId,
              contentMarkdown: message,
            },
          },
        }),
      });
    } catch (err) {
      // Keep the typed channel outcomes intact; any other transport failure
      // may have happened after Hashnode accepted the mutation, so retrying is
      // unsafe until the post is checked.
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
          // A 5xx response (or retry-exhausted 500) can arrive after Hashnode
          // accepted the mutation. Replace the generic failure text with
          // check-before-retrying guidance, but keep the HTTP status for
          // diagnostics.
          throw new SocialCommentAmbiguousError(
            this.identifier,
            ambiguousMessage,
            status
          );
        }
        // Definite rejection (4xx) or a pre-dispatch failure with no status:
        // rethrow unchanged.
        throw err;
      }
      throw new SocialCommentAmbiguousError(
        this.identifier,
        ambiguousMessage
      );
    }

    let json: any;
    try {
      json = await response.json();
    } catch {
      throw new SocialCommentAmbiguousError(
        this.identifier,
        ambiguousMessage
      );
    }

    const graphqlErrors = Array.isArray(json?.errors) ? json.errors : [];
    const commentPayload = json?.data?.addComment;
    if (graphqlErrors.length > 0 && commentPayload == null) {
      const detail = graphqlErrors
        .map((entry: any) => (typeof entry?.message === 'string' ? entry.message : ''))
        .filter(Boolean)
        .join('; ');
      throw new BadBody(
        this.identifier,
        JSON.stringify(json ?? {}),
        '{}',
        `Hashnode rejected the comment${detail ? `: ${detail}` : ''}`,
        400
      );
    }

    const comment = commentPayload?.comment;
    const commentId = typeof comment?.id === 'string' ? comment.id.trim() : '';
    if (!commentId) {
      throw new SocialCommentAmbiguousError(
        this.identifier,
        'Hashnode did not return the new comment id. Check the post on Hashnode before trying again.'
      );
    }

    return {
      platformCommentId: commentId,
      author: {
        id: integration.internalId,
        name: integration.name,
        username: integration.profile,
        picture: integration.picture,
      },
      content: message,
      createdAt: comment?.dateAdded || new Date().toISOString(),
    };
  }

  async replyToComment(
    id: string,
    accessToken: string,
    postId: string,
    parentCommentId: string,
    message: string,
    integration: Integration
  ): Promise<SocialCommentDTO> {
    const mutation = `
      mutation AddReply($input: AddReplyInput!) {
        addReply(input: $input) {
          reply {
            id
            content {
              html
              markdown
            }
            dateAdded
          }
        }
      }
    `;

    const ambiguousMessage =
      'Hashnode did not confirm whether the reply was posted. Check the comment on Hashnode before trying again.';
    let response: Response;
    try {
      response = await this.fetch('https://gql.hashnode.com', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: accessToken,
        },
        body: JSON.stringify({
          query: mutation,
          variables: {
            input: {
              commentId: parentCommentId,
              contentMarkdown: message,
            },
          },
        }),
      });
    } catch (err) {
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
          // A 5xx response can arrive after Hashnode accepted the reply.
          // Replace the generic failure text with check-before-retrying
          // guidance, but keep the HTTP status for diagnostics.
          throw new SocialCommentAmbiguousError(
            this.identifier,
            ambiguousMessage,
            status
          );
        }
        throw err;
      }
      throw new SocialCommentAmbiguousError(
        this.identifier,
        ambiguousMessage
      );
    }

    let json: any;
    try {
      json = await response.json();
    } catch {
      throw new SocialCommentAmbiguousError(
        this.identifier,
        ambiguousMessage
      );
    }

    const graphqlErrors = Array.isArray(json?.errors) ? json.errors : [];
    const replyPayload = json?.data?.addReply;
    if (graphqlErrors.length > 0 && replyPayload == null) {
      const detail = graphqlErrors
        .map((entry: any) => (typeof entry?.message === 'string' ? entry.message : ''))
        .filter(Boolean)
        .join('; ');
      throw new BadBody(
        this.identifier,
        JSON.stringify(json ?? {}),
        '{}',
        `Hashnode rejected the reply${detail ? `: ${detail}` : ''}`,
        400
      );
    }

    const reply = replyPayload?.reply;
    const replyId = typeof reply?.id === 'string' ? reply.id.trim() : '';
    if (!replyId) {
      throw new SocialCommentAmbiguousError(
        this.identifier,
        'Hashnode did not return the new reply id. Check the comment on Hashnode before trying again.'
      );
    }

    return {
      platformCommentId: replyId,
      parentPlatformCommentId: parentCommentId,
      author: {
        id: integration.internalId,
        name: integration.name,
        username: integration.profile,
        picture: integration.picture,
      },
      content: message,
      createdAt: reply?.dateAdded || new Date().toISOString(),
    };
  }

  async customFields() {
    return [
      {
        key: 'apiKey',
        label: 'API key',
        validation: `/^.{3,}$/`,
        type: 'password' as const,
      },
    ];
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    let body: { apiKey: string };
    try {
      const parsed = JSON.parse(Buffer.from(params.code, 'base64').toString());
      if (!parsed || typeof parsed !== 'object' || typeof parsed.apiKey !== 'string' || !parsed.apiKey.trim()) {
        throw new Error('Invalid callback');
      }
      body = parsed;
    } catch (err) {
      return 'Invalid credentials';
    }
    try {
      const {
        data: {
          me: { name, id, profilePicture, username },
        },
      } = await (
        await this.fetch('https://gql.hashnode.com', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `${body.apiKey}`,
          },
          body: JSON.stringify({
            query: `
                    query {
                      me {
                        name,
                        id,
                        profilePicture
                        username
                      }
                    }
                `,
          }),
        })
      ).json();

      return {
        refreshToken: '',
        expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
        accessToken: body.apiKey,
        id,
        name,
        picture: profilePicture || '',
        username,
      };
    } catch (err) {
      return 'Invalid credentials';
    }
  }

  async tags() {
    return tags.map((tag) => ({ value: tag.objectID, label: tag.name }));
  }

  @Tool({ description: 'Tags', dataSchema: [] })
  tagsList() {
    return tags;
  }

  @Tool({ description: 'Publications', dataSchema: [] })
  async publications(accessToken: string) {
    const {
      data: {
        me: {
          publications: { edges },
        },
      },
    } = await (
      await this.fetch('https://gql.hashnode.com', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `${accessToken}`,
        },
        body: JSON.stringify({
          query: `
            query {
              me {
                publications (first: 50) {
                  edges{
                    node {
                      id
                      title
                    }
                  }
                }
              }
            }
                `,
        }),
      })
    ).json();

    return edges.map(
      ({ node: { id, title } }: { node: { id: string; title: string } }) => ({
        id,
        name: title,
      })
    );
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const { settings } = postDetails?.[0] || { settings: {} };
    const query = jsonToGraphQLQuery(
      {
        mutation: {
          publishPost: {
            __args: {
              input: {
                title: settings.title,
                publicationId: settings.publication,
                ...(settings.canonical
                  ? { originalArticleURL: settings.canonical }
                  : {}),
                contentMarkdown: postDetails?.[0].message,
                tags: settings.tags.map((tag: any) => ({ id: tag.value })),
                ...(settings.subtitle ? { subtitle: settings.subtitle } : {}),
                ...(settings.main_image
                  ? {
                      coverImageOptions: {
                        coverImageURL: `${
                          settings?.main_image?.path?.indexOf('http') === -1
                            ? `${process.env.NEXT_PUBLIC_BACKEND_URL}/${process.env.NEXT_PUBLIC_UPLOAD_STATIC_DIRECTORY}`
                            : ``
                        }${settings?.main_image?.path}`,
                      },
                    }
                  : {}),
              },
            },
            post: {
              id: true,
              url: true,
            },
          },
        },
      },
      { pretty: true }
    );

    const {
      data: {
        publishPost: {
          post: { id: postId, url },
        },
      },
    } = await (
      await this.fetch('https://gql.hashnode.com', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `${accessToken}`,
        },
        body: JSON.stringify({
          query,
        }),
      })
    ).json();

    return [
      {
        id: postDetails?.[0].id,
        status: 'completed',
        postId: postId,
        releaseURL: url,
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

const __adapter = new HashnodeProvider();

export const hashnodeSocialModule: __ProviderModule<any, any> = {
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
