import {
  AuthTokenDetails,
  ClientInformation,
  DeletePostDetails,
  PollDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '../social-provider';
import { SocialCommentDTO } from '../social';
import { makeId, makeOauthState } from '../social-make-id';
import sharp from 'sharp';
import { lookup } from 'mime-types';
import { readOrFetch } from '@postmill-ai/helpers/utils/read.or.fetch';
import {
  hasExtension,
  stripUrlQuery,
} from '@postmill-ai/helpers/utils/has.extension';
import { timer } from '@postmill-ai/helpers/utils/timer';
import {
  BadBody,
  isRefreshTokenError,
  SocialAbstract,
  SocialRateLimitError,
  ValidityMedia,
} from '../social-base';
import type { Integration } from '@prisma/client';
import { PostPlug } from '@postmill-ai/helpers/decorators/post.plug';
import { Logger } from '@nestjs/common';
import { LinkedinDto } from '../social-dtos';
import imageToPDF from 'image-to-pdf';
import { Readable } from 'stream';
import { Rules } from '../social-rules-decorator';
import { runSocialDelete } from '../social-delete';

// The Linkedin-Version header for every LinkedIn request. LinkedIn supports
// each monthly version for one year, then rejects it: 202611 sunsets on
// 2027-11-16 (learn.microsoft.com/linkedin/marketing/versioning).
export const LINKEDIN_API_VERSION = '202611';

@Rules(
  'LinkedIn can have maximum one attachment when selecting video, when choosing a carousel on LinkedIn minimum amount of attachment must be two, and only pictures, if uploading a video, LinkedIn can have only one attachment'
)
export class LinkedinProvider extends SocialAbstract implements SocialProvider {
  private readonly logger = new Logger(LinkedinProvider.name);
  identifier = 'linkedin';
  name = 'LinkedIn';
  oneTimeToken = true;

  isBetweenSteps = false;
  // Member scopes only: the personal channel posts as the member and reads
  // /v2/userinfo (openid/profile). Organization scopes live on the LinkedIn
  // Page provider (its own override) — requesting them here made the personal
  // connect fail with unauthorized_scope_error on any app without the
  // Community Management API product, and that product must be the ONLY
  // product on an app, so a normal Postmill app can never carry it.
  scopes = ['openid', 'profile', 'w_member_social'];
  override maxConcurrentJob = 2; // LinkedIn has professional posting limits
  refreshWait = true;
  editor = 'normal' as const;
  dto = LinkedinDto;
  maxLength() {
    return 3000;
  }

  override async checkValidity(
    posts: Array<ValidityMedia[]>,
    vals: any
  ): Promise<string | true> {
    const [firstPost, ...restPosts] = posts ?? [];

    if (
      vals?.post_as_images_carousel &&
      ((firstPost?.length ?? 0) < 2 ||
        firstPost?.some((p) => hasExtension(p?.path, 'mp4')))
    ) {
      return 'Carousel can only be created with 2 or more images and no videos.';
    }

    if (
      (firstPost?.length ?? 0) > 1 &&
      firstPost?.some((p) => hasExtension(p?.path, 'mp4'))
    ) {
      return 'Can have maximum 1 media when selecting a video.';
    }
    if (restPosts?.some((p) => (p?.length ?? 0) > 0)) {
      return 'Comments can only contain text.';
    }
    return true;
  }

  override handleErrors(
    body: string
  ):
    | { type: 'refresh-token' | 'bad-body' | 'retry'; value: string }
    | undefined {
    if (body.indexOf('Unable to obtain activity') > -1) {
      return {
        type: 'retry',
        value: 'Unable to obtain activity',
      };
    }

    if (body.indexOf('resource is forbidden') > -1 || body.indexOf('Service Unavailable') > -1) {
      return {
        type: 'retry',
        value: 'Resource is forbidden',
      };
    }

    return undefined;
  }

  async refreshToken(refresh_token: string, clientInformation?: ClientInformation): Promise<AuthTokenDetails> {
    const {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_in,
    } = await (
      await this.fetch('https://www.linkedin.com/oauth/v2/accessToken', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token,
          client_id: clientInformation?.client_id || '',
          client_secret: clientInformation?.client_secret || '',
        }),
      })
    ).json();

    // /v2/userinfo is the OIDC profile endpoint — the only identity endpoint
    // open to apps on the modern (Sign In with OIDC) products. The legacy
    // /v2/me is gated behind the retired r_liteprofile and 403s for any app
    // created in the OIDC era (observed live: connect failed with an unmapped
    // "Unknown Error").
    const {
      name,
      sub: id,
      picture,
    } = await (
      await this.fetch('https://api.linkedin.com/v2/userinfo', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      })
    ).json();

    return {
      id,
      accessToken,
      refreshToken,
      expiresIn: expires_in,
      name,
      picture: picture || '',
      username: name,
    };
  }

  async generateAuthUrl(clientInformation?: ClientInformation) {
    const state = makeOauthState();
    const codeVerifier = makeId(30);
    const url = `https://www.linkedin.com/oauth/v2/authorization?response_type=code&client_id=${
      clientInformation?.client_id || ''
    }&prompt=none&redirect_uri=${encodeURIComponent(
      `${process.env.FRONTEND_URL}/integrations/social/linkedin`
    )}&state=${state}&scope=${encodeURIComponent(this.scopes.join(' '))}`;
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
    const body = new URLSearchParams();
    body.append('grant_type', 'authorization_code');
    body.append('code', params.code);
    body.append(
      'redirect_uri',
      `${process.env.FRONTEND_URL}/integrations/social/linkedin${
        params.refresh ? `?refresh=${params.refresh}` : ''
      }`
    );
    body.append('client_id', clientInformation?.client_id || '');
    body.append('client_secret', clientInformation?.client_secret || '');

    const {
      access_token: accessToken,
      expires_in: expiresIn,
      refresh_token: refreshToken,
      scope,
    } = await (
      await this.fetch('https://www.linkedin.com/oauth/v2/accessToken', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
      })
    ).json();

    this.checkScopes(this.scopes, scope);

    // /v2/userinfo only — legacy /v2/me 403s for OIDC-era apps (see
    // refreshToken). userinfo carries no vanity name; username falls back to
    // the display name.
    const {
      name,
      sub: id,
      picture,
    } = await (
      await this.fetch('https://api.linkedin.com/v2/userinfo', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      })
    ).json();

    return {
      id,
      accessToken,
      refreshToken,
      expiresIn,
      name,
      picture,
      username: name,
    };
  }

  async company(token: string, data: { url: string }) {
    const { url } = data;
    const getCompanyVanity = url.match(
      /^https?:\/\/(?:www\.)?linkedin\.com\/company\/([^/]+)\/?$/
    );
    if (!getCompanyVanity || !getCompanyVanity?.length) {
      throw new Error('Invalid LinkedIn company URL');
    }

    const { elements } = await (
      await this.fetch(
        `https://api.linkedin.com/v2/organizations?q=vanityName&vanityName=${getCompanyVanity[1]}`,
        {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            'X-Restli-Protocol-Version': '2.0.0',
            'LinkedIn-Version': LINKEDIN_API_VERSION,
            Authorization: `Bearer ${token}`,
          },
        }
      )
    ).json();

    return {
      options: elements.map((e: { localizedName: string; id: string }) => ({
        label: e.localizedName,
        value: `@[${e.localizedName}](urn:li:organization:${e.id})`,
      }))?.[0],
    };
  }

  protected async uploadPicture(
    fileName: string,
    accessToken: string,
    personId: string,
    picture: any,
    type = 'personal' as 'company' | 'personal'
  ) {
    // Determine the appropriate endpoint based on file type
    const isVideo = hasExtension(fileName, 'mp4');
    const isPdf = hasExtension(fileName, 'pdf');

    let endpoint: string;
    if (isVideo) {
      endpoint = 'videos';
    } else if (isPdf) {
      endpoint = 'documents';
    } else {
      endpoint = 'images';
    }

    const {
      value: { uploadUrl, image, video, document, uploadInstructions, ...all },
    } = await (
      await this.fetch(
        `https://api.linkedin.com/rest/${endpoint}?action=initializeUpload`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Restli-Protocol-Version': '2.0.0',
            'LinkedIn-Version': LINKEDIN_API_VERSION,
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            initializeUploadRequest: {
              owner:
                type === 'personal'
                  ? `urn:li:person:${personId}`
                  : `urn:li:organization:${personId}`,
              ...(isVideo
                ? {
                    fileSizeBytes: picture.length,
                    uploadCaptions: false,
                    uploadThumbnail: false,
                  }
                : {}),
            },
          }),
        }
      )
    ).json();

    const sendUrlRequest = uploadInstructions?.[0]?.uploadUrl || uploadUrl;
    const finalOutput = video || image || document;

    const etags = [];
    if (isVideo) {
      // Only the Videos API uses multipart chunked uploads. Each 2MB part is
      // PUT separately and the returned etags are passed to finalizeUpload.
      for (let i = 0; i < picture.length; i += 1024 * 1024 * 2) {
        const upload = await this.fetch(
          sendUrlRequest,
          {
            method: 'PUT',
            headers: {
              'X-Restli-Protocol-Version': '2.0.0',
              'LinkedIn-Version': LINKEDIN_API_VERSION,
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/octet-stream',
            },
            body: picture.slice(i, i + 1024 * 1024 * 2),
          },
          'linkedin',
          0,
          true
        );

        etags.push(upload.headers.get('etag'));
      }
    } else {
      // Images and documents (PDF carousels) use a single-shot upload URL and
      // must be sent as one PUT of the whole file. Chunking here would send
      // multiple overwriting PUTs to the same URL, leaving LinkedIn with only
      // the final chunk and corrupting anything larger than 2MB.
      await this.fetch(
        sendUrlRequest,
        {
          method: 'PUT',
          headers: {
            'X-Restli-Protocol-Version': '2.0.0',
            'LinkedIn-Version': LINKEDIN_API_VERSION,
            Authorization: `Bearer ${accessToken}`,
            ...(isPdf ? { 'Content-Type': 'application/pdf' } : {}),
          },
          body: picture,
        },
        'linkedin',
        0,
        true
      );
    }

    if (isVideo) {
      await this.fetch(
        'https://api.linkedin.com/rest/videos?action=finalizeUpload',
        {
          method: 'POST',
          body: JSON.stringify({
            finalizeUploadRequest: {
              video,
              uploadToken: '',
              uploadedPartIds: etags,
            },
          }),
          headers: {
            'X-Restli-Protocol-Version': '2.0.0',
            'LinkedIn-Version': LINKEDIN_API_VERSION,
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
        }
      );

      // After finalizing, the video is processed asynchronously. We have to
      // wait until it reaches the AVAILABLE status before attaching it to a
      // post, otherwise LinkedIn rejects the post with a processing error.
      await this.waitForMediaToBeReady(video, accessToken, 'videos');
    } else if (isPdf) {
      // Documents (PDF carousels) are processed asynchronously too and must be
      // AVAILABLE before being attached to a post, otherwise LinkedIn rejects
      // the post or publishes a broken carousel.
      if (type === 'company') {
        // Organization-owned documents can be polled for their status.
        await this.waitForMediaToBeReady(document, accessToken, 'documents');
      } else {
        // A w_member_social (personal) token is write-only for rest/documents
        // and can't perform the GET, so polling would always be forbidden.
        // Give LinkedIn a moment to finish processing before attaching it.
        await timer(10000);
      }
    } else {
      // Images are also processed asynchronously and must be AVAILABLE before
      // being attached to a post.
      if (type === 'company') {
        // Organization-owned images can be polled for their processing status.
        await this.waitForMediaToBeReady(image, accessToken, 'images');
      } else {
        // A w_member_social (personal) token is write-only for rest/images and
        // can't perform the GET, so polling would always be forbidden. Images
        // are quick to process, so we just give LinkedIn a moment before
        // attaching it to the post.
        await timer(10000);
      }
    }

    return finalOutput;
  }

  // Polls the "Get a Video"/"Get an Image" API until the media finishes
  // processing (status === AVAILABLE).
  // videos: https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/videos-api#get-a-video
  // images: https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/images-api#get-a-single-image
  private async waitForMediaToBeReady(
    urn: string,
    accessToken: string,
    type: 'videos' | 'images' | 'documents',
    maxAttempts = 20,
    intervalMs = 30000
  ): Promise<void> {
    const label =
      type === 'videos' ? 'video' : type === 'documents' ? 'document' : 'image';

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const json = await (
        await this.fetch(
          `https://api.linkedin.com/rest/${type}/${encodeURIComponent(urn)}`,
          {
            method: 'GET',
            headers: {
              'X-Restli-Protocol-Version': '2.0.0',
              'LinkedIn-Version': LINKEDIN_API_VERSION,
              'Content-Type': 'application/json',
              Authorization: `Bearer ${accessToken}`,
            },
          }
        )
      ).json();

      const { status, processingFailureReason } = json;

      if (status === 'AVAILABLE') {
        return;
      }

      if (status === 'PROCESSING_FAILED') {
        throw new BadBody(
          this.identifier,
          JSON.stringify(json),
          '{}',
          `LinkedIn ${label} processing failed${
            processingFailureReason ? `: ${processingFailureReason}` : ''
          }`
        );
      }

      // status is PROCESSING or WAITING_UPLOAD, keep polling.
      await timer(intervalMs);
    }

    throw new BadBody(
      this.identifier,
      '{}',
      '{}',
      `Timed out waiting for LinkedIn ${label} to be ready`
    );
  }

  protected fixText(text: string) {
    const pattern =
      /@\[[^\[\]]{1,500}\]\(urn:li:organization[^)]{1,500}\)/g;
    const matches = text.match(pattern) || [];
    const splitAll = text.split(pattern);
    const splitTextReformat = splitAll.map((p) => {
      return p
        .replace(/\\/g, '\\\\')
        .replace(/</g, '\\<')
        .replace(/>/g, '\\>')
        .replace(/#/g, '\\#')
        .replace(/~/g, '\\~')
        .replace(/_/g, '\\_')
        .replace(/\|/g, '\\|')
        .replace(/\[/g, '\\[')
        .replace(/]/g, '\\]')
        .replace(/\*/g, '\\*')
        .replace(/\(/g, '\\(')
        .replace(/\)/g, '\\)')
        .replace(/\{/g, '\\{')
        .replace(/}/g, '\\}')
        .replace(/@/g, '\\@');
    });

    const connectAll = splitTextReformat.reduce((all, current) => {
      const match = matches.shift();
      all.push(current);
      if (match) {
        all.push(match);
      }
      return all;
    }, [] as string[]);

    return connectAll.join('');
  }

  private async convertImagesToPdfCarousel(
    postDetails: PostDetails<LinkedinDto>[],
    firstPost: PostDetails<LinkedinDto>
  ): Promise<PostDetails<LinkedinDto>[]> {
    if (!firstPost.media?.length) {
      return postDetails;
    }

    // Fetch all images and get their dimensions
    const images = await Promise.all(
      firstPost.media.map(async (media) => {
        const raw = await readOrFetch(media.path);
        const image = sharp(raw, { animated: false }).toFormat('jpeg');
        const { width, height } = await image.metadata();
        const buffer = await image.toBuffer();
        return { buffer, width: width || 0, height: height || 0 };
      })
    );

    // Find the largest image by area to use as the PDF page size
    const largest = images.reduce((max, img) =>
      img.width * img.height > max.width * max.height ? img : max
    );

    const imageBuffers = images.map((img) => img.buffer);

    // Create a PDF sized to the largest image; it fills the page,
    // smaller images are fitted and centered within the same dimensions
    const pdfStream = imageToPDF(
      imageBuffers,
      [largest.width, largest.height]
    ) as unknown as Readable;
    const pdfBuffer = await this.streamToBuffer(pdfStream);

    // Replace the first post's media with the single PDF
    const [first, ...rest] = postDetails;
    return [
      {
        ...first,
        media: [
          {
            type: 'image' as const,
            path: 'carousel.pdf',
            buffer: pdfBuffer,
          } as any,
        ],
      },
      ...rest,
    ];
  }

  private async streamToBuffer(stream: Readable): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk) => chunks.push(chunk));
      stream.on('end', () => resolve(Buffer.concat(chunks)));
      stream.on('error', reject);
    });
  }

  private async processMediaForPosts(
    postDetails: PostDetails<LinkedinDto>[],
    accessToken: string,
    personId: string,
    type: 'company' | 'personal'
  ): Promise<Record<string, string[]>> {
    const mediaUploads = await Promise.all(
      postDetails.flatMap(
        (post) =>
          post.media?.map(async (media) => {
            let mediaBuffer: Buffer;

            // Check if media has a buffer (from PDF conversion)
            if (
              media &&
              typeof media === 'object' &&
              'buffer' in media &&
              Buffer.isBuffer(media.buffer)
            ) {
              mediaBuffer = (media as any).buffer;
            } else {
              mediaBuffer = await this.prepareMediaBuffer(media.path);
            }

            const uploadedMediaId = await this.uploadPicture(
              media.path,
              accessToken,
              personId,
              mediaBuffer,
              type
            );

            return {
              id: uploadedMediaId,
              postId: post.id,
            };
          }) || []
      )
    );

    return mediaUploads.reduce((acc, upload) => {
      if (!upload?.id) return acc;

      acc[upload.postId] = acc[upload.postId] || [];
      acc[upload.postId].push(upload.id);
      return acc;
    }, {} as Record<string, string[]>);
  }

  private async prepareMediaBuffer(mediaUrl: string): Promise<Buffer> {
    const isVideo = hasExtension(mediaUrl, 'mp4');
    // mime-types looks at the extension of the whole string, so a query string
    // would hide it; strip it the same way hasExtension does.
    const isGif = lookup(stripUrlQuery(mediaUrl)) === 'image/gif';

    if (isVideo || isGif) {
      return Buffer.from(await readOrFetch(mediaUrl));
    }

    return await sharp(await readOrFetch(mediaUrl), { animated: false })
      .toFormat('jpeg')
      .resize({ width: 1000 })
      .toBuffer();
  }

  private buildPostContent(isPdf: boolean, mediaIds: string[], pdfTitle?: string) {
    if (mediaIds.length === 0) {
      return {};
    }

    if (mediaIds.length === 1) {
      return {
        content: {
          media: {
            ...(isPdf ? { title: pdfTitle || 'slides' } : {}),
            id: mediaIds[0],
          },
        },
      };
    }

    return {
      content: {
        multiImage: {
          images: mediaIds.map((id) => ({ id })),
        },
      },
    };
  }

  private createLinkedInPostPayload(
    id: string,
    type: 'company' | 'personal',
    message: string,
    mediaIds: string[],
    isPdf: boolean,
    pdfTitle?: string,
    poll?: PollDetails
  ) {
    const author =
      type === 'personal' ? `urn:li:person:${id}` : `urn:li:organization:${id}`;

    const content = this.buildPostContent(isPdf, mediaIds, pdfTitle);

    const payload = {
      author,
      commentary: this.fixText(message),
      visibility: 'PUBLIC' as const,
      distribution: {
        feedDistribution: 'MAIN_FEED' as const,
        targetEntities: [] as string[],
        thirdPartyDistributionChannels: [] as string[],
      },
      ...content,
      lifecycleState: 'PUBLISHED' as const,
      isReshareDisabledByAuthor: false,
    };

    if (poll?.options?.length) {
      const hours = Math.min(Math.max(poll.duration || 24, 1), 168);
      const duration = hours <= 24 ? 'ONE_DAY' : hours <= 72 ? 'THREE_DAYS' : 'ONE_WEEK';

      payload['content'] = {
        ...((payload as any).content || {}),
        poll: {
          options: poll.options.map((text) => ({ text })),
          settings: { duration },
        },
      };
    }

    return payload;
  }

  private async createMainPost(
    id: string,
    accessToken: string,
    firstPost: PostDetails<LinkedinDto>,
    mediaIds: string[],
    type: 'company' | 'personal',
    isPdf: boolean
  ): Promise<string> {
    const pdfTitle = isPdf
      ? firstPost.settings?.carousel_name || 'slides'
      : undefined;

    const postPayload = this.createLinkedInPostPayload(
      id,
      type,
      firstPost.message,
      mediaIds,
      isPdf,
      pdfTitle,
      firstPost.poll
    );

    const response = await this.fetch(`https://api.linkedin.com/rest/posts`, {
      method: 'POST',
      headers: {
        'LinkedIn-Version': LINKEDIN_API_VERSION,
        'X-Restli-Protocol-Version': '2.0.0',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(postPayload),
    });

    // The kernel fetch already throws on any non-2xx; every 2xx (200/201/202…)
    // is a success here, so no further status check is needed.
    return response.headers.get('x-restli-id') || '';
  }

  private async createCommentPost(
    id: string,
    accessToken: string,
    post: PostDetails,
    parentPostId: string,
    type: 'company' | 'personal',
    parentCommentId?: string
  ): Promise<string> {
    const actor =
      type === 'personal' ? `urn:li:person:${id}` : `urn:li:organization:${id}`;
    const parentComment = parentCommentId
      ? await this.threadParentCommentUrn(
          accessToken,
          parentPostId,
          parentCommentId
        )
      : undefined;

    // A nested reply posts to the parent comment's URN, with `object` set to
    // the post and `parentComment` set to the parent comment's URN.
    const response = await this.fetch(
      `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(
        parentComment ?? parentPostId
      )}/comments`,
      {
        method: 'POST',
        headers: {
          'LinkedIn-Version': LINKEDIN_API_VERSION,
          'X-Restli-Protocol-Version': '2.0.0',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          actor,
          object: parentPostId,
          ...(parentComment ? { parentComment } : {}),
          message: {
            text: this.fixText(post.message),
          },
        }),
      }
    );

    const headerId = response.headers.get('x-restli-id');
    if (headerId) {
      return headerId;
    }
    const { id: commentId } = await response.json();
    return commentId || '';
  }

  // LinkedIn nests replies one level deep, and a comment URN is keyed by the
  // thread LinkedIn reports (an activity URN), not by the post URN we store.
  // Read the previous follow-up and reply to its top-level comment: its
  // `parentComment` when it is itself a reply, otherwise its own `commentUrn`.
  // A transient or ambiguous lookup failure is propagated so the publish can
  // retry instead of posting the follow-up as a root comment. Only a
  // definitive "comment no longer exists" response falls back to the post.
  private async threadParentCommentUrn(
    accessToken: string,
    postId: string,
    commentId: string
  ): Promise<string | undefined> {
    let response: Response;
    try {
      response = await this.fetch(
        `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(
          postId
        )}/comments/${encodeURIComponent(commentId)}`,
        {
          headers: {
            'LinkedIn-Version': LINKEDIN_API_VERSION,
            'X-Restli-Protocol-Version': '2.0.0',
            Authorization: `Bearer ${accessToken}`,
          },
        }
      );
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status === 404 || status === 410) {
        this.logger.warn(
          'LinkedIn thread follow-up: previous comment no longer exists; commenting on the post'
        );
        return undefined;
      }
      throw err;
    }

    const comment = (await response.json()) as any;
    const parent = comment?.parentComment || comment?.commentUrn;
    if (typeof parent === 'string' && parent.startsWith('urn:li:comment:')) {
      return parent;
    }

    throw new Error(
      `LinkedIn thread follow-up: previous comment ${commentId} lookup returned no usable comment URN`
    );
  }

  private createPostResponse(
    postId: string,
    originalPostId: string,
    isMainPost: boolean = false
  ): PostResponse {
    const baseUrl = isMainPost
      ? 'https://www.linkedin.com/feed/update/'
      : 'https://www.linkedin.com/embed/feed/update/';

    return {
      status: 'posted',
      postId,
      id: originalPostId,
      releaseURL: `${baseUrl}${postId}`,
    };
  }

  async deletePost(
    id: string,
    accessToken: string,
    postDetails: DeletePostDetails,
    _integration: Integration
  ) {
    const actorQuery =
      postDetails.parentReleaseId && this.isCompanyContext
        ? `?actor=${encodeURIComponent(this.actorUrn(id))}`
        : '';
    const endpoint = (postDetails.parentReleaseId
      ? `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(
          postDetails.rootReleaseId || postDetails.parentReleaseId
        )}/comments/${encodeURIComponent(postDetails.releaseId)}`
      : `https://api.linkedin.com/rest/posts/${encodeURIComponent(
          postDetails.releaseId
        )}`) + actorQuery;
    return runSocialDelete(() =>
      this.fetch(endpoint, {
        method: 'DELETE',
        headers: {
          'LinkedIn-Version': LINKEDIN_API_VERSION,
          'X-Restli-Protocol-Version': '2.0.0',
          Authorization: `Bearer ${accessToken}`,
        },
      })
    );
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<LinkedinDto>[],
    integration: Integration,
    clientInformation?: ClientInformation,
    type = 'personal' as 'company' | 'personal'
  ): Promise<PostResponse[]> {
    let processedPostDetails = postDetails;
    const [firstPost] = postDetails;

    // Check if we should convert images to PDF carousel
    if (firstPost.settings?.post_as_images_carousel) {
      processedPostDetails = await this.convertImagesToPdfCarousel(
        postDetails,
        firstPost
      );
    }

    const [processedFirstPost] = processedPostDetails;

    // Process and upload media for the first post only
    const uploadedMedia = await this.processMediaForPosts(
      [processedFirstPost],
      accessToken,
      id,
      type
    );

    // Get media IDs for the main post
    const mainPostMediaIds = (
      uploadedMedia[processedFirstPost.id] || []
    ).filter(Boolean);

    // Create the main LinkedIn post
    const mainPostId = await this.createMainPost(
      id,
      accessToken,
      processedFirstPost,
      mainPostMediaIds,
      type,
      !!firstPost.settings?.post_as_images_carousel
    );

    // Return response for main post only
    return [this.createPostResponse(mainPostId, processedFirstPost.id, true)];
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails<LinkedinDto>[],
    integration: Integration,
    clientInformation?: ClientInformation,
    type = 'personal' as 'company' | 'personal'
  ): Promise<PostResponse[]> {
    const [commentPost] = postDetails;

    const commentPostId = await this.createCommentPost(
      id,
      accessToken,
      commentPost,
      postId,
      type,
      lastCommentId
    );

    return [
      {
        ...this.createPostResponse(commentPostId, commentPost.id, false),
        releaseURL: `https://www.linkedin.com/embed/feed/update/${postId}`,
      },
    ];
  }

  @PostPlug({
    identifier: 'linkedin-add-comment',
    title: 'Add comments by a different account',
    description: 'Add accounts to comment on your post',
    pickIntegration: ['linkedin', 'linkedin-page'],
    fields: [
      {
        name: 'comment',
        description: 'The comment to add to the post',
        type: 'textarea',
        placeholder: 'Enter your comment here',
      },
    ],
  })
  async addComment(
    integration: Integration,
    originalIntegration: Integration,
    postId: string,
    information: any,
    isPersonal = true
  ) {
    return this.comment(
      integration.internalId,
      postId,
      undefined,
      integration.token,
      [
        {
          id: makeId(10),
          message: information.comment,
          media: [],
          settings: {
            post_as_images_carousel: false,
          },
        },
      ],
      integration,
      undefined,
      isPersonal ? 'personal' : 'company'
    );
  }

  @PostPlug({
    identifier: 'linkedin-repost-post-users',
    title: 'Add Re-posters',
    description: 'Add accounts to repost your post',
    pickIntegration: ['linkedin', 'linkedin-page'],
    fields: [],
  })
  async repostPostUsers(
    integration: Integration,
    originalIntegration: Integration,
    postId: string,
    information: any,
    isPersonal = true
  ) {
    await this.fetch(`https://api.linkedin.com/rest/posts`, {
      body: JSON.stringify({
        author:
          (isPersonal ? 'urn:li:person:' : `urn:li:organization:`) +
          `${integration.internalId}`,
        commentary: '',
        visibility: 'PUBLIC',
        distribution: {
          feedDistribution: 'MAIN_FEED',
          targetEntities: [],
          thirdPartyDistributionChannels: [],
        },
        lifecycleState: 'PUBLISHED',
        isReshareDisabledByAuthor: false,
        reshareContext: {
          parent: postId,
        },
      }),
      method: 'POST',
      headers: {
        'X-Restli-Protocol-Version': '2.0.0',
        'Content-Type': 'application/json',
        'LinkedIn-Version': LINKEDIN_API_VERSION,
        Authorization: `Bearer ${integration.token}`,
      },
    });
  }

  override async mention(token: string, data: { query: string }) {
    const { elements } = await (
      await this.fetch(
        `https://api.linkedin.com/v2/organizations?q=vanityName&vanityName=${encodeURIComponent(
          data.query
        )}&projection=(elements*(id,localizedName,logoV2(original~:playableStreams)))`,
        {
          headers: {
            'X-Restli-Protocol-Version': '2.0.0',
            'Content-Type': 'application/json',
            'LinkedIn-Version': LINKEDIN_API_VERSION,
            Authorization: `Bearer ${token}`,
          },
        }
      )
    ).json();

    return elements.map((p: any) => ({
      id: String(p.id),
      label: p.localizedName,
      image:
        p.logoV2?.['original~']?.elements?.[0]?.identifiers?.[0]?.identifier ||
        '',
    }));
  }

  mentionFormat(idOrHandle: string, name: string) {
    return `@[${name.replace('@', '')}](urn:li:organization:${idOrHandle})`;
  }

  private get isCompanyContext(): boolean {
    return this.identifier === 'linkedin-page';
  }

  private actorUrn(id: string): string {
    return this.isCompanyContext
      ? `urn:li:organization:${id}`
      : `urn:li:person:${id}`;
  }

  // LinkedIn keys comments and comment likes by a composite URN built from the
  // thread URN and the bare comment id, e.g.
  // urn:li:comment:(urn:li:activity:999,456). Synced rows store only the bare
  // id, and the thread (a share/activity URN) can differ from the post URN, so
  // read the comment and use the URN LinkedIn reports for it. Tolerate an
  // already-composite id so we never double-wrap it.
  private async resolveCommentUrn(
    accessToken: string,
    postId: string,
    commentId: string
  ): Promise<string> {
    if (commentId.startsWith('urn:li:comment:')) {
      return commentId;
    }

    try {
      const response = await this.fetch(
        `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(
          postId
        )}/comments/${encodeURIComponent(commentId)}`,
        {
          headers: {
            'X-Restli-Protocol-Version': '2.0.0',
            'LinkedIn-Version': LINKEDIN_API_VERSION,
            Authorization: `Bearer ${accessToken}`,
          },
        }
      );

      const comment = (await response.json()) as any;
      if (typeof comment?.commentUrn === 'string' && comment.commentUrn) {
        return comment.commentUrn;
      }
      if (typeof comment?.object === 'string' && comment.object) {
        return `urn:li:comment:(${comment.object},${comment.id ?? commentId})`;
      }
    } catch (err) {
      this.logger.warn(
        `LinkedIn comment URN lookup failed for ${commentId}: ${
          (err as Error)?.message || String(err)
        }`
      );
    }

    // Last resort: treat the post itself as the thread (ugcPost posts do).
    return `urn:li:comment:(${postId},${commentId})`;
  }

  // LinkedIn reports a reply's parent as a composite URN, e.g.
  // urn:li:comment:(urn:li:activity:999,456), while the comment itself is keyed
  // by its bare id. The inbox matches children to parents by platform id, so
  // store the bare id to keep synced replies nested.
  private bareCommentId(commentIdOrUrn?: string): string | undefined {
    if (!commentIdOrUrn || !commentIdOrUrn.startsWith('urn:li:comment:')) {
      return commentIdOrUrn;
    }
    const match = commentIdOrUrn.match(/,([^,)]+)\)$/);
    return match ? match[1] : commentIdOrUrn;
  }

  override get commentsCapabilities() {
    return { read: true, reply: true, like: true };
  }

  // LinkedIn documents a comment's creation time as `created.time` (epoch ms).
  // `createdAt` is kept as a fallback for responses that still return it.
  private commentCreatedAt(comment: any): string {
    const value = comment?.created?.time ?? comment?.createdAt;
    return value ? new Date(value).toISOString() : '';
  }

  // A full sync must return nested replies too: reconciliation soft-deletes
  // stored comments the provider doesn't return, so app-created LinkedIn replies
  // vanish from the inbox unless they are fetched from the parent's comment URN.
  private async fetchCommentPage(
    target: string,
    accessToken: string,
    start: number
  ): Promise<any[]> {
    const response = await this.fetch(
      `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(
        target
      )}/comments?q=comments&start=${start}&count=50&projection=(elements*(actor~(id,localizedFirstName,localizedLastName,profilePicture~:playableStreams),id,message,created,createdAt,parentComment,commentUrn,object,commentsSummary))`,
      {
        headers: {
          'X-Restli-Protocol-Version': '2.0.0',
          'LinkedIn-Version': LINKEDIN_API_VERSION,
          Authorization: `Bearer ${accessToken}`,
        },
      }
    );

    const json = await response.json() as any;

    // An empty list is authoritative for comment reconciliation, so only a
    // real elements array may produce one. A 2xx error envelope or a body
    // without `elements` must throw, otherwise the sync treats it as proof
    // that every stored comment was deleted (agents/providers/social.md §7).
    if (!Array.isArray(json?.elements)) {
      const detail =
        (typeof json?.error?.message === 'string' && json.error.message.trim()) ||
        (typeof json?.message === 'string' && json.message.trim()) ||
        undefined;
      throw new BadBody(
        this.identifier,
        JSON.stringify(json),
        '{}',
        detail || 'LinkedIn comment fetch returned a malformed response'
      );
    }

    return json.elements;
  }

  private mapComment(el: any, fallbackParentId?: string): SocialCommentDTO {
    const actorDetails = el?.['actor~'] || {};
    const firstName = actorDetails?.localizedFirstName || '';
    const lastName = actorDetails?.localizedLastName || '';
    const authorName = `${firstName} ${lastName}`.trim() || el.actor?.split(':').pop() || '';
    const actorPicture = actorDetails?.['profilePicture~']?.elements?.[0]?.identifiers?.[0]?.identifier;

    const actorUrn = el.actor?.replace('urn:li:', '').split(':') || [];
    const authorType = actorUrn[0] || '';
    const authorId = actorUrn[1] || el.actor || '';

    return {
      platformCommentId: el.id,
      parentPlatformCommentId: el.parentComment
        ? this.bareCommentId(el.parentComment)
        : fallbackParentId,
      author: {
        id: el.actor || '',
        name: authorName,
        username: authorId,
        picture: actorPicture,
        profileUrl: authorType === 'person'
          ? `https://www.linkedin.com/in/${authorId}/`
          : authorType === 'organization'
            ? `https://www.linkedin.com/company/${authorId}/`
            : undefined,
      },
      content: el.message?.text || '',
      createdAt: this.commentCreatedAt(el),
      raw: el,
    };
  }

  async fetchComments(
    id: string,
    accessToken: string,
    postId: string,
    cursor: string | undefined,
    _integration: Integration
  ): Promise<{ comments: SocialCommentDTO[]; nextCursor?: string; complete?: boolean }> {
    try {
      const start = cursor ? parseInt(cursor, 10) : 0;
      const pageSize = 50;
      const MAX_REPLY_CONCURRENCY = 5;
      // Cap the total vendor requests for one fetchComments call, including
      // the root page. A 50-root page with replies would otherwise fan out
      // into 50+ serial requests, and the sync service pages roots up to five
      // times before larger reply threads are counted.
      const MAX_REQUESTS_PER_FETCH = 25;
      let remainingRequests = MAX_REQUESTS_PER_FETCH - 1;
      let complete = true;

      // LinkedIn's post-level comment list holds first-level comments only;
      // nested replies are fetched from their parent's composite comment URN.
      const elements = await this.fetchCommentPage(postId, accessToken, start);

      const comments: SocialCommentDTO[] = elements.map((el: any) =>
        this.mapComment(el)
      );

      const replyRoots: Array<{
        el: any;
        commentUrn: string;
        totalReplies: number;
      }> = [];
      for (const el of elements) {
        const summary = el?.commentsSummary || {};
        const totalReplies = Number(
          summary.aggregatedTotalComments ?? summary.totalFirstLevelComments ?? 0
        );
        if (!(totalReplies > 0)) continue;

        const commentUrn =
          el.commentUrn ||
          (el.object && el.id ? `urn:li:comment:(${el.object},${el.id})` : undefined);
        if (!commentUrn) continue;

        replyRoots.push({ el, commentUrn, totalReplies });
      }

      // Fetch independent roots through a small bounded worker pool. Each
      // reply page reserves one unit from the shared request budget before it
      // is sent; once the budget runs out, keep the rows already fetched but
      // return complete:false so deletion reconciliation stays disabled.
      const repliesByRoot: SocialCommentDTO[][] = replyRoots.map(() => []);
      let failed = false;
      if (replyRoots.length) {
        if (remainingRequests <= 0) {
          complete = false;
        } else {
          let nextRoot = 0;
          const worker = async () => {
            for (;;) {
              if (failed) return;
              const rootIndex = nextRoot++;
              if (rootIndex >= replyRoots.length) return;
              const { el, commentUrn, totalReplies } = replyRoots[rootIndex];

              for (let replyStart = 0; ; replyStart += pageSize) {
                if (failed) return;
                if (remainingRequests <= 0) {
                  complete = false;
                  return;
                }
                remainingRequests--;

                let replies: any[];
                try {
                  replies = await this.fetchCommentPage(
                    commentUrn,
                    accessToken,
                    replyStart
                  );
                } catch (err) {
                  failed = true;
                  throw err;
                }
                for (const reply of replies) {
                  repliesByRoot[rootIndex].push(this.mapComment(reply, el.id));
                }
                if (
                  replies.length < pageSize ||
                  replyStart + pageSize >= totalReplies
                ) {
                  break;
                }
              }
            }
          };

          const results = await Promise.allSettled(
            Array.from(
              { length: Math.min(MAX_REPLY_CONCURRENCY, replyRoots.length) },
              () => worker()
            )
          );
          const rejected = results.find(
            (result): result is PromiseRejectedResult => result.status === 'rejected'
          );
          if (rejected) throw rejected.reason;
        }
      }

      for (const replies of repliesByRoot) {
        comments.push(...replies);
      }

      const nextCursor = elements.length >= pageSize ? String(start + pageSize) : undefined;

      return {
        comments,
        nextCursor,
        ...(complete ? {} : { complete: false }),
      };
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
    // A reply to the post itself arrives with the post's own release id as
    // the "parent" (SocialCommentsService.replyToPost); treat that as a
    // top-level comment. Nested replies post to the parent comment's URN,
    // with `object` set to the post URN and `parentComment` set to the
    // parent comment's URN, as LinkedIn documents.
    const isTopLevel = !parentCommentId || parentCommentId === postId;
    const parentCommentUrn = isTopLevel
      ? undefined
      : await this.resolveCommentUrn(accessToken, postId, parentCommentId);

    const ambiguousMessage =
      'LinkedIn did not confirm whether the reply was posted. Check the post on LinkedIn before trying again to avoid posting a duplicate.';

    let response: Response;
    try {
      response = await this.fetch(
        `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(
          parentCommentUrn ?? postId
        )}/comments`,
        {
          method: 'POST',
          headers: {
            'LinkedIn-Version': LINKEDIN_API_VERSION,
            'X-Restli-Protocol-Version': '2.0.0',
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            actor: this.actorUrn(id),
            object: postId,
            ...(parentCommentUrn ? { parentComment: parentCommentUrn } : {}),
            message: {
              text: this.fixText(message),
            },
          }),
        }
      );
    } catch (err) {
      this.logger.error(`LinkedIn replyToComment error: ${(err as Error)?.message || String(err)}`);
      if (
        isRefreshTokenError(err) ||
        err instanceof SocialRateLimitError
      ) {
        throw err;
      }
      if (err instanceof Error && err.name === 'BadBodyError') {
        const status = (err as { status?: unknown }).status;
        if (typeof status === 'number' && status >= 500) {
          throw new BadBody(this.identifier, '{}', '{}', ambiguousMessage, status);
        }
        // A definite rejection (4xx) or a pre-dispatch failure did not create
        // the comment, so keep the provider's own failure intact.
        throw err;
      }
      // A lost response or connection failure may have happened after LinkedIn
      // accepted the POST. Surface a check-before-retrying outcome instead of
      // pretending the reply failed outright.
      throw new BadBody(this.identifier, '{}', '{}', ambiguousMessage);
    }

    let commentId = (response.headers.get('x-restli-id') || '').trim();
    if (!commentId) {
      let json: any;
      try {
        json = await response.json();
      } catch {
        throw new BadBody(this.identifier, '{}', '{}', ambiguousMessage);
      }
      commentId = typeof json?.id === 'string' ? json.id.trim() : '';
      if (!commentId) {
        throw new BadBody(this.identifier, '{}', '{}', ambiguousMessage);
      }
    }

    return {
      platformCommentId: commentId,
      parentPlatformCommentId: this.bareCommentId(parentCommentId),
      author: {
        id: integration.internalId,
        name: integration.name,
        username: integration.profile,
        picture: integration.picture,
      },
      content: message,
      createdAt: new Date().toISOString(),
    };
  }

  async likeComment(
    id: string,
    accessToken: string,
    postId: string,
    commentId: string,
    like: boolean,
    _integration: Integration
  ) {
    const actor = this.actorUrn(id);

    try {
      // Likes target the comment's composite URN, not the bare numeric id.
      const targetUrn = await this.resolveCommentUrn(
        accessToken,
        postId,
        commentId
      );

      if (like) {
        await this.fetch(
          `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(
            targetUrn
          )}/likes`,
          {
            method: 'POST',
            headers: {
              'X-Restli-Protocol-Version': '2.0.0',
              'LinkedIn-Version': LINKEDIN_API_VERSION,
              'Content-Type': 'application/json',
              Authorization: `Bearer ${accessToken}`,
            },
            // LinkedIn wants the root post URN in `object` so it can resolve
            // the reaction's thread alongside the comment URN in the path.
            body: JSON.stringify({ actor, object: postId }),
          }
        );

        return { liked: true };
      } else {
        await this.fetch(
          `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(
            targetUrn
          )}/likes/${encodeURIComponent(actor)}?actor=${encodeURIComponent(
            actor
          )}`,
          {
            method: 'DELETE',
            headers: {
              'X-Restli-Protocol-Version': '2.0.0',
              'LinkedIn-Version': LINKEDIN_API_VERSION,
              Authorization: `Bearer ${accessToken}`,
            },
          }
        );

        return { liked: false };
      }
    } catch (err) {
      this.logger.error(`LinkedIn likeComment error: ${(err as Error)?.message || String(err)}`);
      throw err;
    }
  }
}
