/**
 * Adds the campaign UTM query string to a single URL.
 *
 * Query parameters must land before the fragment: everything after `#` is
 * fragment data, so `https://example.com/guide#install?utm_campaign=…` never
 * reaches the server as a query parameter. A fragment is therefore carried
 * over untouched and the UTM string is inserted ahead of it.
 *
 * The "already tagged" decision is made from the parsed query string, not a
 * substring search: `utm_campaign` in a path (`/blog/utm_campaign-guide`), in
 * an unrelated parameter (`?notutm_campaign=1`), or in the fragment itself must
 * not suppress tagging.
 */
export function appendUtmToUrl(url: string, utm: string): string {
  const hashIndex = url.indexOf('#');
  const beforeHash = hashIndex === -1 ? url : url.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? '' : url.slice(hashIndex);

  const queryIndex = beforeHash.indexOf('?');
  const path = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  const query = queryIndex === -1 ? undefined : beforeHash.slice(queryIndex + 1);

  // Post content is sanitized HTML, so a query separator may arrive escaped as
  // `&amp;`. Decode it for the check only; the returned URL keeps its original
  // bytes. Without this a re-saved tagged post looks untagged and gets a second
  // set of UTM parameters on every save.
  if (
    query !== undefined &&
    new URLSearchParams(query.replace(/&amp;/gi, '&')).has('utm_campaign')
  ) {
    return url;
  }

  // A bare trailing `?` already opens the query string; anything else in the
  // query needs `&` before the new parameters.
  const queryString = queryIndex === -1 ? '' : `?${query}`;
  const separator = queryIndex === -1 ? '?' : query === '' ? '' : '&';
  return `${path}${queryString}${separator}${utm}${fragment}`;
}
