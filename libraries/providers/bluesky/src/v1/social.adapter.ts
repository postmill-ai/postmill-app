import {
  AnalyticsData,
  AuthTokenDetails,
  ChannelSetupDescriptor,
  DeletePostDetails,
  PostDetails,
  PostResponse,
  SocialCommentAuthor,
  SocialCommentDTO,
  SocialPublishedPost,
  SocialProvider,
} from '@postmill-ai/provider-kernel';
import { BlueskyDto } from '@postmill-ai/provider-kernel';
import { makeId, makeOauthState } from '@postmill-ai/provider-kernel';
import {
  BadBody,
  isRefreshTokenError,
  RefreshToken,
  SocialAbstract,
  SocialCommentAmbiguousError,
  SocialRateLimitError,
  ValidityMedia,
} from '@postmill-ai/provider-kernel';
import {
  BskyAgent,
  RichText,
  AppBskyEmbedVideo,
  AppBskyVideoDefs,
  AtpAgent,
  BlobRef,
} from '@atproto/api';
import { Logger } from '@nestjs/common';
import dayjs from 'dayjs';
import { Integration } from '@prisma/client';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import sharp from 'sharp';
import { Plug } from '@postmill-ai/helpers/decorators/plug.decorator';
import { timer } from '@postmill-ai/helpers/utils/timer';
import { runSocialDelete } from '@postmill-ai/provider-kernel';
import { stripHtmlValidation } from '@postmill-ai/helpers/utils/strip.html.validation';
import { Rules } from '@postmill-ai/provider-kernel';
import {
  hasExtension,
  stripUrlQuery,
} from '@postmill-ai/helpers/utils/has.extension';
import { isSafePublicHttpsUrl } from '@postmill-ai/provider-kernel';
import net from 'node:net';

import { metadata as providerMetadata } from './metadata';

/**
 * Channel-aware fetch used by the Bluesky adapter. It is `SocialAbstract.fetch`
 * bound to the Bluesky identifier (SSRF-safe dispatcher, per-channel VPN egress,
 * timeout + retry) with support for a per-call timeout override.
 */
type ChannelFetch = (
  input: RequestInfo | URL,
  init?: RequestInit & { timeoutMs?: number; validateRedirects?: boolean }
) => Promise<Response>;

/**
 * Post media URLs are user-influenced, so they must be public HTTPS before they
 * reach the channel transport. Media requests also set `validateRedirects` so
 * the transport checks every hop while retaining per-channel VPN egress.
 */
async function assertSafeMediaUrl(url: string): Promise<void> {
  if (!(await isSafePublicHttpsUrl(url))) {
    throw new Error('Blocked URL');
  }
}

// S-19: validate decoded callback payload before use.
function validateBlueskyCallback(value: unknown): { service: string; identifier: string; password: string } {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid callback');
  }
  const body = value as Record<string, unknown>;
  if (
    typeof body.service !== 'string' ||
    typeof body.identifier !== 'string' ||
    typeof body.password !== 'string' ||
    !body.service.trim() ||
    !body.identifier.trim() ||
    !body.password.trim()
  ) {
    throw new Error('Invalid callback');
  }
  let url: URL;
  try {
    url = new URL(body.service);
  } catch {
    throw new Error('Invalid service URL');
  }
  if (url.protocol !== 'https:') {
    throw new Error('Service URL must use HTTPS');
  }
  const hostname = url.hostname.toLowerCase();
  if (!hostname || hostname === 'localhost' || net.isIP(hostname)) {
    throw new Error('Invalid service hostname');
  }
  return {
    service: body.service,
    identifier: body.identifier,
    password: body.password,
  };
}
async function reduceImageBySize(
  url: string,
  fetchImpl: ChannelFetch,
  maxSizeKB = 976
) {
  try {
    // The post image is user-influenced: require public HTTPS initially and at
    // every redirect while using the channel transport (VPN egress + SSRF guard).
    await assertSafeMediaUrl(url);
    const response = await fetchImpl(url, { validateRedirects: true });
    if (!response.ok) {
      throw new Error(`Failed to fetch image: ${response.statusText}`);
    }
    const arrayBuffer = await response.arrayBuffer();
    let imageBuffer = Buffer.from(arrayBuffer);

    // Use sharp to get the metadata of the image
    const metadata = await sharp(imageBuffer).metadata();
    let width = metadata.width!;
    let height = metadata.height!;

    // Resize iteratively until the size is below the threshold
    while (imageBuffer.length / 1024 > maxSizeKB) {
      width = Math.floor(width * 0.9); // Reduce dimensions by 10%
      height = Math.floor(height * 0.9);

      // Resize the image
      const resizedBuffer = await sharp(imageBuffer)
        .resize({ width, height })
        .toBuffer();

      imageBuffer = resizedBuffer;

      if (width < 10 || height < 10) break; // Prevent overly small dimensions
    }

    return { width, height, buffer: imageBuffer };
  } catch (error) {
    console.error(
      'Error processing image:',
      (error as Error)?.message || 'unknown'
    );
    throw error;
  }
}

