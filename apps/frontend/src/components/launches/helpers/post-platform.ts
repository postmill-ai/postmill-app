const PLATFORM_NAMES: Record<string, string> = {
  x: 'X',
  twitter: 'Twitter',
  facebook: 'Facebook',
  instagram: 'Instagram',
  'instagram-standalone': 'Instagram',
  threads: 'Threads',
  linkedin: 'LinkedIn',
  'linkedin-page': 'LinkedIn',
  tiktok: 'TikTok',
  youtube: 'YouTube',
  bluesky: 'Bluesky',
  pinterest: 'Pinterest',
  mastodon: 'Mastodon',
  discord: 'Discord',
  reddit: 'Reddit',
  slack: 'Slack',
  telegram: 'Telegram',
};

export const getPostPlatformName = (identifier?: string | null) => {
  if (!identifier) return 'platform';
  return (
    PLATFORM_NAMES[identifier] ||
    identifier
      .split('-')
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ')
  );
};
