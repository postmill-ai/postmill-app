export function isShortLinkUrl(url: string, domain: string): boolean {
  try {
    const configuredDomain = domain.includes('://') ? domain : `https://${domain}`;
    return new URL(url).hostname === new URL(configuredDomain).hostname;
  } catch {
    return false;
  }
}
