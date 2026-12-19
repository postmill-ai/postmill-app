import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { NodeHttpHandler } from '@smithy/node-http-handler';

const S3_HTTP_CONNECTION_TIMEOUT_MS = 10_000;
const S3_HTTP_REQUEST_TIMEOUT_MS = 30 * 60 * 1000;
const S3_HTTP_SOCKET_TIMEOUT_MS = 60 * 1000;

export interface BoundedS3RequestHandlerTimeouts {
  connectionTimeout?: number;
  requestTimeout?: number;
  socketTimeout?: number;
}

function s3TimeoutError(message: string): Error {
  return Object.assign(new Error(message), {
    name: 'TimeoutError',
    code: 'ETIMEDOUT',
  });
}

type S3HttpHandlerRequest = Parameters<NodeHttpHandler['handle']>[0];
type S3HttpHandlerOptions = Parameters<NodeHttpHandler['handle']>[1];
type S3HttpHandlerResult = Awaited<ReturnType<NodeHttpHandler['handle']>>;
type S3AbortSignal = {
  aborted?: boolean;
  addEventListener?: (
    type: 'abort',
    listener: () => void,
    options?: { once?: boolean },
  ) => void;
  removeEventListener?: (type: 'abort', listener: () => void) => void;
};

/**
 * NodeHttpHandler's built-in requestTimeout only logs unless
 * `throwOnRequestTimeout` is enabled, and it clears both the request and
 * deferred socket timers as soon as response headers arrive. Keep enforcing
 * the overall request deadline and socket inactivity cap after headers so a
 * stalled upload or response body cannot hang indefinitely.
 */
class BoundedS3NodeHttpHandler extends NodeHttpHandler {
  constructor(
    options: ConstructorParameters<typeof NodeHttpHandler>[0],
    private readonly timeouts: Required<BoundedS3RequestHandlerTimeouts>,
  ) {
    super(options);
  }

  override handle(
    request: S3HttpHandlerRequest,
    options?: S3HttpHandlerOptions,
  ): ReturnType<NodeHttpHandler['handle']> {
    const { requestTimeout, socketTimeout } = this.timeouts;
    return new Promise<S3HttpHandlerResult>((resolve, reject) => {
      let settled = false;
      let body: any;
      let socket: any;
      let requestTimer: ReturnType<typeof setTimeout> | undefined;
      let idleListener: (() => void) | undefined;

      const controller = new AbortController();
      const callerSignal = options?.abortSignal as S3AbortSignal | undefined;
      const onCallerAbort = () => controller.abort();
      if (callerSignal) {
        if (callerSignal.aborted) controller.abort();
        else callerSignal.addEventListener?.('abort', onCallerAbort, { once: true });
      }

      const detachCallerSignal = () => {
        callerSignal?.removeEventListener?.('abort', onCallerAbort);
      };

      const clearTimers = () => {
        if (requestTimer) {
          clearTimeout(requestTimer);
          requestTimer = undefined;
        }
        if (socket && idleListener) {
          socket.removeListener('timeout', idleListener);
          try {
            socket.setTimeout(0);
          } catch {
            // socket already closed
          }
          idleListener = undefined;
          socket = undefined;
        }
      };

      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimers();
        detachCallerSignal();
        reject(err);
      };

      const abortBody = (err: Error) => {
        try {
          body?.destroy?.(err);
        } finally {
          controller.abort();
        }
      };

      requestTimer = setTimeout(() => {
        const err = s3TimeoutError(
          `S3 request timed out after ${requestTimeout} ms`,
        );
        if (!settled) {
          controller.abort();
          finishReject(err);
        } else {
          abortBody(err);
          clearTimers();
          detachCallerSignal();
        }
      }, requestTimeout);
      requestTimer.unref?.();

      super.handle(request, { ...options, abortSignal: controller.signal }).then(
        (result) => {
          if (settled) {
            (result.response as any)?.body?.destroy?.();
            return;
          }
          body = (result.response as any).body;
          const done = () => {
            clearTimers();
            detachCallerSignal();
          };
          // An empty (204/HEAD) response can already be complete on arrival;
          // nothing more will emit end/close if the SDK does not read it.
          if (body?.complete && !body.readableLength) {
            done();
            settled = true;
            resolve(result);
            return;
          }
          socket = body?.socket;
          if (socket && typeof socket.setTimeout === 'function') {
            idleListener = () => {
              const err = s3TimeoutError(
                `S3 request socket timed out after ${socketTimeout} ms of inactivity`,
              );
              abortBody(err);
              done();
            };
            socket.setTimeout(socketTimeout);
            socket.on('timeout', idleListener);
          }
          body?.once?.('end', done);
          body?.once?.('close', done);
          body?.once?.('error', done);
          settled = true;
          resolve(result);
        },
        (err) => finishReject(err),
      );
    });
  }
}

/**
 * Bounded Node HTTP transport for the storage migration CLI's S3 client.
 * Leaves connection, overall request, and socket-inactivity timeouts finite so
 * an accepted-but-stalled S3-compatible endpoint cannot hang the migration.
 */
export function createBoundedS3RequestHandler(
  timeouts: BoundedS3RequestHandlerTimeouts = {},
): NodeHttpHandler {
  const resolved = {
    connectionTimeout:
      timeouts.connectionTimeout ?? S3_HTTP_CONNECTION_TIMEOUT_MS,
    requestTimeout: timeouts.requestTimeout ?? S3_HTTP_REQUEST_TIMEOUT_MS,
    socketTimeout: timeouts.socketTimeout ?? S3_HTTP_SOCKET_TIMEOUT_MS,
  };
  const agentOptions = {
    keepAlive: true,
    maxSockets: 50,
  };
  return new BoundedS3NodeHttpHandler(
    {
      httpAgent: new HttpAgent(agentOptions),
      httpsAgent: new HttpsAgent(agentOptions),
      connectionTimeout: resolved.connectionTimeout,
      requestTimeout: resolved.requestTimeout,
      socketTimeout: resolved.socketTimeout,
      throwOnRequestTimeout: true,
    },
    resolved,
  );
}
