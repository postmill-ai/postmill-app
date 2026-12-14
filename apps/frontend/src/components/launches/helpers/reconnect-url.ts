export interface ReconnectTarget {
  providerIdentifier: string;
  integrationId: string;
  providerConfigId?: string | null;
  customFields?: unknown;
  isCustomFields?: boolean;
}

export const CHANNEL_SETTINGS_PATH = '/settings/channels';

/**
 * Builds the OAuth reconnect URL for an existing channel.
 *
 * `config` must carry the channel's own credential config: without it the
 * backend exchanges the OAuth code with the org's default app (and its VPN),
 * while the channel row keeps the named config — so later refreshes use the
 * wrong app.
 */
export const buildReconnectUrl = ({
  providerIdentifier,
  integrationId,
  providerConfigId,
}: ReconnectTarget) => {
  const params = [`refresh=${encodeURIComponent(integrationId)}`];
  if (providerConfigId) {
    params.push(`config=${encodeURIComponent(providerConfigId)}`);
  }
  return `/integrations/social/${encodeURIComponent(providerIdentifier)}?${params.join('&')}`;
};

/**
 * Providers with a `customFields` form (Bluesky, Lemmy, WordPress, …) have no
 * OAuth URL to navigate to: `generateAuthUrl` returns the OAuth state string
 * itself, so sending the browser to it lands on a 404. Those channels must be
 * reconnected from the credentials form in channel settings instead.
 */
export const usesCredentialForm = ({
  customFields,
  isCustomFields,
}: Pick<ReconnectTarget, 'customFields' | 'isCustomFields'>) =>
  Boolean(customFields || isCustomFields);

export type ReconnectAction =
  | { kind: 'settings'; path: string }
  | { kind: 'oauth'; url: string };

export const resolveReconnectAction = (
  target: ReconnectTarget
): ReconnectAction =>
  usesCredentialForm(target)
    ? { kind: 'settings', path: CHANNEL_SETTINGS_PATH }
    : { kind: 'oauth', url: buildReconnectUrl(target) };