async function uploadVideo(
  agent: AtpAgent,
  videoPath: string,
  fetchImpl: ChannelFetch
): Promise<AppBskyEmbedVideo.Main> {
  // The service-auth audience must be the account's OWN PDS, not the login
  // entryway: accounts on sharded bsky.network PDSes (e.g.
  // discina.us-west.host.bsky.network) get "invalid token audience" when aud
  // is did:web:bsky.social (observed live). Resolve the PDS endpoint from the
  // DID doc; fall back to the entryway host.
  async function pdsServiceDid(): Promise<string> {
    try {
      const res = await fetchImpl(
        `https://plc.directory/${agent.session!.did}`
      );
      if (res.ok) {
        const doc = (await res.json()) as {
          service?: Array<{ id?: string; type?: string; serviceEndpoint?: string }>;
        };
        const pds = doc?.service?.find(
          (s) => s.id === '#atproto_pds' || s.type === 'AtprotoPersonalDataServer'
        );
        const host = pds?.serviceEndpoint
          ? new URL(pds.serviceEndpoint).host
          : undefined;
        if (host) return `did:web:${host}`;
      }
    } catch {
      // Fall through to the entryway host.
    }
    return `did:web:${agent.dispatchUrl.host}`;
  }

  const { data: serviceAuth } = await agent.com.atproto.server.getServiceAuth({
    aud: await pdsServiceDid(),
    lxm: 'com.atproto.repo.uploadBlob',
    exp: Date.now() / 1000 + 60 * 30, // 30 minutes
  });

  async function downloadVideo(
    url: string
  ): Promise<{ video: Buffer; size: number }> {
    // The post video is user-influenced: require public HTTPS initially and at
    // every redirect while using the channel transport (VPN egress + SSRF guard).
    await assertSafeMediaUrl(url);
    const response = await fetchImpl(url, { validateRedirects: true });
    if (!response.ok) {
      throw new Error(`Failed to fetch video: ${response.statusText}`);
    }
    const arrayBuffer = await response.arrayBuffer();
    const video = Buffer.from(arrayBuffer);
    const size = video.length;
    return { video, size };
  }

  const video = await downloadVideo(videoPath);

  const uploadUrl = new URL(
    'https://video.bsky.app/xrpc/app.bsky.video.uploadVideo'
  );
  uploadUrl.searchParams.append('did', agent.session!.did);
  uploadUrl.searchParams.append(
    'name',
    stripUrlQuery(videoPath).split('/').pop()!
  );

  const uploadResponse = await fetchImpl(uploadUrl.toString(), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${serviceAuth.token}`,
      'Content-Type': 'video/mp4',
      'Content-Length': video.size.toString(),
    },
    body: video.video,
    // The video is downloaded first and then uploaded in one request, so a
    // large video over a slow link can exceed the default 30 s budget. Give
    // this single request the same 5 min ceiling `safeFetch` allows.
    timeoutMs: 300_000,
  });

  const jobStatus = (await uploadResponse.json()) as AppBskyVideoDefs.JobStatus;
  // The video service answers rejections with HTTP 200 and an error payload
  // (empty jobId) — e.g. invalid_audience, unconfirmed_email. Surface the
  // real reason instead of a misleading downstream "missing jobId".
  if (!uploadResponse.ok || !jobStatus.jobId) {
    throw new Error(
      `Bluesky video upload rejected: ${JSON.stringify(jobStatus).slice(0, 300)}`
    );
  }
  let blob: BlobRef | undefined = jobStatus.blob;
  const videoAgent = new AtpAgent({
    service: 'https://video.bsky.app',
    fetch: fetchImpl,
  });

  // Bluesky video blob processing can hang; cap both attempts and wall-clock
  // time so a stuck job fails terminally instead of polling forever.
  const maxAttempts = 20; // 20 × 30s = 10 minutes
  const deadline = Date.now() + 10 * 60 * 1000;
  let attempts = 0;

  while (!blob) {
    if (attempts >= maxAttempts || Date.now() > deadline) {
      throw new BadBody(
        'bluesky',
        JSON.stringify({}),
        {} as any,
        'Could not upload video, blob processing timed out'
      );
    }

    const { data: status } = await videoAgent.app.bsky.video.getJobStatus({
      jobId: jobStatus.jobId,
    });
    attempts++;

    if (status.jobStatus.blob) {
      blob = status.jobStatus.blob;
    }

    if (status.jobStatus.state === 'JOB_STATE_FAILED') {
      throw new BadBody(
        'bluesky',
        JSON.stringify({}),
        {} as any,
        'Could not upload video, job failed'
      );
    }

    await timer(30000);
  }

  return {
    $type: 'app.bsky.embed.video',
    video: blob,
  } satisfies AppBskyEmbedVideo.Main;
}

@Rules(
  'Bluesky can have maximum 1 video or 4 pictures in one post, it can also be without attachments'
)
export class BlueskyProvider extends SocialAbstract implements SocialProvider {
  private readonly logger = new Logger(BlueskyProvider.name);
  override maxConcurrentJob = 2; // Bluesky has moderate rate limits
  identifier = 'bluesky';
  name = 'Bluesky';
  dto = BlueskyDto;
  private readonly agentFetch: typeof globalThis.fetch = (input, init) =>
    this.fetch(
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
      init,
      this.identifier
    );
  toolTip = "We don’t currently support two-factor authentication. If it’s enabled on Bluesky, you’ll need to disable it."
  isBetweenSteps = false;

  // Direct-credential channel: no developer app, no callback — the account
  // handle + app password are collected by the composer connect flow
  // (customFields below), so the config form shows setup guidance only.
  override setupDescriptor: ChannelSetupDescriptor = {
    authType: 'direct',
    credentialFields: [],
    portalUrl: 'https://bsky.app/settings/app-passwords',
    portalLabel: 'Bluesky Settings',
    setupSteps: [
      'Open Bluesky and go to Settings → Privacy & Security → App passwords.',
      "Select 'Add App Password', give it a name (e.g. Postmill), and copy the generated app password.",
      "Back here, open 'Create new' → 'New Channel' and pick Bluesky.",
      "Enter your Bluesky handle (e.g. you.bsky.social) as the Identifier and the app password as the Password, then click Connect.",
    ],
  };
  scopes = ['write:statuses', 'profile', 'write:media'];
  editor = 'normal' as const;
  maxLength() {
    return 300;
  }

  override async checkValidity(
    posts: Array<ValidityMedia[]>
  ): Promise<string | true> {
    if (
      posts?.some(
        (p) =>
          p?.some((a) => hasExtension(a?.path, 'mp4')) &&
          (p?.length ?? 0) > 1
      )
    ) {
      return 'You can only upload one video per post.';
    }

    if (posts?.some((p) => (p?.length ?? 0) > 4)) {
      return 'There can be maximum 4 pictures in a post.';
    }
    return true;
  }

  async customFields() {
    return [
      {
        key: 'service',
        label: 'Service',
        defaultValue: 'https://bsky.social',
        validation: `/^(https?:\\/\\/)?((([a-zA-Z0-9\\-_]+\\.)+[a-zA-Z]{2,63})|(([0-9]{1,3}\\.){3}[0-9]{1,3}))(:[0-9]{1,5})?(\\/[^\\s]*)?$/`,
        type: 'text' as const,
      },
      {
        key: 'identifier',
        label: 'Identifier',
        validation: `/^.+$/`,
        type: 'text' as const,
      },
      {
        key: 'password',
        label: 'Password',
        validation: `/^.{3,}$/`,
        type: 'password' as const,
      },
    ];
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

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    let body: { service: string; identifier: string; password: string };
    try {
      body = validateBlueskyCallback(JSON.parse(Buffer.from(params.code, 'base64').toString()));
    } catch (err) {
      this.logger.warn('Bluesky callback validation failed');
      return 'Invalid credentials';
    }

    try {
      const agent = new BskyAgent({
        service: body.service,
        fetch: this.agentFetch,
      });

      const {
        data: { accessJwt, refreshJwt, handle, did },
      } = await agent.login({
        identifier: body.identifier,
        password: body.password,
      });

      const profile = await agent.getProfile({
        actor: did,
      });

      return {
        refreshToken: refreshJwt,
        expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
        accessToken: accessJwt,
        id: did,
        name: profile.data.displayName || '',
        picture: profile?.data?.avatar || '',
        username: profile.data.handle || '',
      };
    } catch (e) {
      this.logger.warn('Bluesky authentication failed');
      return 'Invalid credentials';
    }
  }

  private async getAgent(
    integration: Integration,
    options?: { ambiguousLoginMessage?: string }
  ) {
    // Empty customInstanceDetails means the channel was never properly
    // connected (e.g. demo-fixture rows) — fail with a definite pre-dispatch
    // provider error instead of the misleading fixedDecryption
    // "not v2:-encrypted" throw or an unclassified raw Error.
    if (!integration.customInstanceDetails) {
      throw new BadBody(
        this.identifier,
        '{}',
        '{}',
        'Bluesky channel has no stored credentials — reconnect the channel',
        400
      );
    }

    let body: { service: string; identifier: string; password: string };
    try {
      const parsed = JSON.parse(
        AuthService.fixedDecryption(integration.customInstanceDetails)
      );
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        typeof parsed.service !== 'string' ||
        !parsed.service.trim() ||
        typeof parsed.identifier !== 'string' ||
        !parsed.identifier.trim() ||
        typeof parsed.password !== 'string' ||
        !parsed.password.trim()
      ) {
        throw new Error('Invalid stored credentials');
      }
      body = parsed;
    } catch {
      throw new BadBody(
        this.identifier,
        '{}',
        '{}',
        'Bluesky channel credentials could not be read — reconnect the channel',
        400
      );
    }

    let agent: BskyAgent;
    try {
      agent = new BskyAgent({
        service: body.service,
        fetch: this.agentFetch,
      });
    } catch {
      throw new BadBody(
        this.identifier,
        '{}',
        '{}',
        'Bluesky channel credentials could not be read — reconnect the channel',
        400
      );
    }

    try {
      await agent.login({
        identifier: body.identifier,
        password: body.password,
      });
    } catch (err) {
      // Login is an ordinary XRPC call through the channel transport: a 429
      // stays retriable, a 401 asks for reconnect, other 4xx are definite
      // rejections, and 5xx/lost responses are ambiguous. Do not turn a
      // transient failure into RefreshTokenError (which would disconnect a
      // live channel).
      const ambiguousMessage =
        options?.ambiguousLoginMessage ??
        'Bluesky did not confirm whether the request succeeded. Check the channel before trying again.';
      throw this.mapReplyError(err, ambiguousMessage, 'login');
    }

    return agent;
  }

  private async uploadMediaForPost(
    agent: BskyAgent,
    post: PostDetails
  ): Promise<{ embed: any; images: any[] }> {
    // Separate images and videos
    const imageMedia =
      post.media?.filter((p) => !hasExtension(p.path, 'mp4')) || [];
    const videoMedia =
      post.media?.filter((p) => hasExtension(p.path, 'mp4')) || [];

    // Upload images
    const images = await Promise.all(
      imageMedia.map(async (p) => {
        const { buffer, width, height } = await reduceImageBySize(
          p.path,
          this.agentFetch
        );
        return {
          width,
          height,
          buffer: await agent.uploadBlob(new Blob([buffer])),
        };
      })
    );

    // Upload videos (only one video per post is supported by Bluesky)
    let videoEmbed: AppBskyEmbedVideo.Main | null = null;
    if (videoMedia.length > 0) {
      videoEmbed = await uploadVideo(
        agent,
        videoMedia[0].path,
        this.agentFetch
      );
    }

    // Determine embed based on media types
    let embed: any = {};
    if (videoEmbed) {
      embed = videoEmbed;
    } else if (images.length > 0) {
      embed = {
        $type: 'app.bsky.embed.images',
        images: images.map((p, index) => ({
          alt: imageMedia?.[index]?.alt || '',
          image: p.buffer.data.blob,
          aspectRatio: {
            width: p.width,
            height: p.height,
          },
        })),
      };
    }

    return { embed, images };
  }

  async deletePost(
    _id: string,
    _accessToken: string,
    postDetails: DeletePostDetails,
    integration: Integration
  ) {
    const agent = await this.getAgent(integration);
    return runSocialDelete(() => agent.deletePost(postDetails.releaseId));
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const agent = await this.getAgent(integration);
    const [firstPost] = postDetails;

    const { embed } = await this.uploadMediaForPost(agent, firstPost);

    const rt = new RichText({
      text: firstPost.message,
    });

    await rt.detectFacets(agent);

    // @ts-ignore
    const { cid, uri, commit } = await agent.post({
      text: rt.text,
      facets: rt.facets,
      createdAt: new Date().toISOString(),
      ...(Object.keys(embed).length > 0 ? { embed } : {}),
    });

    return [
      {
        id: firstPost.id,
        postId: uri,
        status: 'completed',
        releaseURL: `https://bsky.app/profile/${id}/post/${uri.split('/').pop()}`,
      },
    ];
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const agent = await this.getAgent(integration);
    const [commentPost] = postDetails;

    const { embed } = await this.uploadMediaForPost(agent, commentPost);

    const rt = new RichText({
      text: commentPost.message,
    });

    await rt.detectFacets(agent);

    // Get the parent post info to get its CID
    const parentUri = lastCommentId || postId;

    // Fetch the parent post to get its CID
    const parentThread = await agent.getPostThread({
      uri: parentUri,
      depth: 0,
    });

    // @ts-ignore
    const parentCid = parentThread.data.thread.post?.cid;
    // @ts-ignore
    const rootUri = parentThread.data.thread.post?.record?.reply?.root?.uri || postId;
    // @ts-ignore
    const rootCid = parentThread.data.thread.post?.record?.reply?.root?.cid || parentCid;

    // @ts-ignore
    const { cid, uri, commit } = await agent.post({
      text: rt.text,
      facets: rt.facets,
      createdAt: new Date().toISOString(),
      ...(Object.keys(embed).length > 0 ? { embed } : {}),
      reply: {
        root: {
          uri: rootUri,
          cid: rootCid,
        },
        parent: {
          uri: parentUri,
          cid: parentCid,
        },
      },
    });

    return [
      {
        id: commentPost.id,
        postId: uri,
        status: 'completed',
        releaseURL: `https://bsky.app/profile/${id}/post/${uri.split('/').pop()}`,
      },
    ];
  }

  override get commentsCapabilities() {
    return { read: true, reply: true, like: true };
  }

  // Append any link targets carried in Bluesky rich-text facets that aren't
  // already visible in the text, so URLs aren't lost to truncated display text.
  private blueskyContentWithLinks(record: any): string {
    const text: string = record?.text || '';
    const facets: any[] = record?.facets || [];
    const links: string[] = [];

    for (const facet of facets) {
      for (const feature of facet?.features || []) {
        const uri = feature?.uri;
        if (
          uri &&
          feature?.$type?.includes('link') &&
          !text.includes(uri) &&
          !links.includes(uri)
        ) {
          links.push(uri);
        }
      }
    }

    return links.length ? `${text}\n${links.join('\n')}`.trim() : text;
  }

  // Bluesky returns the thread as a tree (each reply may carry its own
  // `replies`). Flatten it so nested replies aren't dropped. `getPostThread`
  // depth is the only truncation mechanism, so callers request the API maximum
  // and we walk every level the response contains.
  private flattenBlueskyReplies(
    replies: any[],
    rootPostId: string,
    out: SocialCommentDTO[] = [],
    ownDid?: string
  ): SocialCommentDTO[] {
    for (const r of replies || []) {
      const post = r?.post;
      if (!post) continue;

      const parentUri = post.record?.reply?.parent?.uri;
      out.push({
        platformCommentId: post.uri,
        // A reply straight to the synced post references the post as its
        // parent; only replies to another reply are nested.
        parentPlatformCommentId:
          parentUri && parentUri !== rootPostId ? parentUri : undefined,
        author: {
          id: post.author?.did || '',
          name: post.author?.displayName || post.author?.handle || '',
          username: post.author?.handle,
          picture: post.author?.avatar,
          profileUrl: `https://bsky.app/profile/${post.author?.did}`,
        },
        content: this.blueskyContentWithLinks(post.record),
        createdAt: post.record?.createdAt || post.indexedAt,
        likeCount: post.likeCount,
        replyCount: post.replyCount,
        likedByMe: !!post.viewer?.like,
        // A thread follow-up published by Postmill is not incoming customer
        // work. The DID is the stable author identity; `internalId` also holds
        // it, but the agent session is the authoritative connected account.
        ...(ownDid && post.author?.did === ownDid ? { isOwn: true } : {}),
        raw: r,
      });

      if (Array.isArray(r.replies) && r.replies.length) {
        this.flattenBlueskyReplies(r.replies, rootPostId, out, ownDid);
      }
    }

    return out;
  }

  async fetchComments(
    id: string,
    accessToken: string,
    postId: string,
    cursor: string | undefined,
    integration: Integration
  ) {
    try {
      const agent = await this.getAgent(integration);

      // app.bsky.feed.getPostThread accepts depth up to 1000. Requesting the
      // maximum (instead of the old hard-coded 6) keeps every supported reply
      // level in the authoritative set so reconciliation cannot delete it.
      const thread = await agent.getPostThread({
        uri: postId,
        depth: 1000,
      });

      // @ts-ignore
      const replies = thread.data.thread?.replies || [];

      const ownDid = agent.session?.did || integration.internalId;
      const comments = this.flattenBlueskyReplies(replies, postId, [], ownDid);

      return { comments, complete: true };
    } catch (err) {
      throw err;
    }
  }

  private findTypedSocialError(err: unknown): Error | undefined {
    let current: unknown = err;
    const seen = new Set<unknown>();
    while (current && typeof current === 'object' && !seen.has(current)) {
      seen.add(current);
      if (
        isRefreshTokenError(current) ||
        current instanceof SocialRateLimitError ||
        current instanceof SocialCommentAmbiguousError ||
        (current instanceof Error && current.name === 'BadBodyError')
      ) {
        return current as Error;
      }
      current = (current as { cause?: unknown }).cause;
    }
    return undefined;
  }

  private replyErrorStatus(err: unknown): number | undefined {
    let current: unknown = err;
    const seen = new Set<unknown>();
    while (current && typeof current === 'object' && !seen.has(current)) {
      seen.add(current);
      const candidate = current as {
        status?: unknown;
        statusCode?: unknown;
        response?: { status?: unknown; statusCode?: unknown };
      };
      for (const value of [
        candidate.status,
        candidate.statusCode,
        candidate.response?.status,
        candidate.response?.statusCode,
      ]) {
        if (
          typeof value === 'number' &&
          Number.isFinite(value) &&
          value >= 400 &&
          value <= 599
        ) {
          return value;
        }
      }
      current = (current as { cause?: unknown }).cause;
    }
    return undefined;
  }

  private mapReplyError(
    err: unknown,
    ambiguousMessage: string,
    subject = 'reply'
  ): Error {
    const typed = this.findTypedSocialError(err);
    if (typed) {
      if (
        isRefreshTokenError(typed) ||
        typed instanceof SocialRateLimitError ||
        typed instanceof SocialCommentAmbiguousError
      ) {
        return typed;
      }
      if (typed instanceof Error && typed.name === 'BadBodyError') {
        const status = (typed as { status?: unknown }).status;
        if (typeof status === 'number' && status >= 500) {
          // A 5xx can arrive after Bluesky accepted the write.
          return new SocialCommentAmbiguousError(
            this.identifier,
            ambiguousMessage,
            status
          );
        }
        // A definite 4xx rejection or a pre-dispatch failure did not create
        // the reply, so keep the provider's own failure intact.
        return typed;
      }
    }

    const status = this.replyErrorStatus(err);
    const detail =
      err instanceof Error && err.message ? err.message : 'Unknown Error';
    if (status === 429) {
      return new SocialRateLimitError(
        this.identifier,
        429,
        `Bluesky is rate-limiting requests: ${detail}`
      );
    }
    if (status === 401) {
      return new RefreshToken(
        this.identifier,
        '{}',
        '{}' as BodyInit,
        `Bluesky authentication expired: ${detail}`
      );
    }
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return new BadBody(
        this.identifier,
        JSON.stringify({ error: detail }),
        {} as BodyInit,
        `Bluesky rejected the ${subject}: ${detail}`,
        status
      );
    }
    if (typeof status === 'number' && status >= 500) {
      return new SocialCommentAmbiguousError(
        this.identifier,
        ambiguousMessage,
        status
      );
    }
    return new SocialCommentAmbiguousError(this.identifier, ambiguousMessage);
  }

  async replyToComment(
    id: string,
    accessToken: string,
    postId: string,
    parentCommentId: string,
    message: string,
    integration: Integration
  ) {
    const ambiguousMessage =
      'Bluesky did not confirm whether the reply was posted. Check the comment on Bluesky before trying again.';

    let agent: BskyAgent;
    let uri: string | undefined;
    try {
      agent = await this.getAgent(integration, {
        ambiguousLoginMessage: ambiguousMessage,
      });
      const rt = new RichText({ text: message });
      await rt.detectFacets(agent);

      const parentThread = await agent.getPostThread({
        uri: parentCommentId,
        depth: 0,
      });

      // @ts-ignore
      const parentCid = parentThread.data.thread.post?.cid;
      // @ts-ignore
      const rootUri = parentThread.data.thread.post?.record?.reply?.root?.uri || postId;
      // @ts-ignore
      const rootCid = parentThread.data.thread.post?.record?.reply?.root?.cid || parentCid;

      // @ts-ignore
      const result = await agent.post({
        text: rt.text,
        facets: rt.facets,
        createdAt: new Date().toISOString(),
        reply: {
          root: { uri: rootUri, cid: rootCid },
          parent: { uri: parentCommentId, cid: parentCid },
        },
      });
      uri = result?.uri;
    } catch (err) {
      this.logger.error(
        `Bluesky replyToComment error: ${(err as Error)?.message || 'unknown'}`
      );
      throw this.mapReplyError(err, ambiguousMessage);
    }

    if (typeof uri !== 'string' || !uri.trim()) {
      // The POST may have created the reply but did not return its uri.
      throw new SocialCommentAmbiguousError(this.identifier, ambiguousMessage);
    }

    const handle = agent.session?.handle || '';
    let profile: { data?: { displayName?: string; avatar?: string } } | undefined;
    try {
      profile = await agent.getProfile({ actor: agent.session?.did || '' });
    } catch (err) {
      this.logger.warn(
        `Bluesky getProfile after reply failed: ${(err as Error)?.message || 'unknown'}`
      );
    }
    const displayName = profile?.data?.displayName || handle;

    return {
      platformCommentId: uri,
      parentPlatformCommentId: parentCommentId,
      author: {
        id: agent.session?.did || '',
        name: displayName,
        username: handle,
        picture: profile?.data?.avatar,
        profileUrl: `https://bsky.app/profile/${handle}`,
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
    integration: Integration
  ) {
    try {
      const agent = await this.getAgent(integration);

      if (like) {
        const thread = await agent.getPostThread({
          uri: commentId,
          depth: 0,
        });

        // @ts-ignore
        const commentCid = thread.data.thread.post?.cid;
        if (!commentCid) {
          return { liked: false };
        }

        await agent.like(commentId, commentCid);
        return { liked: true };
      } else {
        // The authenticated thread view already carries this account's like
        // record, so resolve it directly instead of paging a like listing that
        // can be arbitrarily long (KAN-1226). Report the unlike only after
        // deleteLike resolves, or when Bluesky reports the account has no like.
        const thread = await agent.getPostThread({
          uri: commentId,
          depth: 0,
          parentHeight: 0,
        });

        // @ts-ignore
        const myLike: string | undefined = thread.data.thread.post?.viewer?.like;
        if (myLike) {
          await agent.deleteLike(myLike);
        }

        return { liked: false };
      }
    } catch (err) {
      this.logger.error(
        `Bluesky likeComment error: ${(err as Error)?.message || 'unknown'}`
      );
      throw err;
    }
  }

  @Plug({
    identifier: 'bluesky-autoRepostPost',
    title: 'Auto Repost Posts',
    description:
      'When a post reaches a certain number of likes, repost it to increase engagement (1 week old posts)',
    runEveryMilliseconds: 21600000,
    totalRuns: 3,
    fields: [
      {
        name: 'likesAmount',
        type: 'number',
        placeholder: 'Amount of likes',
        description: 'The amount of likes to trigger the repost',
        validation: /^\d+$/,
      },
    ],
  })
  async autoRepostPost(
    integration: Integration,
    id: string,
    fields: { likesAmount: string }
  ) {
    const body = JSON.parse(
      AuthService.fixedDecryption(integration.customInstanceDetails!)
    );
    const agent = new BskyAgent({
      service: body.service,
      fetch: this.agentFetch,
    });

    await agent.login({
      identifier: body.identifier,
      password: body.password,
    });

    const getThread = await agent.getPostThread({
      uri: id,
      depth: 0,
    });

    // @ts-ignore
    if (getThread.data.thread.post?.likeCount >= +fields.likesAmount) {
      await timer(2000);
      await agent.repost(
        // @ts-ignore
        getThread.data.thread.post?.uri,
        // @ts-ignore
        getThread.data.thread.post?.cid
      );
      return true;
    }

    return false;
  }

  @Plug({
    identifier: 'bluesky-autoPlugPost',
    title: 'Auto plug post',
    description:
      'When a post reaches a certain number of likes, add another post to it so your followers get a notification about your promotion',
    runEveryMilliseconds: 21600000,
    totalRuns: 3,
    fields: [
      {
        name: 'likesAmount',
        type: 'number',
        placeholder: 'Amount of likes',
        description: 'The amount of likes to trigger the plug',
        validation: /^\d+$/,
      },
      {
        name: 'post',
        type: 'richtext',
        placeholder: 'Post to plug',
        description: 'Message content to plug',
        validation: /^[\s\S]{3,}$/g,
      },
    ],
  })
  async autoPlugPost(
    integration: Integration,
    id: string,
    fields: { likesAmount: string; post: string }
  ) {
    const body = JSON.parse(
      AuthService.fixedDecryption(integration.customInstanceDetails!)
    );
    const agent = new BskyAgent({
      service: body.service,
      fetch: this.agentFetch,
    });

    await agent.login({
      identifier: body.identifier,
      password: body.password,
    });

    const getThread = await agent.getPostThread({
      uri: id,
      depth: 0,
    });

    // @ts-ignore
    if (getThread.data.thread.post?.likeCount >= +fields.likesAmount) {
      await timer(2000);
      const rt = new RichText({
        text: stripHtmlValidation('normal', fields.post, true),
      });

      await agent.post({
        text: rt.text,
        facets: rt.facets,
        createdAt: new Date().toISOString(),
        reply: {
          root: {
            // @ts-ignore
            uri: getThread.data.thread.post?.uri,
            // @ts-ignore
            cid: getThread.data.thread.post?.cid,
          },
          parent: {
            // @ts-ignore
            uri: getThread.data.thread.post?.uri,
            // @ts-ignore
            cid: getThread.data.thread.post?.cid,
          },
        },
      });
      return true;
    }

    return false;
  }

  override async mention(
    token: string,
    d: { query: string },
    id: string,
    integration: Integration
  ) {
    const body = JSON.parse(
      AuthService.fixedDecryption(integration.customInstanceDetails!)
    );

    const agent = new BskyAgent({
      service: body.service,
      fetch: this.agentFetch,
    });

    await agent.login({
      identifier: body.identifier,
      password: body.password,
    });

    const list = await agent.searchActors({
      q: d.query,
    });

    return list.data.actors.map((p) => ({
      label: p.displayName,
      id: p.handle,
      image: p.avatar,
    }));
  }

  mentionFormat(idOrHandle: string, name: string) {
    return `@${idOrHandle}`;
  }

  private getPublicAgent(): AtpAgent {
    return new AtpAgent({
      service: 'https://public.api.bsky.app',
      fetch: this.agentFetch,
    });
  }

  async listPublishedPosts(
    id: string,
    accessToken: string,
    since: Date,
    limit: number,
    integration: Integration
  ): Promise<SocialPublishedPost[]> {
    const agent = await this.getAgent(integration);
    const posts: any[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let reachedDateBoundary = false;

    while (posts.length < limit && !reachedDateBoundary) {
      const response = await agent.app.bsky.feed.getAuthorFeed({
        actor: id,
        limit: Math.min(limit, 100),
        filter: 'posts_no_replies',
        ...(cursor ? { cursor } : {}),
      });

      for (const item of response.data.feed || []) {
        const post = item.post;
        const publishedAt = dayjs(post?.record?.createdAt as string | undefined);
        const repostIndexedAt = item.reason && 'indexedAt' in item.reason
          ? item.reason.indexedAt
          : undefined;
        const repostedAt = typeof repostIndexedAt === 'string'
          ? dayjs(repostIndexedAt)
          : undefined;
        if (repostedAt?.isValid() && repostedAt.isBefore(dayjs(since))) {
          reachedDateBoundary = true;
          break;
        }
        if (!post?.uri || item.reason || post.record?.reply || !publishedAt.isValid()) {
          continue;
        }
        if (publishedAt.isBefore(dayjs(since))) {
          reachedDateBoundary = true;
          break;
        }
        posts.push(item);
        if (posts.length === limit) break;
      }

      const nextCursor = response.data.cursor;
      if (!nextCursor || seenCursors.has(nextCursor)) break;
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return posts
      .slice(0, limit)
      .map((item: any) => {
        const post = item.post;
        const recordEmbed = post.embed?.media ? post.embed.media : post.embed;
        const images = (recordEmbed?.images || [])
          .map((image: any) => ({
            type: 'image' as const,
            path: image.fullsize || image.thumb,
            alt: image.alt || undefined,
          }))
          .filter((image: any) => image.path);
        const isVideo = recordEmbed?.$type === 'app.bsky.embed.video#view';
        const videoPath = recordEmbed?.playlist || recordEmbed?.thumbnail;
        const videos = isVideo && videoPath
          ? [{
              type: 'video' as const,
              path: videoPath,
              thumbnail: recordEmbed.thumbnail || undefined,
            }]
          : [];

        return {
          id: post.uri,
          url: `https://bsky.app/profile/${post.author?.did || id}/post/${post.uri.split('/').pop()}`,
          text: this.blueskyContentWithLinks(post.record),
          publishedAt: dayjs(post.record.createdAt).toISOString(),
          media: [...images, ...videos],
        };
      });
  }

  async analytics(
    id: string,
    accessToken: string,
    date: number
  ): Promise<AnalyticsData[]> {
    try {
      const agent = this.getPublicAgent();
      const profile = await agent.app.bsky.actor.getProfile({ actor: id });
      const followers = profile?.data?.followersCount;
      if (followers === undefined || followers === null) {
        return [];
      }
      return [
        {
          label: 'Followers',
          data: [
            { total: String(followers), date: dayjs().format('YYYY-MM-DD') },
          ],
        },
      ];
    } catch (err) {
      this.logger.warn('Bluesky analytics failed');
      return [];
    }
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number
  ): Promise<AnalyticsData[]> {
    try {
      const agent = this.getPublicAgent();
      const res = await agent.app.bsky.feed.getPosts({ uris: [postId] });
      const post = res?.data?.posts?.[0] as any;
      if (!post) {
        return [];
      }

      const today = dayjs().format('YYYY-MM-DD');
      const result: AnalyticsData[] = [];
      const push = (label: string, value: unknown) => {
        if (value !== undefined && value !== null) {
          result.push({ label, data: [{ total: String(value), date: today }] });
        }
      };

      push('Likes', post.likeCount);
      push('Reposts', post.repostCount);
      push('Replies', post.replyCount);

      return result;
    } catch (err) {
      this.logger.warn('Bluesky postAnalytics failed');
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

const __adapter = new BlueskyProvider();

export const blueskySocialModule: __ProviderModule<any, any> = {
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
