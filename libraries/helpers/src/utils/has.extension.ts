/**
 * The URL path without its query string or fragment — only this part carries
 * the filename. Post-media validation (`ValidUrlExtension`) ignores the query
 * string the same way, so any URL it accepts is classified identically by the
 * provider adapters; a `#fragment` after the extension is rejected there.
 */
export const stripUrlQueryAndFragment = (path: string): string =>
  path.split(/[?#]/, 1)[0];

export const hasExtension = (
  path: string | undefined | null,
  ...extensions: string[]
): boolean => {
  if (!path || extensions.length === 0) {
    return false;
  }
  const lowerPath = stripUrlQueryAndFragment(path).toLowerCase();
  return extensions.some((extension) => {
    const ext = extension.startsWith('.')
      ? extension.toLowerCase()
      : `.${extension.toLowerCase()}`;
    return lowerPath.endsWith(ext);
  });
};
