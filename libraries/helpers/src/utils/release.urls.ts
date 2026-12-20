// Some providers publish one post to several destinations (Reddit
// multi-subreddit, Lemmy multi-community, Farcaster multi-channel) and store
// the resulting permalinks as one comma-joined `releaseURL` string. Treat the
// value as a list wherever it is rendered or exposed as a URL.

const HTTP_URL = /^https?:\/\//i;

export const splitReleaseUrls = (releaseURL?: string | null): string[] => {
  if (typeof releaseURL !== 'string') return [];

  const urls = releaseURL
    .split(',')
    .map((url) => url.trim())
    .filter((url) => HTTP_URL.test(url));

  return [...new Set(urls)];
};

// Destinations that encode their name in the permalink get a human hint so a
// multi-destination post can label each link (e.g. `r/selfhosted`).
export const releaseUrlDestinationLabel = (url: string): string | null => {
  try {
    const { hostname, pathname } = new URL(url);
    const host = hostname.toLowerCase();

    if (host === 'reddit.com' || host.endsWith('.reddit.com')) {
      const subreddit = pathname.match(/^\/r\/([^/]+)/i)?.[1];
      if (subreddit) return `r/${decodeURIComponent(subreddit)}`;
    }
  } catch {
    // Not a valid absolute URL.
  }

  return null;
};

// Render a comma-joined release list for user-facing copy, naming each
// destination when the permalink encodes one (e.g. `r/selfhosted (https://…)`).
export const formatReleaseUrlsWithDestinations = (
  releaseURL?: string | null
): string =>
  splitReleaseUrls(releaseURL)
    .map((url) => {
      const destination = releaseUrlDestinationLabel(url);
      return destination ? `${destination} (${url})` : url;
    })
    .join(', ');
