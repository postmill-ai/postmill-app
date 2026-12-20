export const CORS_EXPOSED_HEADERS = [
  'reload',
  'onboarding',
  'activate',
  'logout',
  'retry-after',
  'x-copilotkit-runtime-client-gql-version',
];

/**
 * Browser origins allowed to call the API. The published extension's service
 * worker refreshes cookies with a JSON POST to /integrations/extension-refresh,
 * which triggers a CORS preflight from `chrome-extension://<EXTENSION_ID>`.
 * EXTENSION_ID is the same store id the frontend uses to message the extension.
 */
export function getCorsOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  const extensionId = env.EXTENSION_ID?.trim();
  const extensionOrigin = extensionId
    ? extensionId.startsWith('chrome-extension://')
      ? extensionId
      : `chrome-extension://${extensionId}`
    : undefined;

  return [
    env.FRONTEND_URL,
    'http://localhost:6274',
    ...(env.MAIN_URL ? [env.MAIN_URL] : []),
    ...(extensionOrigin ? [extensionOrigin] : []),
  ].filter((origin): origin is string => !!origin);
}
