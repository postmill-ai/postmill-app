import { Injectable, Logger } from '@nestjs/common';
import { Request, Response } from 'express';
import { Readable, pipeline } from 'stream';
import { promisify } from 'util';
import { outboundTimeoutMs, safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';

const pump = promisify(pipeline);

/**
 * Proxies an external media URL through to the HTTP response.
 *
 * Used by the public `/stream` endpoint so clients can request video assets
 * without exposing their origin credentials. The URL is fetched through
 * `safeFetch` (SSRF-guarded) and streamed back with the upstream headers
 * preserved, including range-request (206) support.
 */
@Injectable()
export class MediaStreamService {
  private readonly _logger = new Logger(MediaStreamService.name);

  async streamExternalUrl(
    url: string,
    req: Request,
    res: Response
  ): Promise<Response | void> {
    const ac = new AbortController();
    const onClose = () => ac.abort();
    const clientClosed = () => req.aborted || res.destroyed || res.writableEnded;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const resetStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => ac.abort(), outboundTimeoutMs());
    };
    req.on('aborted', onClose);
    res.on('close', onClose);

    try {
      resetStallTimer();
      let r: globalThis.Response;
      try {
        r = await safeFetch(url, { signal: ac.signal, timeoutMs: 0 });
      } catch (err: any) {
        if (clientClosed()) return;
        if (err?.message === 'Blocked URL') {
          return res.status(400).type('text/plain').send('Blocked URL');
        }
        if (err?.message === 'Too many redirects') {
          return res.status(508).type('text/plain').send('Too many redirects');
        }
        this._logger.warn(
          `Public stream upstream error: ${err?.message || 'unknown'}`
        );
        return res.status(502).type('text/plain').send('Upstream error');
      }

      if (clientClosed()) return;

      if (!r.ok && r.status !== 206) {
        this._logger.warn(
          `Public stream upstream status ${r.status}: ${r.statusText}`
        );
        return res.status(r.status).type('text/plain').send('Upstream error');
      }

      const type = r.headers.get('content-type') ?? 'application/octet-stream';
      res.setHeader('Content-Type', type);

      const contentRange = r.headers.get('content-range');
      if (contentRange) res.setHeader('Content-Range', contentRange);

      const len = r.headers.get('content-length');
      if (len) res.setHeader('Content-Length', len);

      const acceptRanges = r.headers.get('accept-ranges') ?? 'bytes';
      res.setHeader('Accept-Ranges', acceptRanges);

      if (r.status === 206) res.status(206); // Partial Content for range responses

      try {
        const source = Readable.fromWeb(r.body as any);
        source.on('data', resetStallTimer);
        await pump(source, res);
      } catch {
        // Response already closed or client disconnected; nothing to do.
      }
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
      req.off('aborted', onClose);
      res.off('close', onClose);
      ac.abort();
    }
  }
}
