export type AddChannelProvider = {
  identifier: string;
  name: string;
  isExternal?: boolean;
  isWeb3?: boolean;
  isChromeExtension?: boolean;
  customFields?: unknown;
  authType?: 'oauth1' | 'oauth2' | 'token' | 'direct' | null;
};

const hasOwnAddChannelFlow = (provider: AddChannelProvider): boolean =>
  !!provider.isExternal ||
  !!provider.isWeb3 ||
  !!provider.isChromeExtension ||
  !!provider.customFields;

/**
 * Token-auth providers (bot / channel access tokens like LINE) have no Add
 * Channel connect flow: their credential form and token-validation connect live
 * in Settings → Channels. Web3, custom-field, extension and external-instance
 * channels each bring their own Add Channel flow and stay visible.
 */
export const canConnectFromAddChannel = (
  provider: AddChannelProvider
): boolean => provider.authType !== 'token' || hasOwnAddChannelFlow(provider);

/** Token-auth channels that Add Channel must not offer; Settings owns them. */
export const getSettingsOnlyChannels = (
  providers: AddChannelProvider[]
): AddChannelProvider[] =>
  providers.filter((provider) => !canConnectFromAddChannel(provider));

/** Invite links only work for OAuth-style channels; provider-specific flows
 * (external instance, web3, extension, custom fields, token auth) are excluded. */
export const canInviteFromAddChannel = (
  provider: AddChannelProvider
): boolean =>
  canConnectFromAddChannel(provider) && !hasOwnAddChannelFlow(provider);
