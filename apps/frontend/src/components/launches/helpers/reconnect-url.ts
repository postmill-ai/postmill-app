export interface ReconnectTarget {
  providerIdentifier: string;
  integrationId: string;
  providerConfigId?: string | null;
}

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
