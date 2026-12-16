// Explicit references let Next inline only public build settings.
function destination(value: string, originOnly = false) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      (originOnly && url.pathname !== '/')) {
    throw new Error('Expected a public HTTPS destination');
  }
  return url.href.replace(/\/$/, '');
}

const origin = destination(process.env.NEXT_PUBLIC_BRAND_ORIGIN || 'https://example.invalid', true);
const support = process.env.NEXT_PUBLIC_BRAND_SUPPORT || 'support@example.invalid';
if (!/^[\w.+-]+@[\w.-]+\.[a-z]{2,}$/i.test(support)) throw new Error('Invalid support mailbox');
const name = process.env.NEXT_PUBLIC_BRAND_NAME || 'CreatorKit';
const company = process.env.NEXT_PUBLIC_BRAND_COMPANY || name;
for (const label of [name, company]) {
  if (!/^[\p{L}\p{N}][\p{L}\p{N} .,-]{0,79}$/u.test(label)) throw new Error('Invalid brand label');
}
export const brand = Object.freeze({
  name, company, origin, support,
  api: destination(process.env.NEXT_PUBLIC_BRAND_API || 'https://api.example.invalid', true),
  docs: destination(process.env.NEXT_PUBLIC_BRAND_DOCS || origin + '/docs'),
  terms: destination(process.env.NEXT_PUBLIC_BRAND_TERMS || origin + '/terms'),
  privacy: destination(process.env.NEXT_PUBLIC_BRAND_PRIVACY || origin + '/privacy'),
  source: destination(process.env.NEXT_PUBLIC_BRAND_SOURCE || 'https://example.invalid/source'),
  extension: destination(process.env.NEXT_PUBLIC_BRAND_EXTENSION || origin + '/extension'),
  marketplace: process.env.NEXT_PUBLIC_BRAND_MARKETPLACE
    ? destination(process.env.NEXT_PUBLIC_BRAND_MARKETPLACE, true) : '',
  icon: '/creatorkit.svg',
  accent: '#5344ce',
});

export function brandCopy(value: string) {
  return value.replaceAll('support@postmill.ai', support)
    .replaceAll('https://github.com/postmill-ai/postmill-app', brand.source)
    .replaceAll('https://docs.postmill.ai', brand.docs)
    .replaceAll('Postmill', name);
}
