import { SocialProvider } from '@postmill-ai/provider-kernel';

export const getSocialProviderDisplayName = (
  provider: Pick<SocialProvider, 'name'> | null | undefined,
  identifier: string
) => provider?.name?.split(/\r?\n/)[0].trim() || identifier;
