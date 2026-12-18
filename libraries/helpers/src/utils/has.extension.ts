/**
 * The URL path without its query string: the same cut post-media validation
 * (`ValidUrlExtension`) makes, so every URL it accepts is classified the same
 * way by the provider adapters. A `#` is not cut, because validation does not
 * cut it either (`clip.mp4#t=2` is rejected there).
 */
export const stripUrlQuery = (path: string): string => path.split('?', 1)[0];

export const hasExtension = (
  path: string | undefined | null,
  ...extensions: string[]
): boolean => {
  if (!path || extensions.length === 0) {
    return false;
  }
  const lowerPath = stripUrlQuery(path).toLowerCase();
  return extensions.some((extension) => {
    const ext = extension.startsWith('.')
      ? extension.toLowerCase()
      : `.${extension.toLowerCase()}`;
    return lowerPath.endsWith(ext);
  });
};
