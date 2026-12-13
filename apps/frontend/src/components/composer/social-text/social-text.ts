import {
  hashtagsToText,
  isValidHashtag,
  MAX_HASHTAG_SETS_PER_BRAND,
  normalizeHashtags,
  parseHashtags,
} from '@postmill-ai/helpers/utils/hashtags';

export {
  hashtagsToText,
  isValidHashtag,
  MAX_HASHTAG_SETS_PER_BRAND,
  normalizeHashtags,
  parseHashtags,
};

export type SocialTextTokenKind = 'hashtag' | 'mention' | 'url';

export interface SocialTextToken {
  index: number;
  text: string;
  kind: SocialTextTokenKind;
}

const SOCIAL_TOKEN_PATTERN = /https?:\/\/[^\s<>"']+|(?<![\p{L}\p{N}_])#[\p{L}\p{N}_]+|(?<![\p{L}\p{N}_])@[\p{L}\p{N}_](?:[\p{L}\p{N}_.-]*[\p{L}\p{N}_])?/giu;
const HASHTAG_PATTERN = /#[\p{L}\p{N}_]+/gu;

const trimUrl = (value: string) => value.replace(/[.,!?;:]+$/g, '');

export const findSocialTextTokens = (text: string): SocialTextToken[] => {
  const tokens: SocialTextToken[] = [];

  for (const match of text.matchAll(SOCIAL_TOKEN_PATTERN)) {
    const value = match[0];
    const kind: SocialTextTokenKind = value.startsWith('http')
      ? 'url'
      : value.startsWith('#')
        ? 'hashtag'
        : 'mention';
    const token = kind === 'url' ? trimUrl(value) : value;
    if (kind === 'hashtag' && !isValidHashtag(token)) continue;
    if (token) {
      tokens.push({ index: match.index ?? 0, text: token, kind });
    }
  }

  return tokens;
};

export const extractHashtags = (value: string) =>
  normalizeHashtags(value.match(HASHTAG_PATTERN) || []);

export const highlightSocialTextHtml = (html: string) =>
  html
    .split(/(<[^>]*>)/g)
    .map((part) => {
      if (!part || part.startsWith('<')) return part;

      let cursor = 0;
      let result = '';
      for (const token of findSocialTextTokens(part)) {
        result += part.slice(cursor, token.index);
        result += `<span class="preview-social-text preview-social-${token.kind}">${token.text}</span>`;
        cursor = token.index + token.text.length;
      }
      return result + part.slice(cursor);
    })
    .join('');
