import { Logger } from '@nestjs/common';
import {
  AuthTokenDetails,
  ChannelSetupDescriptor,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@postmill-ai/provider-kernel';
import { makeId, makeOauthState } from '@postmill-ai/provider-kernel';
import dayjs from 'dayjs';
import { SocialAbstract } from '@postmill-ai/provider-kernel';
import { getPublicKey, Relay, finalizeEvent, SimplePool } from 'nostr-tools';

import WebSocket from 'ws';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { Integration } from '@prisma/client';

import { metadata as providerMetadata } from './metadata';
// @ts-ignore
if (!global.WebSocket) global.WebSocket = WebSocket;

const list = [
  'wss://nos.lol',
  'wss://relay.damus.io',
  'wss://relay.snort.social',
  'wss://temp.iris.to',
  'wss://vault.iris.to',
];

// Matches the per-relay publish acknowledgement window in nostr-tools
// (publishTimeout = 4400ms) so a stalled handshake can never outlive a publish.
const CONNECT_TIMEOUT_MS = 4000;

export class NostrProvider extends SocialAbstract implements SocialProvider {
  private _pool: SimplePool | undefined;
  private get pool(): SimplePool {
    if (!this._pool) {
      this._pool = new SimplePool();
    }
    return this._pool;
  }
  override maxConcurrentJob = 5;
  identifier = 'nostr';
  name = 'Nostr';
  isBetweenSteps = false;
  scopes = [] as string[];
  editor = 'normal' as const;
  toolTip = 'Make sure you private a HEX key of your Nostr private key, you can get it from websites like iris.to'

  // Key-based channel: no developer app, no callback — the channel connects
  // with the account's private key (hex) in the composer connect flow
  // (customFields); the config form shows guidance only.
  override setupDescriptor: ChannelSetupDescriptor = {
    authType: 'direct',
    credentialFields: [],
    setupSteps: [
      'Get your Nostr private key in HEX format (your Nostr client’s settings usually expose it; tools like iris.to can convert an nsec key).',
      'Keep the key safe — it controls your Nostr identity.',
      'Back here, open Create new → New Channel → Nostr and paste the HEX private key, then click Connect.',
    ],
  };

  maxLength() {
    return 100000;
  }

  async customFields() {
    return [
      {
        key: 'password',
        label: 'Nostr private key',
        validation: `/^.{3,}$/`,
        type: 'password' as const,
      },
    ];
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

  async generateAuthUrl() {
    const state = makeOauthState();
    return {
      url: state,
      codeVerifier: makeId(10),
      state,
    };
  }

  private async findRelayInformation(pubkey: string) {
    // This queries ALL relays in parallel and resolves with
    // the first matching event from ANY relay.
    const evt = await this.pool.get(list, {
      kinds: [0],
      authors: [pubkey],
      limit: 1,
    });

    if (!evt) return {};

    let content: any = {};
    try {
      content = JSON.parse(evt.content || '{}');
    } catch {
      return {};
    }

    if (content.name || content.displayName || content.display_name) {
      return content;
    }

    return {};
  }

  // nostr-tools rejects the connect promise when its timeout fires, but leaves
  // the underlying WebSocket in CONNECTING; Relay.close() only closes a socket
  // that is already OPEN. Close the pending handshake directly so a relay that
  // completes it just after we stopped waiting cannot leak a live connection.
  private closePendingSocket(relayInstance?: Relay) {
    const socket = (
      relayInstance as unknown as {
        ws?: { readyState: number; close: () => void };
      }
    )?.ws;
    if (socket?.readyState === WebSocket.CONNECTING) {
      socket.close();
    }
  }

  private async publish(event: any): Promise<string> {
    if (!event?.id) {
      throw new Error('Nostr publish failed: the signed event has no id');
    }

    let accepted = false;
    const failures: string[] = [];

    for (const relay of list) {
      let relayInstance: Relay | undefined;
      try {
        // nostr-tools' static Relay.connect() forwards options to the relay
        // constructor but not to .connect() (2.23.5), so the timeout must be
        // passed on the instance call. Without it a relay that accepts the
        // socket but never completes the WebSocket/TLS handshake hangs until
        // the OS socket timeout.
        relayInstance = new Relay(relay);
        await relayInstance.connect({ timeout: CONNECT_TIMEOUT_MS });
        // Relay.publish resolves only after the relay acknowledges the event
        // with an OK message (and rejects on rejection or timeout), so a
        // resolved publish is evidence that this relay accepted it.
        await relayInstance.publish(event);
        accepted = true;
      } catch (err) {
        failures.push(`${relay}: ${(err as Error)?.message || 'unknown error'}`);
      } finally {
        this.closePendingSocket(relayInstance);
        relayInstance?.close();
      }
    }

    if (!accepted) {
      // Never report a publication that no relay accepted — callers persist the
      // returned post id and notify the user, so an empty id would masquerade
      // as a successful publish with a broken release URL.
      throw new Error(
        `Nostr publish failed: no relay accepted the event (${failures.join('; ')})`
      );
    }

    return event.id;
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    try {
      const body = JSON.parse(Buffer.from(params.code, 'base64').toString());
      if (!body || typeof body !== 'object' || typeof body.password !== 'string' || !body.password.trim()) {
        throw new Error('Invalid callback');
      }

      const pubkey = getPublicKey(
        Uint8Array.from(
          body.password.match(/.{1,2}/g).map((byte: any) => parseInt(byte, 16))
        )
      );

      const user = await this.findRelayInformation(pubkey);

      return {
        id: pubkey,
        name: user.display_name || user.displayName || user.name || 'No Name',
        // Credentials are stored as a v2:-encrypted value (at-rest AES-GCM,
        // same path as every other provider) — not as a signed JWT.
        accessToken: AuthService.fixedEncryption(body.password),
        refreshToken: '',
        expiresIn: dayjs().add(200, 'year').unix() - dayjs().unix(),
        picture: user?.picture || '',
        username: user.name || 'nousername',
      };
    } catch (e) {
      Logger.warn(`Nostr auth error: ${(e as Error)?.message || e}`);
      return 'Invalid credentials';
    }
  }

  private buildContent(post: PostDetails): string {
    const mediaContent = post.media?.map((m) => m.path).join('\n\n') || '';
    return mediaContent
      ? `${post.message}\n\n${mediaContent}`
      : post.message;
  }

  // A Nostr event id is the hash of its content, tags, author, and created_at.
  // Using the post's stable intended publication time (rather than the current
  // clock) keeps that id identical when Inngest retries the publish step, so
  // relays that already accepted the first attempt dedupe the retry.
  private eventCreatedAt(post: PostDetails): number {
    const publishedAt = post.publishedAt
      ? Date.parse(post.publishedAt)
      : Number.NaN;
    return Number.isFinite(publishedAt)
      ? Math.floor(publishedAt / 1000)
      : Math.floor(Date.now() / 1000);
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[]
  ): Promise<PostResponse[]> {
    const password = AuthService.fixedDecryption(accessToken) as any;
    const [firstPost] = postDetails;

    const textEvent = finalizeEvent(
      {
        kind: 1, // Text note
        content: this.buildContent(firstPost),
        tags: [],
        created_at: this.eventCreatedAt(firstPost),
      },
      password
    );

    const eventId = await this.publish(textEvent);

    return [
      {
        id: firstPost.id,
        postId: eventId,
        releaseURL: `https://primal.net/e/${eventId}`,
        status: 'completed',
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
    const password = AuthService.fixedDecryption(accessToken) as any;
    const [commentPost] = postDetails;
    const replyToId = lastCommentId || postId;

    const textEvent = finalizeEvent(
      {
        kind: 1, // Text note
        content: this.buildContent(commentPost),
        tags: [
          ['e', replyToId, '', 'reply'],
          ['p', id],
        ],
        created_at: this.eventCreatedAt(commentPost),
      },
      password
    );

    const eventId = await this.publish(textEvent);

    return [
      {
        id: commentPost.id,
        postId: eventId,
        releaseURL: `https://primal.net/e/${eventId}`,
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

const __adapter = new NostrProvider();

export const nostrSocialModule: __ProviderModule<any, any> = {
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
