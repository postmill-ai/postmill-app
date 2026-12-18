'use client';

import { ReactNode } from 'react';
import { decodeEntities } from '@postmill-ai/frontend/components/shared/decode-entities';

const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/gi;
// Skip literal markup-like spans so URLs inside injected tags/attributes (for
// example `<a href="https://evil.example">`) are never turned into anchors.
// Only actual tag syntax (name followed by whitespace, `/` or `>`) counts so a
// plain `<https://example.com>` still links the URL and keeps the brackets.
const MARKUP_SPAN_PATTERN =
  /<\/?[A-Za-z][A-Za-z0-9-]*(?=[\s/>])[^>]*(?:>|$)|<![^>]*(?:>|$)/g;

const trimUrl = (raw: string): string => {
  let url = raw.replace(/[.,;:!?]+$/, '');
  const pairs: Array<[string, string]> = [
    ['(', ')'],
    ['[', ']'],
    ['{', '}'],
  ];
  for (const [open, close] of pairs) {
    while (url.endsWith(close)) {
      const opens = url.split(open).length - 1;
      const closes = url.split(close).length - 1;
      if (closes <= opens) break;
      url = url.slice(0, -1);
    }
  }
  return url;
};

const isHttpUrl = (candidate: string): boolean => {
  if (!/^https?:\/\/[^\s/?#]+/i.test(candidate)) return false;
  try {
    const parsed = new URL(candidate);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      Boolean(parsed.hostname)
    );
  } catch {
    return false;
  }
};

const renderTextSegment = (
  text: string,
  keyState: { next: number },
  nodes: ReactNode[]
): void => {
  let last = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const raw = match[0];
    const start = match.index ?? 0;
    const url = trimUrl(raw);
    if (!isHttpUrl(url)) continue;

    if (start > last) nodes.push(text.slice(last, start));
    nodes.push(
      <a
        key={`notification-url-${keyState.next++}`}
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className="break-all underline"
      >
        {url}
      </a>
    );
    const trailing = raw.slice(url.length);
    if (trailing) nodes.push(trailing);
    last = start + raw.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
};

export function renderNotificationContent(content: string): ReactNode[] {
  const decoded = decodeEntities(content);
  const nodes: ReactNode[] = [];
  const keyState = { next: 0 };
  let last = 0;

  for (const match of decoded.matchAll(MARKUP_SPAN_PATTERN)) {
    const start = match.index ?? 0;
    if (start > last) {
      renderTextSegment(decoded.slice(last, start), keyState, nodes);
    }
    nodes.push(match[0]);
    last = start + match[0].length;
  }
  if (last < decoded.length) {
    renderTextSegment(decoded.slice(last), keyState, nodes);
  }

  return nodes;
}
